import type { AgentRuntime } from "../runtime";
import { OmpRpc } from "./rpc";

/** Where a verifier's session writes its omp config: on the sandbox's /tmp tmpfs, since its root is read-only. */
const VERIFIER_CONFIG = "/tmp/sf-verifier.yml";

/**
 * Writes the verifier's omp config, then starts the session script with the arguments that
 * follow. The config turns off omp's `goal` tool, which omp still offers with `--tools` set.
 */
const VERIFIER_SCRIPT = `printf 'goal:\\n  enabled: false\\n' > ${VERIFIER_CONFIG} && exec sf-session "$@"`;

/**
 * omp as an agent runtime (decision 0006 §1), pinned under L-0013. The sandbox runs
 * `sf-session`, the image's script that starts omp in RPC mode with its settings and
 * environment (images/sandbox/omp/), and hands its arguments to omp; the session is driven,
 * and the control plane's tools reach the agent, through omp's RPC mode (`OmpRpc`, RPC
 * `set_host_tools`).
 *
 * A verifier's session (decision 0007 §4) adds, on the command line:
 * - `--tools read,grep,glob,edit,write`: omp's file tools and no other of its own, so no
 *   shell, eval, subagents, memory or messaging. Host tools given over RPC still reach it;
 * - `--no-context-files`: no `AGENTS.md` or `CLAUDE.md` from the workspace;
 * - `--no-rules` and `--no-skills`: no omp rule or skill from the workspace;
 * - `--config`, a file written on the sandbox's tmpfs that turns off omp's `goal` tool,
 *   which `--tools` leaves in place.
 *
 * A doer could plant any of those files for the verifier to read as instructions.
 */
export const omp: AgentRuntime<OmpRpc> = {
	name: "omp",
	tools: "rpc",
	command: (model, role) => {
		const session = ["--model", `anthropic/${model}`];
		if (role === "doer") return ["sf-session", ...session];
		return ["sh", "-c", VERIFIER_SCRIPT, "sf-session", ...session, "--tools", "read,grep,glob,edit,write", "--no-context-files", "--no-rules", "--no-skills", "--config", VERIFIER_CONFIG];
	},
	start: sandbox => new OmpRpc(sandbox.stdin, sandbox.stdout),
};
