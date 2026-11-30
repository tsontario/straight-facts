import { afterAll, beforeEach, expect, test } from "bun:test";
import { MAX_TOOL_REQUEST_BYTES, TASK_TOKEN_HEADER, TOOLS_PATH } from "./endpoints";
import { serveToolRoute } from "./tools";

/**
 * The gateway's tool route (decision 0006 §2) in process, against a fake MCP endpoint that
 * records what reaches it. The route through Docker, from a sandbox to the real endpoint,
 * is in src/model-proxy/tools-route.test.ts.
 */

const TOKEN = "k".repeat(40);
let received: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
const endpoint = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		received.push({ method: request.method, path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body: await request.text() });
		return Response.json(
			{ jsonrpc: "2.0", id: 1, result: {} },
			{ headers: { "mcp-session-id": "issued-upstream", "set-cookie": "a=b", "x-endpoint-detail": "internal" } },
		);
	},
});
let halted = false;
const decisions: Record<string, unknown>[] = [];
const route = serveToolRoute({ proxy: `http://127.0.0.1:${endpoint.port}`, token: TOKEN }, entry => decisions.push(entry), {
	port: 0,
	hostname: "127.0.0.1",
	halted: () => halted,
});
const base = `http://127.0.0.1:${route.port}`;

beforeEach(() => {
	received = [];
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
