import { isRecord } from "../util/guards";
import type { GatewayConfig } from "./config";
import { MAX_TOOL_REQUEST_BYTES, TASK_TOKEN_HEADER, TOOLS_PATH, TOOLS_PORT } from "./endpoints";
import type { Log } from "./log";

/**
 * The gateway's tool route (decision 0006 §2): the control plane's tools as one HTTP MCP
 * server, served only for a runtime that takes its tools over MCP. It forwards only
 * `POST /tools`, of at most `MAX_TOOL_REQUEST_BYTES`, to the control plane's MCP endpoint,
 * beside the model proxy. As the model route does, it drops whatever credential the sandbox
 * sends and adds the task token itself, so the token never enters the sandbox.
 *
 * The endpoint answers every request with one JSON object, never a stream, so `GET` (a
 * stream of the server's own messages) and `DELETE` (ending a session; none is kept) are
 * refused here.
 *
 * A tool call can run for minutes, so it holds its connection, here and at the shared
 * control plane, until the tool ends. At most `MAX_CALLS` are in flight per task; the rest
 * are refused at once, as the model route limits `count_tokens`. A slot is freed when the
 * call's answer has come back or the sandbox has closed the request. Every other request
 * (`initialize`, `ping`, `tools/list`, a notification) is answered at once by the endpoint,
 * keeps the usual idle timeouts, and isn't counted. A request is counted as a call unless
 * its body is plainly one of those, so nothing that could run a tool escapes the count.
 */

/** The only request headers forwarded; the sandbox's `Authorization`, cookies and session ids never are. */
const FORWARDED_HEADERS = ["accept", "content-type", "mcp-protocol-version"];
const RESPONSE_HEADERS = /^content-type$/i;
/** Tool calls in flight per task. */
export const MAX_CALLS = 2;
/** The requests the endpoint answers without running anything. */
const ANSWERED_AT_ONCE = new Set(["initialize", "ping", "tools/list"]);

export interface ToolRouteOptions {
	readonly port?: number;
	readonly hostname?: string;
	/** True while a halt covers the task (decision 0002 §4); everything is refused then. */
	readonly halted?: () => boolean;
}

export function serveToolRoute(upstream: NonNullable<GatewayConfig["model"]>, log: Log, options: ToolRouteOptions = {}): ReturnType<typeof Bun.serve> {
	let calls = 0;
	return Bun.serve({
		port: options.port ?? TOOLS_PORT,
		hostname: options.hostname ?? "0.0.0.0",
		// Bun answers a longer body with 413 before the route sees it.
		maxRequestBodySize: MAX_TOOL_REQUEST_BYTES,
		// Never answer with Bun's debug page, which would show stacks and the endpoint's address.
		development: false,
		async fetch(request, server) {
			const path = new URL(request.url).pathname;
			const entry = { kind: "tools", method: request.method, path };
			if (options.halted?.()) {
				log({ ...entry, decision: "refused", reason: "halted" });
				return error(503, "the task's scope is halted");
			}
			if (path !== TOOLS_PATH) {
				log({ ...entry, decision: "refused", reason: "not the tool route" });
				return error(404, `only ${TOOLS_PATH} is served`);
			}
			if (request.method !== "POST") {
				log({ ...entry, decision: "refused", reason: "not a POST" });
				return error(405, `only POST ${TOOLS_PATH} is served`, { allow: "POST" });
			}
			const headers = new Headers({ [TASK_TOKEN_HEADER]: upstream.token });
			for (const name of FORWARDED_HEADERS) {
				const value = request.headers.get(name);
				if (value !== null) headers.set(name, value);
			}
			let body: ArrayBuffer;
			try {
				body = await request.arrayBuffer();
			} catch {
				log({ ...entry, decision: "refused", reason: "request body too large or cut short" });
				return error(413, `a request is at most ${MAX_TOOL_REQUEST_BYTES} bytes`);
			}
			const message = parse(body);
			const call = !(isRecord(message) && typeof message.method === "string" && (ANSWERED_AT_ONCE.has(message.method) || !("id" in message)));
			if (call) {
				if (calls >= MAX_CALLS) {
					log({ ...entry, decision: "refused", reason: `at most ${MAX_CALLS} tool calls at once` });
					const id = isRecord(message) && (typeof message.id === "string" || Number.isSafeInteger(message.id)) ? message.id : null;
					return error(429, `at most ${MAX_CALLS} tool calls at once; call again when one has finished`, { "retry-after": "1" }, id);
				}
				calls += 1;
				// The call runs as long as its tool does, and a submission's checks take minutes; the
				// task's deadline bounds it, since it stops the gateway. Reading the body above stayed
				// under the idle timeout.
				server.timeout(request, 0);
			}
			try {
				const response = await fetch(`${upstream.proxy}${TOOLS_PATH}`, {
					method: "POST",
					headers,
					body,
					redirect: "manual",
					signal: request.signal,
					...(call ? { timeout: false } : {}),
				});
				// Read whole, so the slot is freed only once the call's answer is back.
				const answer = await response.arrayBuffer();
				log({ ...entry, decision: "forwarded", status: response.status });
				const out = new Headers();
				for (const [name, value] of response.headers) if (RESPONSE_HEADERS.test(name)) out.set(name, value);
				return new Response(answer, { status: response.status, headers: out });
			} catch {
				const closed = request.signal.aborted;
				log({ ...entry, decision: "failed", reason: closed ? "the sandbox closed the request" : "MCP endpoint unreachable" });
				return error(502, "the control plane's MCP endpoint could not be reached");
			} finally {
				if (call) calls -= 1;
			}
		},
	});
}

function parse(body: ArrayBuffer): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(body));
	} catch {
		return undefined;
	}
}

/** A JSON-RPC error, as MCP's HTTP transport allows for a request it refuses whole. */
function error(status: number, message: string, headers: Record<string, string> = {}, id: unknown = null): Response {
	return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message } }, { status, headers });
}
