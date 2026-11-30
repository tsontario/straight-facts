import type { GatewayConfig } from "./config";
import { MAX_TOOL_REQUEST_BYTES, TASK_TOKEN_HEADER, TOOLS_PATH, TOOLS_PORT } from "./endpoints";
import type { Log } from "./log";

/**
 * The gateway's tool route (decision 0006 §2): the control plane's tools as one HTTP MCP
 * server, for a runtime that takes its tools over MCP. It forwards only `POST /tools`, of
 * at most `MAX_TOOL_REQUEST_BYTES`, to the control plane's MCP endpoint, beside the model
 * proxy. As the model route does, it drops whatever credential the sandbox sends and adds
 * the task token itself, so the token never enters the sandbox.
 *
 * The endpoint answers every request with one JSON object, never a stream, so `GET` (a
 * stream of the server's own messages) and `DELETE` (ending a session; none is kept) are
 * refused here.
 */

/** The only request headers forwarded; the sandbox's `Authorization`, cookies and session ids never are. */
const FORWARDED_HEADERS = ["accept", "content-type", "mcp-protocol-version"];
const RESPONSE_HEADERS = /^content-type$/i;

export interface ToolRouteOptions {
	readonly port?: number;
	readonly hostname?: string;
	/** True while a halt covers the task (decision 0002 §4); everything is refused then. */
	readonly halted?: () => boolean;
}

export function serveToolRoute(upstream: NonNullable<GatewayConfig["model"]>, log: Log, options: ToolRouteOptions = {}): ReturnType<typeof Bun.serve> {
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
			// A tool call runs as long as its tool does, and a submission's checks take minutes;
			// the task's deadline bounds it, since it stops the gateway. Reading the body above
			// stayed under the idle timeout.
			server.timeout(request, 0);
			let response: Response;
			try {
				response = await fetch(`${upstream.proxy}${TOOLS_PATH}`, { method: "POST", headers, body, redirect: "manual", signal: request.signal, timeout: false });
			} catch {
				log({ ...entry, decision: "failed", reason: "MCP endpoint unreachable" });
				return error(502, "the control plane's MCP endpoint could not be reached");
			}
			log({ ...entry, decision: "forwarded", status: response.status });
			const out = new Headers();
			for (const [name, value] of response.headers) if (RESPONSE_HEADERS.test(name)) out.set(name, value);
			return new Response(response.body, { status: response.status, headers: out });
		},
	});
}

/** A JSON-RPC error with no id, as MCP's HTTP transport allows for a request it refuses whole. */
function error(status: number, message: string, headers: Record<string, string> = {}): Response {
	return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status, headers });
}
