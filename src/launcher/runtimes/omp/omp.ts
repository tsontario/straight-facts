import type { AgentRuntime } from "../runtime";
import { OmpRpc } from "./rpc";

/**
 * omp as an agent runtime (decision 0006 §1), pinned under L-0013. The sandbox runs
 * `sf-session`, the image's script that starts omp in RPC mode with its settings and
 * environment (images/sandbox/omp/); the session is driven, and the control plane's tools
 * reach the agent, through omp's RPC mode (`OmpRpc`, RPC `set_host_tools`).
 */
export const omp: AgentRuntime<OmpRpc> = {
	name: "omp",
	tools: "rpc",
	command: model => ["sf-session", "--model", `anthropic/${model}`],
	start: sandbox => new OmpRpc(sandbox.stdin, sandbox.stdout),
};
