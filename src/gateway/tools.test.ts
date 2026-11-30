import { afterAll, beforeEach, expect, test } from "bun:test";
import { MAX_TOOL_REQUEST_BYTES, TASK_TOKEN_HEADER, TOOLS_PATH } from "./endpoints";
import { MAX_CALLS, serveToolRoute } from "./tools";

/**
 * The gateway's tool route (decision 0006 §2) in process, against a fake MCP endpoint that
 * records what reaches it. The route through Docker, from a sandbox to the real endpoint,
 * is in src/model-proxy/tools-route.test.ts.
 */

const TOKEN = "k".repeat(40);
let received: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
/** Tool calls the fake endpoint holds until the test finishes them, or their caller goes. */
let held: { finish: () => void; aborted: Promise<void> }[] = [];
let heldChanged = Promise.withResolvers<void>();
const endpoint = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const body = await request.text();
		received.push({ method: request.method, path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body });
		if (body.includes('"tools/call"')) {
			const finished = Promise.withResolvers<void>();
			const aborted = Promise.withResolvers<void>();
			request.signal.addEventListener("abort", () => aborted.resolve());
			held.push({ finish: finished.resolve, aborted: aborted.promise });
			heldChanged.resolve();
			heldChanged = Promise.withResolvers<void>();
			await Promise.race([finished.promise, aborted.promise]);
		}
		return Response.json(
			{ jsonrpc: "2.0", id: 1, result: {} },
			{ headers: { "mcp-session-id": "issued-upstream", "set-cookie": "a=b", "x-endpoint-detail": "internal" } },
		);
	},
});

/** Resolves once the endpoint holds `count` calls. */
async function holding(count: number): Promise<void> {
	while (held.length < count) await heldChanged.promise;
}
let halted = false;
const decisions: Record<string, unknown>[] = [];
let logged = Promise.withResolvers<void>();
const record = (entry: Record<string, unknown>): void => {
	decisions.push(entry);
	logged.resolve();
	logged = Promise.withResolvers<void>();
};
const route = serveToolRoute({ proxy: `http://127.0.0.1:${endpoint.port}`, token: TOKEN }, record, {
	port: 0,
	hostname: "127.0.0.1",
	halted: () => halted,
});
const base = `http://127.0.0.1:${route.port}`;

beforeEach(() => {
	received = [];
	held = [];
	halted = false;
	decisions.length = 0;
});

afterAll(() => {
	route.stop(true);
	endpoint.stop(true);
});

const BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

test("forwards POST /tools to the MCP endpoint with the task token, and none of the sandbox's credentials", async () => {
	const response = await fetch(`${base}${TOOLS_PATH}`, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": "2025-11-25",
			authorization: "Bearer from-the-sandbox",
			cookie: "session=from-the-sandbox",
			"mcp-session-id": "from-the-sandbox",
			[TASK_TOKEN_HEADER]: "forged-by-the-sandbox",
		},
		body: BODY,
	});
	expect([response.status, await response.json()]).toEqual([200, { jsonrpc: "2.0", id: 1, result: {} }]);
	// Only the endpoint's content type comes back: no session id, cookie or detail of its own.
	expect([...response.headers.keys()].filter(name => !["content-length", "date"].includes(name))).toEqual(["content-type"]);
	expect(received).toHaveLength(1);
	const [forwarded] = received;
	expect([forwarded?.method, forwarded?.path, forwarded?.body]).toEqual(["POST", TOOLS_PATH, BODY]);
	expect(forwarded?.headers).toMatchObject({
		[TASK_TOKEN_HEADER]: TOKEN,
		accept: "application/json, text/event-stream",
		"content-type": "application/json",
		"mcp-protocol-version": "2025-11-25",
	});
	for (const name of ["authorization", "cookie", "mcp-session-id"]) expect(forwarded?.headers[name]).toBeUndefined();
	expect(decisions).toEqual([{ kind: "tools", method: "POST", path: TOOLS_PATH, decision: "forwarded", status: 200 }]);
});

test("refuses every other method and path itself", async () => {
	const statuses = await Promise.all([
		fetch(`${base}${TOOLS_PATH}`).then(response => [response.status, response.headers.get("allow")]),
		fetch(`${base}${TOOLS_PATH}`, { method: "DELETE" }).then(response => [response.status, response.headers.get("allow")]),
		fetch(`${base}/v1/messages`, { method: "POST", body: BODY }).then(response => [response.status, null]),
		fetch(`${base}${TOOLS_PATH}/x`, { method: "POST", body: BODY }).then(response => [response.status, null]),
	]);
	expect(statuses).toEqual([
		[405, "POST"],
		[405, "POST"],
		[404, null],
		[404, null],
	]);
	expect(received).toEqual([]);
	expect(decisions.map(entry => entry.decision)).toEqual(["refused", "refused", "refused", "refused"]);
});

