/**
 * The gateway's fixed addresses and read-only endpoints (decision 0002 §2).
 *
 * Hosts that accept writes from anyone holding a token are never reachable over
 * HTTPS. The gateway serves each of them as a plain-HTTP reverse proxy inside
 * the task network, on its own port, accepting only GET and HEAD.
 */

/** The gateway's name on the task network. */
export const GATEWAY_HOST = "gateway";
/** The forward proxy: CONNECT for HTTPS, absolute-form requests for plain HTTP. */
export const PROXY_PORT = 3128;
/** The model route: the sandbox's `ANTHROPIC_BASE_URL`, forwarded to the control plane's model proxy. */
export const MODEL_PORT = 4080;
/** The header the gateway adds to model calls and tool calls; the sandbox never sees the token it carries. */
export const TASK_TOKEN_HEADER = "x-straight-facts-task-token";
/**
 * The tool route (decision 0006 §2): the control plane's tools as one HTTP MCP server, at
 * `http://gateway:4081/tools`, forwarded to the control plane's MCP endpoint at the same path.
 */
export const TOOLS_PORT = 4081;
export const TOOLS_PATH = "/tools";
/** The largest MCP request the tool route forwards and the MCP endpoint reads: omp's RPC frame limit. */
export const MAX_TOOL_REQUEST_BYTES = 1 << 20;

export interface ReadOnlyEndpoint {
	readonly host: string;
	readonly port: number;
	readonly upstream: string;
}

/** The npm registry's endpoint, which a sandbox's bun and npm use as their registry when the profile lists it. */
export const NPM_ENDPOINT: ReadOnlyEndpoint = { host: "registry.npmjs.org", port: 4873, upstream: "https://registry.npmjs.org" };

export const READ_ONLY_ENDPOINTS: readonly ReadOnlyEndpoint[] = [NPM_ENDPOINT, { host: "github.com", port: 4874, upstream: "https://github.com" }];

export const READ_ONLY_ENDPOINT_HOSTS: readonly string[] = READ_ONLY_ENDPOINTS.map(endpoint => endpoint.host);

/** The URL a sandbox uses for a read-only endpoint, e.g. as `bun install --registry`. */
export function endpointUrl(endpoint: ReadOnlyEndpoint): string {
	return `http://${GATEWAY_HOST}:${endpoint.port}`;
}
