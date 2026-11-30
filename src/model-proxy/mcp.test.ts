import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { EventLog } from "../event-log/event-log";
import { MAX_TOOL_REQUEST_BYTES, TASK_TOKEN_HEADER, TOOLS_PATH } from "../gateway/endpoints";
import { HostToolError, type HostTool } from "../launcher/host-tool";
import { isRecord } from "../util/guards";
import { serveMcp } from "./mcp";
import { parsePricePolicy, type Amount } from "./policy";
import { ModelProxy } from "./proxy";

/**
 * The control plane's MCP endpoint (decision 0006 §2), through the model proxy's server,
 * as a task's gateway calls it: each request carries the task token the gateway adds.
 */

/** The model upstream: the MCP endpoint must never reach it. */
let upstreamCalls = 0;
const upstream = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: () => {
		upstreamCalls += 1;
		return new Response("{}", { status: 500 });
	},
});
const policy = parsePricePolicy(`
[anthropic]
upstream = "http://127.0.0.1:${upstream.port}"
betas = []
[[anthropic.models]]
id = "test-model"
[[anthropic.models.tiers]]
input = 1
cache_write_5m = 1.25
cache_write_1h = 2
cache_read = 0.1
output = 5
`);
const LARGE: Amount = { nanoUsd: 1_000_000_000_000, tokens: 1_000_000_000 };
const TOKEN = "a".repeat(40);
const OTHER_TOKEN = "b".repeat(40);
const LATEST = "2025-11-25";

interface Run {
	readonly tool: string;
	readonly args: unknown;
	readonly signal: AbortSignal;
}
let runs: Run[];
let log: EventLog;
let proxy: ModelProxy;

function tool(name: string, run: (args: unknown) => Promise<string>): HostTool {
	return {
		name,
		label: `The ${name} tool`,
		description: `Does what ${name} does.`,
		parameters: { type: "object", properties: { note: { type: "string", description: `${name}'s note` } }, required: ["note"], additionalProperties: false },
		async run(args, signal) {
			runs.push({ tool: name, args, signal });
			return run(args);
		},
	};
}

/** The session's tools: one that answers, one that refuses as a tool does, one that fails. */
const sessionTools = (): HostTool[] => [
	tool("echo", async args => `echoed ${JSON.stringify(args)}`),
	tool("refuser", async () => {
		throw new HostToolError("Not done (halted): a halt covers this task");
	}),
	tool("broken", async () => {
		throw new Error("secret detail /Users/someone/.ssh");
	}),
];

beforeEach(() => {
	runs = [];
	upstreamCalls = 0;
	log = EventLog.open(":memory:");
	proxy = ModelProxy.start({ policy, log, approvers: new Set(["@approver"]), key: "unused", factoryBudget: LARGE, laneBudgets: new Map([["lane-0001", LARGE]]), hostname: "127.0.0.1", port: 0 });
	proxy.registerTask({ token: TOKEN, task: "task-1", lane: "lane-0001", repo: "tsontario/straight-facts", budget: LARGE, tools: sessionTools() });
	proxy.registerTask({ token: OTHER_TOKEN, task: "task-2", lane: "lane-0001", repo: "tsontario/other", budget: LARGE, tools: [tool("elsewhere", async () => "another task's")] });
});

afterEach(() => {
	proxy.stop();
	// The endpoint records nothing of its own, and never reaches the model upstream.
	expect([[...log.read()], upstreamCalls]).toEqual([[], 0]);
	log.close();
});

afterAll(() => {
	upstream.stop(true);
});

interface Options {
	readonly token?: string | undefined;
	readonly method?: string;
	readonly headers?: Record<string, string>;
	readonly raw?: string;
}

function post(message: unknown, options: Options = {}): Promise<Response> {
	const token = "token" in options ? options.token : TOKEN;
	const method = options.method ?? "POST";
	return fetch(`http://127.0.0.1:${proxy.port}${TOOLS_PATH}`, {
		method,
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": LATEST,
			...(token === undefined ? {} : { [TASK_TOKEN_HEADER]: token }),
			...options.headers,
		},
		...(method === "POST" ? { body: options.raw ?? JSON.stringify(message) } : {}),
	});
}

/** A request's HTTP status and JSON-RPC answer. */
async function rpc(method: string, params?: unknown, options: Options = {}): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await post({ jsonrpc: "2.0", id: 7, method, ...(params === undefined ? {} : { params }) }, options);
	const body: unknown = await response.json();
	return { status: response.status, body: isRecord(body) ? body : {} };
}

const result = (body: Record<string, unknown>): unknown => body.result;
const errorOf = (body: Record<string, unknown>): unknown => body.error;

