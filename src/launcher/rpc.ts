import { isRecord } from "../util/guards";

/**
 * The control plane's side of omp's RPC mode (omp v19.2.1, `docs/rpc.md`): one JSON object
 * per line each way, over a sandbox's stdin and stdout (decision 0002 §1). omp runs inside
 * the sandbox, so every frame from it is untrusted: frames are parsed only as data, bounded
 * in size, and matched to requests only by the ids this side chose.
 */

/** omp's frames are at most 1 MiB on protocol v1; a longer line ends the session. */
const MAX_FRAME_CHARS = 1 << 20;

export type RpcFrame = Readonly<Record<string, unknown>>;

export interface PromptOutcome {
	readonly status: "completed" | "aborted" | "error";
	/** omp's error, when the prompt failed after it was accepted. */
	readonly error?: unknown;
}

export class RpcError extends Error {
	override readonly name = "RpcError";
}

/** The sandbox's stdin: a Bun subprocess's pipe. */
export interface RpcWriter {
	write(data: string): unknown;
	flush?(): unknown;
	end(): unknown;
}

interface PendingPrompt {
	readonly result: PromiseWithResolvers<PromptOutcome>;
	/** Set once omp has reported the prompt's outcome but not yet that the session settled. */
	outcome?: PromptOutcome;
}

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

export class OmpRpc {
	readonly #stdin: RpcWriter;
	readonly #onEvent: (frame: RpcFrame) => void;
	readonly #ready = Promise.withResolvers<RpcFrame>();
	readonly #responses = new Map<string, PromiseWithResolvers<RpcFrame>>();
	readonly #prompts = new Map<string, PendingPrompt>();
	readonly #closed: Promise<void>;
	#hostTools = new Map<string, HostTool>();
	/** Host tool calls in progress, by omp's call id, so omp can cancel them. */
	readonly #calls = new Map<string, AbortController>();
	#next = 0;
	#failure: Error | undefined;
	/**
	 * Whether the agent may be working, as omp's frames tell it, in the order omp wrote them:
	 * a turn runs from `agent_start` to `session_settled`, messages wait in omp's queue, and
	 * a prompt or follow-up of ours is on its way. omp refuses a prompt while it works.
	 */
	#running = false;
	#queued = 0;
	#sending = 0;
	#changed = Promise.withResolvers<void>();

	/** `onEvent` receives every frame that answers no request: session events, notices. */
	constructor(stdin: RpcWriter, stdout: ReadableStream<Uint8Array>, onEvent: (frame: RpcFrame) => void = () => {}) {
		this.#stdin = stdin;
		this.#onEvent = onEvent;
		// Nobody may be waiting for `ready` when omp exits early; the failure is kept, not thrown.
		this.#ready.promise.catch(() => {});
		this.#closed = this.#read(stdout);
	}

	/** omp's `ready` frame, the first it writes. */
	ready(): Promise<RpcFrame> {
		return this.#ready.promise;
	}

	/**
	 * Gives the agent these host tools, replacing any it had. Each is a top-level tool
	 * (`loadMode: "essential"`), not a command the agent runs through bash.
	 */
	async setHostTools(tools: readonly HostTool[]): Promise<void> {
		this.#hostTools = new Map(tools.map(tool => [tool.name, tool]));
		await this.command("set_host_tools", {
			tools: tools.map(tool => ({ name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters, loadMode: "essential" })),
		});
	}

	/** Resolves once omp's output has ended. */
	get closed(): Promise<void> {
		return this.#closed;
	}