test("refuses everything while a halt covers the task", async () => {
	halted = true;
	const response = await fetch(`${base}${TOOLS_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: BODY });
	expect(response.status).toBe(503);
	expect(received).toEqual([]);
	expect(decisions).toEqual([{ kind: "tools", method: "POST", path: TOOLS_PATH, decision: "refused", reason: "halted" }]);
});

test("refuses a request longer than the limit, however it is sent", async () => {
	const long = "x".repeat(MAX_TOOL_REQUEST_BYTES + 1);
	const chunked = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(long));
			controller.close();
		},
	});
	const statuses = await Promise.all([
		fetch(`${base}${TOOLS_PATH}`, { method: "POST", body: long }).then(response => response.status),
		fetch(`${base}${TOOLS_PATH}`, { method: "POST", body: chunked }).then(response => response.status),
	]);
	expect(statuses).toEqual([413, 413]);
	expect(received).toEqual([]);
});

test("answers 502 when the MCP endpoint can't be reached", async () => {
	const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = closed.port;
	closed.stop(true);
	const unreachable = serveToolRoute({ proxy: `http://127.0.0.1:${port}`, token: TOKEN }, entry => decisions.push(entry), { port: 0, hostname: "127.0.0.1" });
	try {
		const response = await fetch(`http://127.0.0.1:${unreachable.port}${TOOLS_PATH}`, { method: "POST", body: BODY });
		expect(response.status).toBe(502);
		expect(decisions.at(-1)).toMatchObject({ decision: "failed" });
	} finally {
		unreachable.stop(true);
	}
});

const callBody = (id: number): string => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "submit_work", arguments: {} } });
const send = (body: string, signal?: AbortSignal): Promise<Response> =>
	fetch(`${base}${TOOLS_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body, ...(signal ? { signal } : {}) });
const capReason = `at most ${MAX_CALLS} tool calls at once`;

test("holds at most two tool calls at once, refuses the rest at once without reaching the endpoint, and frees a slot when a call ends", async () => {
	expect(MAX_CALLS).toBe(2);
	const first = send(callBody(1));
	const second = send(callBody(2));
	await holding(2);
	const refused = await send(callBody(3));
	expect([refused.status, refused.headers.get("retry-after"), await refused.json()]).toEqual([
		429,
		"1",
		{ jsonrpc: "2.0", id: 3, error: { code: -32000, message: "at most 2 tool calls at once; call again when one has finished" } },
	]);
	// Whatever might run a tool counts: a body that isn't plainly a request, a batch, any other method.
	for (const body of ["{not json", JSON.stringify([JSON.parse(callBody(4))]), JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/other" })]) {
		expect((await send(body)).status).toBe(429);
	}
	// What the endpoint answers at once isn't counted, and still gets through.
	for (const method of ["initialize", "ping", "tools/list"]) {
		expect((await send(JSON.stringify({ jsonrpc: "2.0", id: 6, method, params: { protocolVersion: "2025-11-25" } }))).status).toBe(200);
	}
	expect((await send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(200);
	expect(received.filter(request => request.body.includes("tools/call"))).toHaveLength(2);
	expect(decisions.filter(entry => entry.reason === capReason)).toHaveLength(4);
	held[0]?.finish();
	expect((await first).status).toBe(200);
	const third = send(callBody(7));
	await holding(3);
	held[1]?.finish();
	held[2]?.finish();
	expect([(await second).status, (await third).status]).toEqual([200, 200]);
});

test("frees a slot when the sandbox closes a call's request, which closes it at the endpoint too", async () => {
	const controllers = [new AbortController(), new AbortController()];
	const calls = controllers.map((controller, index) => send(callBody(index), controller.signal).then(() => "answered", () => "closed"));
	await holding(2);
	expect((await send(callBody(3))).status).toBe(429);
	for (const controller of controllers) controller.abort();
	expect(await Promise.all(calls)).toEqual(["closed", "closed"]);
	// The endpoint sees each call's request closed, which aborts its tool's signal.
	await Promise.all(held.map(call => call.aborted));
	while (decisions.filter(entry => entry.reason === "the sandbox closed the request").length < 2) await logged.promise;
	const next = send(callBody(4));
	await holding(3);
	held[2]?.finish();
	expect((await next).status).toBe(200);
});