test("refuses every request without a registered token, naming no tool and running none", async () => {
	const call = { name: "echo", arguments: { note: "x" } };
	for (const token of [undefined, "", "c".repeat(40), TOKEN.slice(0, -1)]) {
		for (const [method, params] of [["initialize", { protocolVersion: LATEST }], ["tools/list", {}], ["tools/call", call]] as const) {
			const response = await post({ jsonrpc: "2.0", id: 1, method, params }, { token });
			const text = await response.text();
			expect([response.status, JSON.parse(text)]).toEqual([401, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "unknown task" } }]);
			expect(text).not.toContain("echo");
		}
		expect((await post(undefined, { token, method: "GET" })).status).toBe(401);
	}
	expect(runs).toEqual([]);
});

test("serves a task's tools only while it is registered", async () => {
	expect((await rpc("tools/list")).status).toBe(200);
	proxy.unregisterTask(TOKEN);
	expect((await rpc("tools/list")).status).toBe(401);
	expect((await rpc("tools/call", { name: "echo", arguments: { note: "x" } })).status).toBe(401);
	expect(runs).toEqual([]);
	// The other task's registration is untouched.
	expect((await rpc("tools/list", undefined, { token: OTHER_TOKEN })).status).toBe(200);
});

test("initialize names the revision, the tools capability and the server, and keeps no session", async () => {
	const response = await post({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: LATEST, capabilities: {}, clientInfo: { name: "c", version: "1" } } });
	expect(response.headers.get("content-type")).toStartWith("application/json");
	expect(response.headers.get("mcp-session-id")).toBeNull();
	expect(await response.json()).toEqual({
		jsonrpc: "2.0",
		id: "init",
		result: { protocolVersion: LATEST, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "straight-facts", version: "1" } },
	});
	// An older revision it serves is echoed; one it doesn't is answered with its latest.
	expect(result((await rpc("initialize", { protocolVersion: "2025-06-18" })).body)).toMatchObject({ protocolVersion: "2025-06-18" });
	expect(result((await rpc("initialize", { protocolVersion: "2024-11-05" })).body)).toMatchObject({ protocolVersion: LATEST });
	expect((await rpc("initialize", {})).body).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32602, message: "Invalid params: initialize takes a protocolVersion string" } });
	expect(result((await rpc("ping")).body)).toEqual({});
});

test("accepts notifications with 202 and no body", async () => {
	for (const method of ["notifications/initialized", "notifications/cancelled"]) {
		const response = await post({ jsonrpc: "2.0", method, params: { requestId: 1 } });
		expect([response.status, await response.text()]).toEqual([202, ""]);
	}
});

test("lists exactly the session's tools, with their schemas", async () => {
	const tools = sessionTools();
	expect(await rpc("tools/list")).toEqual({
		status: 200,
		body: {
			jsonrpc: "2.0",
			id: 7,
			result: { tools: tools.map(item => ({ name: item.name, title: item.label, description: item.description, inputSchema: item.parameters })) },
		},
	});
	expect(result((await rpc("tools/list", undefined, { token: OTHER_TOKEN })).body)).toEqual({
		tools: [{ name: "elsewhere", title: "The elsewhere tool", description: "Does what elsewhere does.", inputSchema: expect.any(Object) }],
	});
});

test("calls a tool with its arguments and answers with its text", async () => {
	expect((await rpc("tools/call", { name: "echo", arguments: { note: "hello" } })).body).toEqual({
		jsonrpc: "2.0",
		id: 7,
		result: { content: [{ type: "text", text: 'echoed {"note":"hello"}' }] },
	});
	expect(runs.map(({ tool: name, args }) => ({ name, args }))).toEqual([{ name: "echo", args: { note: "hello" } }]);
	// No arguments reach the tool as undefined, as omp's would; the tool checks them.
	await rpc("tools/call", { name: "echo" });
	expect(runs.at(-1)?.args).toBeUndefined();
});

test("answers a tool's refusal as a failed call with its message, and any other failure with the tool's name only", async () => {
	expect((await rpc("tools/call", { name: "refuser", arguments: { note: "x" } })).body).toEqual({
		jsonrpc: "2.0",
		id: 7,
		result: { content: [{ type: "text", text: "Not done (halted): a halt covers this task" }], isError: true },
	});
	const broken = await rpc("tools/call", { name: "broken", arguments: { note: "x" } });
	expect(broken).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "broken failed" }], isError: true } } });
	expect(JSON.stringify(broken)).not.toContain("secret detail");
});

