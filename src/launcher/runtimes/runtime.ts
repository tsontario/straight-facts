import type { HostTool } from "../host-tool";

/**
 * An agent runtime (decision 0006 §1): the agent program a task's sandbox runs. It says
 * three things: what the sandbox runs; how a session is driven; and how the control plane's
 * tools reach the agent. omp is the only one (`omp/`).
 *
 * Only the launcher uses a runtime. Everything else, the sandbox, gateway, halt, budgets,
 * the control plane's tools and the orchestrator, stays runtime-neutral, and a test fails
 * any other import of `src/launcher/runtimes/` (boundary.test.ts).
 */
export interface AgentRuntime<S extends AgentSession = AgentSession> {
	/** The runtime's name, as the launcher's messages give it. */
	readonly name: string;
	/**
	 * How the control plane's tools reach the agent (decision 0006 §2). `rpc`: the session's
	 * `setHostTools` gives them to it. `mcp`: the agent takes them from the control plane's MCP
	 * endpoint, through its gateway's tool route, which the launcher enables only for such a
	 * runtime; its session's `setHostTools` does nothing.
	 */
	readonly tools: "rpc" | "mcp";
	/**
	 * The command the task's sandbox runs, for a model in the price policy and the session's
	 * role. A verifier's session gets the runtime's file tools only, and loads no instruction
	 * files from the workspace: no `AGENTS.md`, `CLAUDE.md`, rule or skill (decision 0007 §4).
	 * The runtime's environment comes with the sandbox image: the sandbox sets no variable of
	 * a runtime's.
	 */
	command(model: string, role: SessionRole): readonly string[];
	/** Starts driving a session over the sandbox's stdin and stdout. */
	start(sandbox: SandboxStreams): S;
}

/**
 * Whose session a sandbox runs: a task's doer, which does the work, or its verifier, which
 * judges the doer's work in a workspace the doer filled (decision 0007 §4).
 */
export type SessionRole = "doer" | "verifier";

/** The sandbox's stdin and stdout, the only channel between it and the control plane (decision 0002 §1). */
export interface SandboxStreams {
	readonly stdin: SandboxStdin;
	readonly stdout: ReadableStream<Uint8Array>;
}

/** The sandbox's stdin: a Bun subprocess's pipe. */
export interface SandboxStdin {
	write(data: string): unknown;
	flush?(): unknown;
	end(): unknown;
}

/** One agent session, as the launcher drives it. */
export interface AgentSession {
	/** Resolves once the agent is up; rejects with a `RuntimeError` if the session ends first. */
	ready(): Promise<unknown>;
	/** How the control plane's tools reach the agent: gives it these tools, replacing any it had. */
	setHostTools(tools: readonly HostTool[]): Promise<void>;
	/** Prompts the agent once the session is idle, and resolves with the outcome once the session has settled. */
	prompt(message: string): Promise<PromptOutcome>;
	/** Gives the agent a message after its current turn, or starts a turn with it if the agent is idle. */
	followUp(message: string): Promise<void>;
	/** Resolves once the agent is idle, with nothing of ours on its way to it. */
	idle(): Promise<void>;
	/** Ends the session and waits for the agent's output to end. */
	close(): Promise<void>;
}

export interface PromptOutcome {
	readonly status: "completed" | "aborted" | "error";
	/** The runtime's error, when the prompt failed after it was accepted. */
	readonly error?: unknown;
}

/** A session that failed by itself: the agent's output ended, or broke its runtime's protocol. */
export class RuntimeError extends Error {
	override readonly name: string = "RuntimeError";
}
