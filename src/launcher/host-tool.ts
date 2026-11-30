/**
 * The control plane's tools, defined once for every agent runtime (decision 0006 §2). Each
 * runtime gives them to its agent its own way; omp through RPC `set_host_tools`.
 */

/**
 * A tool the agent calls and the control plane runs (omp's host tools). Its arguments come
 * from the model, so `run` treats them as untrusted. It returns the text the agent sees.
 */
export interface HostTool {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	/** The arguments' JSON Schema. */
	readonly parameters: Readonly<Record<string, unknown>>;
	run(args: unknown, signal: AbortSignal): Promise<string>;
}

/** A host tool's failure the agent should see as a failed call, with this message. */
export class HostToolError extends Error {
	override readonly name = "HostToolError";
}