test("refuses an unknown tool, another task's tool, and malformed params as JSON-RPC errors, running nothing", async () => {
	const invalid = { code: -32602, message: "Invalid params: tools/call takes a tool's name and an arguments object" };
	expect(errorOf((await rpc("tools/call", { name: "nope", arguments: {} })).body)).toEqual({ code: -32602, message: 'Unknown tool: "nope"' });
	expect(errorOf((await rpc("tools/call", { name: "elsewhere", arguments: {} })).body)).toEqual({ code: -32602, message: 'Unknown tool: "elsewhere"' });
	expect(errorOf((await rpc("tools/call", { arguments: {} })).body)).toEqual(invalid);
	expect(errorOf((await rpc("tools/call", { name: "echo", arguments: "note" })).body)).toEqual(invalid);
	expect(errorOf((await rpc("tools/call", { name: "echo", arguments: ["note"] })).body)).toEqual(invalid);
	expect(errorOf((await rpc("tools/call", "echo")).body)).toEqual(invalid);
	expect(await rpc("resources/list")).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 7, error: { code: -32601, message: 'Method not found: "resources/list"' } } });
	expect(runs).toEqual([]);
});

test("refuses what isn't one JSON-RPC request or notification, batches included", async () => {
	const status = async (options: Options, message?: unknown): Promise<[number, unknown]> => {
		const response = await post(message, options);
		const body: unknown = await response.json();
		return [response.status, isRecord(body) && isRecord(body.error) ? body.error.code : undefined];
	};
	expect(await status({ raw: "{not json" })).toEqual([400, -32700]);
	expect(await status({}, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { note: "x" } } }])).toEqual([400, -32600]);
	expect(await status({}, { jsonrpc: "1.0", id: 1, method: "tools/list" })).toEqual([400, -32600]);
	expect(await status({}, { jsonrpc: "2.0", id: null, method: "tools/list" })).toEqual([400, -32600]);
	expect(await status({}, { jsonrpc: "2.0", id: 1, result: {} })).toEqual([400, -32600]);
	expect(runs).toEqual([]);
});

test("speaks only revisions it serves, over POST, in JSON, and never to a browser", async () => {
	const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
	const answer = async (options: Options): Promise<[number, string]> => {
		const response = await post(list, options);
		return [response.status, await response.text()];
	};
	// A client preferring revision 2026-07-28 gets a 400 without a modern error, and falls back to initialize.
	const modern = await answer({ headers: { "mcp-protocol-version": "2026-07-28" } });
	expect([modern[0], JSON.parse(modern[1])]).toEqual([
		400,
		{ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: Unsupported protocol version (supported versions: 2025-11-25, 2025-06-18)" } },
	]);
	expect((await answer({ headers: { "mcp-protocol-version": "2025-06-18" } }))[0]).toBe(200);
	expect((await post(undefined, { method: "GET" })).status).toBe(405);
	expect((await post(undefined, { method: "DELETE" })).status).toBe(405);
	expect((await answer({ headers: { "content-type": "text/plain" } }))[0]).toBe(415);
	expect((await answer({ headers: { accept: "text/event-stream" } }))[0]).toBe(406);
	expect((await answer({ headers: { accept: "*/*" } }))[0]).toBe(200);
	expect((await answer({ headers: { origin: "http://evil.example" } }))[0]).toBe(403);
	const large = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { note: "x".repeat(MAX_TOOL_REQUEST_BYTES) } } });
	expect((await answer({ raw: large }))[0]).toBe(413);
	expect(runs).toEqual([]);
});

test("lifts the idle timeout for a tool call only, before the tool runs, and passes the request's signal", async () => {
	const order: string[] = [];
	const tools = [tool("echo", async () => (order.push("run"), "ok"))];
	const request = (method: string, params: unknown): Request =>
		new Request("http://endpoint/tools", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
	await serveMcp(request("tools/list", {}), tools, () => order.push("hold"));
	expect(order).toEqual([]);
	const call = request("tools/call", { name: "echo", arguments: {} });
	await serveMcp(call, tools, () => order.push("hold"));
	expect(order).toEqual(["hold", "run"]);
	expect(runs.at(-1)?.signal).toBe(call.signal);
});

test("aborts the tool's signal when its caller closes the request", async () => {
	const started = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	const waiter: HostTool = {
		name: "waiter",
		label: "Waiter",
		description: "Waits until its call is cancelled.",
		parameters: { type: "object" },
		async run(_args, signal) {
			signal.addEventListener("abort", () => aborted.resolve());
			started.resolve();
			await aborted.promise;
			return "cancelled";
		},
	};
	const token = "d".repeat(40);
	proxy.registerTask({ token, task: "task-3", lane: "lane-0001", repo: "tsontario/third", budget: LARGE, tools: [waiter] });
	const controller = new AbortController();
	const call = fetch(`http://127.0.0.1:${proxy.port}${TOOLS_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", [TASK_TOKEN_HEADER]: token },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "waiter", arguments: {} } }),
		signal: controller.signal,
	}).then(
		() => "answered",
		() => "closed",
	);
	await started.promise;
	controller.abort();
	expect(await call).toBe("closed");
	// Resolves only if the abort reached the tool.
	await aborted.promise;
});