	/** Sends a command and returns its response's `data`; rejects if omp refuses it. */
	async command(type: string, fields: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
		if (this.#failure) throw this.#failure;
		const id = this.#id();
		const response = this.#await(id);
		this.#send({ ...fields, id, type });
		const frame = await response;
		if (frame.success !== true) throw new RpcError(`${type}: ${typeof frame.error === "string" ? frame.error : "refused"}`);
		return frame.data;
	}

	/**
	 * Resolves once the session is idle: no turn running, nothing in omp's queue, and no
	 * prompt or follow-up of ours on its way. Rejects if omp has failed.
	 */
	async idle(): Promise<void> {
		while (!this.#failure && this.#busy) await this.#changed.promise;
		if (this.#failure) throw this.#failure;
	}

	/**
	 * Sends a prompt once the session is idle, one at a time, and resolves with its outcome
	 * once the session has settled: the response only admits a prompt, and omp reports its
	 * end with `prompt_result`.
	 */
	async prompt(message: string): Promise<PromptOutcome> {
		// Checked here, not through idle(), so that the check and the claim happen in one step:
		// two prompts waiting at once can't both find the session idle.
		while (!this.#failure && this.#busy) await this.#changed.promise;
		if (this.#failure) throw this.#failure;
		this.#sending += 1;
		try {
			const id = this.#id();
			const pending: PendingPrompt = { result: Promise.withResolvers<PromptOutcome>() };
			// Rejected if omp fails while the prompt is still being admitted, before anyone awaits it.
			pending.result.promise.catch(() => {});
			this.#prompts.set(id, pending);
			const response = this.#await(id);
			this.#send({ id, type: "prompt", message });
			const frame = await response;
			if (frame.success !== true) {
				this.#prompts.delete(id);
				throw new RpcError(`prompt: ${typeof frame.error === "string" ? frame.error : "refused"}`);
			}
			// A prompt the agent never saw (a slash command, say) gets no prompt_result.
			if (isRecord(frame.data) && frame.data.agentInvoked === false) {
				this.#prompts.delete(id);
				return { status: "completed" };
			}
			return await pending.result.promise;
		} finally {
			this.#sending -= 1;
			this.#change();
		}
	}

	/**
	 * Gives the agent a message after its current turn, or starts a turn with it if the
	 * agent is idle; prompts wait until the session has settled after it.
	 */
	async followUp(message: string): Promise<void> {
		this.#sending += 1;
		try {
			await this.command("follow_up", { message });
		} finally {
			this.#sending -= 1;
			this.#change();
		}
	}

	/** Ends the session: closes omp's stdin, which it treats as shutdown, and waits for its output to end. */
	async close(): Promise<void> {
		if (!this.#failure) this.#stdin.end();
		await this.#closed;
	}

	#id(): string {
		this.#next += 1;
		return `sf-${this.#next}`;
	}

	#await(id: string): Promise<RpcFrame> {
		const response = Promise.withResolvers<RpcFrame>();
		this.#responses.set(id, response);
		return response.promise;
	}

	/** Whether the agent may be working: a turn runs, omp's queue holds messages, or one of ours is on its way. */
	get #busy(): boolean {
		return this.#running || this.#queued > 0 || this.#sending > 0;
	}

	/** Wakes whatever waits on the session's state. */
	#change(): void {
		this.#changed.resolve();
		this.#changed = Promise.withResolvers<void>();
	}

	#send(frame: RpcFrame): void {
		this.#stdin.write(`${JSON.stringify(frame)}\n`);
		this.#stdin.flush?.();
	}

	async #read(stdout: ReadableStream<Uint8Array>): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
					if (newline > MAX_FRAME_CHARS) throw new RpcError("omp wrote a frame longer than 1 MiB");
					this.#dispatch(buffer.slice(0, newline));
					buffer = buffer.slice(newline + 1);
				}
				// An unfinished frame is bounded too, so a frame without a newline can't grow forever.
				if (buffer.length > MAX_FRAME_CHARS) throw new RpcError("omp wrote a frame longer than 1 MiB");
			}
			this.#fail(new RpcError("omp ended its output"));
		} catch (error) {
			this.#fail(error instanceof Error ? error : new RpcError(String(error)));
		}
	}

	#dispatch(line: string): void {
		let frame: unknown;
		try {
			frame = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(frame)) return;
		const id = typeof frame.id === "string" ? frame.id : undefined;
		if (frame.type === "ready") {
			this.#ready.resolve(frame);
			return;
		}
		if (frame.type === "response" && id !== undefined) {
			const waiting = this.#responses.get(id);
			if (waiting) {
				this.#responses.delete(id);
				waiting.resolve(frame);
				return;
			}
		}
		if (frame.type === "prompt_result" && id !== undefined) {
			const pending = this.#prompts.get(id);
			if (pending) {
				const outcome = promptOutcome(frame);
				if (frame.sessionSettled === true) {
					// The session has settled, whether or not a `session_settled` frame follows.
					this.#running = false;
					this.#prompts.delete(id);
					pending.result.resolve(outcome);
				} else {
					pending.outcome = outcome;
				}
				return;
			}
		}
		if (frame.type === "agent_start") {
			this.#running = true;
			this.#change();
		}
		if (frame.type === "queue_update") {
			const length = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
			this.#queued = length(frame.steering) + length(frame.followUp);
			this.#change();
		}
		if (frame.type === "session_settled") {
			for (const [promptId, pending] of this.#prompts) {
				if (!pending.outcome) continue;
				this.#prompts.delete(promptId);
				pending.result.resolve(pending.outcome);
			}
			this.#running = false;
			this.#change();
		}
		if (frame.type === "host_tool_call" && id !== undefined) {
			this.#call(id, typeof frame.toolName === "string" ? frame.toolName : "", frame.arguments);
			return;
		}
		if (frame.type === "host_tool_cancel" && typeof frame.targetId === "string") {
			this.#calls.get(frame.targetId)?.abort();
			return;
		}
		this.#onEvent(frame);
	}

	/**
	 * Runs a host tool call and answers it. An unknown tool, a `HostToolError` or any other
	 * failure is answered as a failed call; only a `HostToolError`'s message reaches the
	 * agent, so no other error's detail leaks into the session.
	 */
	#call(id: string, name: string, args: unknown): void {
		const reply = (text: string, isError: boolean): void => {
			this.#calls.delete(id);
			if (this.#failure) return;
			this.#send({ type: "host_tool_result", id, ...(isError ? { isError: true } : {}), result: { content: [{ type: "text", text }] } });
		};
		const tool = this.#hostTools.get(name);
		if (!tool) {
			reply("no such host tool", true);
			return;
		}
		const controller = new AbortController();
		this.#calls.set(id, controller);
		tool.run(args, controller.signal).then(
			text => reply(text, false),
			(error: unknown) => reply(error instanceof HostToolError ? error.message : `${name} failed`, true),
		);
	}

	#fail(error: Error): void {
		for (const call of this.#calls.values()) call.abort();
		this.#failure ??= error;
		this.#ready.reject(this.#failure);
		for (const waiting of this.#responses.values()) waiting.reject(this.#failure);
		for (const pending of this.#prompts.values()) pending.result.reject(this.#failure);
		this.#responses.clear();
		this.#prompts.clear();
		this.#change();
	}
}

function promptOutcome(frame: RpcFrame): PromptOutcome {
	const status = frame.status === "completed" || frame.status === "aborted" ? frame.status : "error";
	return frame.error === undefined ? { status } : { status, error: frame.error };
}
