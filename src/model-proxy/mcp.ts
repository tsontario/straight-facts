import { readCapped } from "../changes/stream";
import { MAX_TOOL_REQUEST_BYTES } from "../gateway/endpoints";
import { HostToolError, type HostTool } from "../launcher/host-tool";
import { isRecord } from "../util/guards";

/**
 * The control plane's MCP endpoint (decision 0006 §2): one task's `HostTool`s served as an
 * MCP server over the Streamable HTTP transport, for a runtime that takes its tools over
 * MCP, by way of the task's gateway. The model proxy finds the task by its token and passes
 * its tools here; this module only speaks the protocol
 * (https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
 *
 * - Revisions 2025-11-25 and 2025-06-18, which start with `initialize`. Claude Code's MCP
 *   clients speak them; the one that prefers revision 2026-07-28 first sends a request of
 *   that revision, and falls back to `initialize` on the `400` with a legacy error it gets
 *   (https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#backward-compatibility).
 * - `initialize`, `ping`, `tools/list` and `tools/call`; notifications are accepted and
 *   ignored. Each request is answered with one JSON object, never a stream.
 * - No session is kept: every request stands alone, so `Mcp-Session-Id` is never issued.
 *   Nor is a JSON-RPC batch accepted, which revision 2025-06-18 removed.
 * - A tool call runs the tool as omp's RPC host does (`OmpRpc#call`): the tool checks its
 *   own arguments, and the halt, and records its own events. A `HostToolError` is a tool
 *   result with `isError`, carrying its message; any other failure is one too, carrying only
 *   the tool's name, so no other error's detail reaches the agent.
 */

/** The revisions served, newest first. */
export const PROTOCOL_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18"];
const SERVER_INFO = { name: "straight-facts", version: "1" };

type Id = string | number;

/**
 * Answers one HTTP request to the MCP endpoint with `tools`, the requesting task's.
 * `hold` lifts the server's idle timeout for the request, before a tool runs.
 */
export async function serveMcp(request: Request, tools: readonly HostTool[], hold: () => void): Promise<Response> {
	if (request.method !== "POST") return refuse(405, "only POST is served", { allow: "POST" });
	// Nothing the gateway forwards carries an Origin; one means a browser (DNS rebinding).
	if (request.headers.has("origin")) return refuse(403, "requests from browsers are refused");
	const version = request.headers.get("mcp-protocol-version");
	if (version !== null && !PROTOCOL_VERSIONS.includes(version)) {
		return refuse(400, `Bad Request: Unsupported protocol version (supported versions: ${PROTOCOL_VERSIONS.join(", ")})`);
	}
	const accept = request.headers.get("accept");
	if (accept !== null && !/(^|,)\s*(application\/json|application\/\*|\*\/\*)\s*(;|,|$)/i.test(accept)) {
		return refuse(406, "Not Acceptable: the endpoint answers with application/json");
	}
	if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) {
		return refuse(415, "Unsupported Media Type: the body must be application/json");
	}
	const text = request.body ? await readCapped(request.body, MAX_TOOL_REQUEST_BYTES, () => {}) : "";
	if (text === undefined) return refuse(413, `a request is at most ${MAX_TOOL_REQUEST_BYTES} bytes`);
	let message: unknown;
	try {
		message = JSON.parse(text);
	} catch {
		return refuse(400, "Parse error", {}, -32700);
	}
	if (Array.isArray(message)) return refuse(400, "Invalid Request: batches are not accepted", {}, -32600);
	if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
		return refuse(400, "Invalid Request: expected a JSON-RPC 2.0 request or notification", {}, -32600, isRecord(message) ? message.id : undefined);
	}
	// A notification: `notifications/initialized` and `notifications/cancelled` need nothing
	// here. A call is cancelled by closing its request, which aborts the tool's signal.
	if (!("id" in message)) return new Response(null, { status: 202 });
	const id = message.id;
	if (!isId(id)) return refuse(400, "Invalid Request: an id is a string or an integer", {}, -32600);
	// Only `initialize` and `tools/call` read their params; the others take none that matter here.
	const params = isRecord(message.params) ? message.params : undefined;
	switch (message.method) {
		case "initialize": {
			const requested = params?.protocolVersion;
			if (typeof requested !== "string") return answer(id, failure(-32602, "Invalid params: initialize takes a protocolVersion string"));
			const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
			return answer(id, { result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO } });
		}
		case "ping":
			return answer(id, { result: {} });
		case "tools/list":
			return answer(id, {
				result: { tools: tools.map(tool => ({ name: tool.name, title: tool.label, description: tool.description, inputSchema: tool.parameters })) },
			});
		case "tools/call": {
			const name = params?.name;
			const args = params?.arguments;
			if (typeof name !== "string" || (args !== undefined && !isRecord(args))) {
				return answer(id, failure(-32602, "Invalid params: tools/call takes a tool's name and an arguments object"));
			}
			const tool = tools.find(candidate => candidate.name === name);
			if (!tool) return answer(id, failure(-32602, `Unknown tool: ${JSON.stringify(name)}`));
			hold();
			const outcome = await tool.run(args, request.signal).then(
				(output: string) => ({ text: output, isError: false }),
				(error: unknown) => ({ text: error instanceof HostToolError ? error.message : `${name} failed`, isError: true }),
			);
			return answer(id, { result: { content: [{ type: "text", text: outcome.text }], ...(outcome.isError ? { isError: true } : {}) } });
		}
		default:
			return answer(id, failure(-32601, `Method not found: ${JSON.stringify(message.method)}`));
	}
}

/** An answer to the request `id`: its result, or a JSON-RPC error. */
function answer(id: Id, outcome: { result: unknown } | { error: { code: number; message: string } }): Response {
	return Response.json({ jsonrpc: "2.0", id, ...outcome });
}

function failure(code: number, message: string): { error: { code: number; message: string } } {
	return { error: { code, message } };
}

/** Refuses a request whole, with an HTTP error status and a JSON-RPC error: with the request's id if it had a valid one. */
function refuse(status: number, message: string, headers: Record<string, string> = {}, code = -32000, id?: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id: isId(id) ? id : null, error: { code, message } }, { status, headers });
}

function isId(value: unknown): value is Id {
	return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}
