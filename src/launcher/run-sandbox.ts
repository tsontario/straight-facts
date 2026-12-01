import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import { scopeCovers } from "../gateway/halt";
import { HaltState, writeHaltFile } from "../halt/halt";
import { copyWorkspace, emptyWorkspace, killUntilExited, removeContainer } from "../sandbox/copy";
import { startTaskNetwork, type TaskNetwork } from "../sandbox/network";
import { containerName, startSandbox, validateTask } from "../sandbox/sandbox";
import type { NetworkProfile } from "../tasks/taxonomy";
import { LaunchError, LaunchRefused, type ControlPlane, type StopReason } from "./launcher";

/**
 * Run sandboxes (decision 0007 §4, the `run` tool): where a command the verifier asks for
 * runs, on a copy of the verifier's workspace.
 *
 * The invariant (L-0020 §2, §4, §5): the doer's code, and anything the verifier derives from
 * it, runs only where no control-plane tool, no model and no verifier runtime can be
 * reached. So a run sandbox has a gateway of its own, on the kind's verifier network
 * profile, with no model route and no tool route; no task token is registered for it, and
 * the runner takes no model proxy to register one with. It gets no host tools, and its
 * stdin is closed at once, so nothing reaches it but the copy. For each run the control
 * plane:
 *
 * 1. refuses it, recording `launch.refused`, if a halt covers its lane or repository, and
 *    rewrites the halt file its gateway reads;
 * 2. copies the verifier's workspace as it stands into a fresh directory under
 *    `spec.copies`, through two sandboxes with no network (copy.ts), so it follows no
 *    link in it and never reads it (decision 0002 §5);
 * 3. starts the run's gateway and network, and its sandbox on the copy, under the run's
 *    id, `<task>--v<n>--r<m>`, with its labels, so a halt kills it; and runs
 *    `sh -c <command>` there, keeping the last `outputBytes` bytes of what it prints;
 * 4. kills the sandbox at its time limit, or at once when `signal` aborts, retrying until
 *    it is gone;
 * 5. records `sandbox.started` and `sandbox.stopped`, with its wall time (L-0027 §6), and
 *    destroys the sandbox, its gateway and networks, and the copy, whatever happened.
 *
 * Nothing comes back from a run but its exit code and its output.
 */

export interface RunSpec {
	/** The run's id, `<task>--v<n>--r<m>`, which its containers and networks are named and labelled with. */
	readonly runId: string;
	readonly laneId: string;
	readonly repo: string;
	/** The network the run gets: its task kind's `verifierNetwork`. */
	readonly profile: NetworkProfile;
	/** The verifier's workspace on the host; copied, never mounted into the run sandbox. */
	readonly workspace: string;
	/** The host directory under which the copy is made, and removed afterwards. */
	readonly copies: string;
	/** Run as `sh -c <command>`. */
	readonly command: string;
	readonly timeoutMs: number;
	/** How much output is kept: the last this many bytes. */
	readonly outputBytes: number;
	/** Stops the run at once. */
	readonly signal?: AbortSignal;
}

export interface RunResult {
	/** The command's exit code; null if it was killed (timed out, stopped, halted). */
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	/** Why it was killed, if it was. */
	readonly stopped: "timed_out" | "aborted" | "halted" | undefined;
	/** The kept output, stdout and stderr interleaved as they arrived, decoded as UTF-8. */
	readonly output: string;
	/** The total bytes it printed. */
	readonly outputBytes: number;
	/** Whether output was dropped. */
	readonly cut: boolean;
	/** The run sandbox's wall time, start to exit. */
	readonly wallMs: number;
	/** Whether the run sandbox, its gateway and networks, and the copy were all removed afterwards. */
	readonly cleanedUp: boolean;
}

/** A timer can't wait longer than this (about 24.8 days). */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const STOPPED: Readonly<Record<StopReason, RunResult["stopped"]>> = { exited: undefined, deadline: "timed_out", stopped: "aborted", halted: "halted" };

/**
 * Runs a command in a run sandbox on a copy of the verifier's workspace. Throws
 * `LaunchRefused("halted")` if a halt covers the run's lane or repository before it starts,
 * and `signal`'s reason if it aborted before then.
 */
export async function runInSandbox(plane: Pick<ControlPlane, "log" | "approvers" | "haltDir" | "images">, spec: RunSpec): Promise<RunResult> {
	validateTask({ taskId: spec.runId, laneId: spec.laneId, repo: spec.repo });
	if (!(spec.timeoutMs > 0) || spec.timeoutMs > MAX_TIMEOUT_MS) throw new LaunchError("a run's time limit must be positive and within 24 days");
	if (!Number.isSafeInteger(spec.outputBytes) || spec.outputBytes < 0) throw new LaunchError("a run's output limit must be a whole number of bytes");
	const target = { lane: spec.laneId, repo: spec.repo };
	const record = (type: string, payload: JsonValue): void => {
		plane.log.append({ type, actor: "control-plane", task: spec.runId, lane: spec.laneId, payload });
	};
	const covered = (): boolean => new HaltState(plane.log, plane.approvers).refresh().covers(target);
	const refuse = (): LaunchRefused => {
		record("launch.refused", { code: "halted" });
		return new LaunchRefused("halted", `a halt covers lane ${spec.laneId} or ${spec.repo}`);
	};

	if (covered()) throw refuse();
	const halted = await writeHaltFile({ log: plane.log, approvers: plane.approvers, haltDir: plane.haltDir });
	if (halted.some(scope => scopeCovers(scope, target))) throw refuse();
	spec.signal?.throwIfAborted();
	const copy = await mkdtemp(join(spec.copies, `${spec.runId}-`));
	let network: TaskNetwork | undefined;
	let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	try {
		await copyWorkspace(plane.images.sandbox, { taskId: spec.runId, laneId: spec.laneId, repo: spec.repo, from: spec.workspace, to: copy });
		// No model and no tools: the gateway serves neither route, and holds no token.
		network = await startTaskNetwork(plane.images.gateway, { taskId: spec.runId, laneId: spec.laneId, repo: spec.repo, profile: spec.profile, haltDir: plane.haltDir });
		// The copy and the gateway take a while: a halt or a stop may have come meanwhile.
		if (covered()) throw refuse();
		spec.signal?.throwIfAborted();
		proc = startSandbox(plane.images.sandbox, {
			taskId: spec.runId,
			laneId: spec.laneId,
			repo: spec.repo,
			network: network.name,
			workspace: copy,
			command: ["sh", "-c", spec.command],
			readOnly: spec.profile.readOnly,
		});
	} catch (error) {
		await cleanUp(plane.images.sandbox, spec, network, copy).catch(() => {});
		// A halt raised meanwhile kills the copying containers or the gateway itself, which fails the step it stopped.
		if (!(error instanceof LaunchRefused) && covered()) throw refuse();
		throw error;
	}
	const sandbox = proc;
	const taskNetwork = network;

	// From here a sandbox runs: its time limit and its cleanup are in place before anything else.
	const started = performance.now();
	void sandbox.stdin.end();
	// Set by the time limit or the signal; widened, since only closures assign it.
	let reason = "exited" as StopReason;
	let exited = false;
	const kill = (why: StopReason): void => {
		if (exited || reason !== "exited") return;
		reason = why;
		void killUntilExited(containerName(spec.runId), sandbox.exited);
	};
	const timer = setTimeout(() => kill("deadline"), spec.timeoutMs);
	const abort = (): void => kill("stopped");
	spec.signal?.addEventListener("abort", abort, { once: true });
	const output = new OutputTail(spec.outputBytes);
	const reading = Promise.all([output.drain(sandbox.stdout), output.drain(sandbox.stderr)]);
	let result: RunResult;
	try {
		record("sandbox.started", { purpose: "run", sandbox: plane.images.sandbox, gateway: plane.images.gateway, minutes: spec.timeoutMs / 60_000 });
		if (spec.signal?.aborted) abort();
		const code = await sandbox.exited;
		exited = true;
		const wallMs = Math.round(performance.now() - started);
		clearTimeout(timer);
		spec.signal?.removeEventListener("abort", abort);
		await reading;
		// Killed by a halt, which kills every container in its scope itself.
		const why: StopReason = reason === "exited" && covered() ? "halted" : reason;
		record("sandbox.stopped", { reason: why, exit_code: code, wall_ms: wallMs });
		result = {
			exitCode: why === "exited" ? code : null,
			timedOut: why === "deadline",
			stopped: STOPPED[why],
			output: output.text(),
			outputBytes: output.total,
			cut: output.cut,
			wallMs,
			cleanedUp: true,
		};
	} catch (error) {
		clearTimeout(timer);
		spec.signal?.removeEventListener("abort", abort);
		await cleanUp(plane.images.sandbox, spec, taskNetwork, copy, containerName(spec.runId)).catch(() => {});
		throw error;
	}
	// The sandbox ran with --rm, and its docker client has exited, so Docker has removed it
	// unless the client failed; the network can't be removed while it is attached. A run that
	// ran is a run that ran, its wall time to be charged, even if what it left can't be removed.
	const cleanedUp = await cleanUp(plane.images.sandbox, spec, taskNetwork, copy, containerName(spec.runId)).then(
		() => true,
		() => false,
	);
	return cleanedUp ? result : { ...result, cleanedUp };
}

/**
 * Removes the run's sandbox, if it is named, then its gateway and networks, then the copy.
 * Each step is tried whatever the others did; the first failure is thrown after all of them.
 */
async function cleanUp(image: string, spec: RunSpec, network: TaskNetwork | undefined, copy: string, sandbox?: string): Promise<void> {
	const failures: unknown[] = [];
	if (sandbox !== undefined) await removeContainer(sandbox).catch((error: unknown) => failures.push(error));
	await network?.stop().catch((error: unknown) => failures.push(error));
	await removeCopy(image, spec, copy).catch((error: unknown) => failures.push(error));
	if (failures.length > 0) throw failures[0];
}

/**
 * The last `limit` bytes of a run's output, from stdout and stderr in the order they
 * arrived, and how many bytes it printed in all.
 */
class OutputTail {
	readonly #limit: number;
	readonly #chunks: Uint8Array[] = [];
	#kept = 0;
	total = 0;

	constructor(limit: number) {
		this.#limit = limit;
	}

	get cut(): boolean {
		return this.total > this.#kept;
	}

	/** Reads a stream to its end, keeping its bytes; a stream that fails ends there. */
	async drain(stream: ReadableStream<Uint8Array>): Promise<void> {
		try {
			for await (const chunk of stream) this.#push(chunk);
		} catch {
			// What was read so far is kept.
		}
	}

	text(): string {
		return new TextDecoder().decode(Buffer.concat(this.#chunks));
	}

	#push(chunk: Uint8Array): void {
		this.total += chunk.byteLength;
		const part = chunk.byteLength > this.#limit ? chunk.slice(chunk.byteLength - this.#limit) : chunk;
		if (part.byteLength === 0) return;
		this.#chunks.push(part);
		this.#kept += part.byteLength;
		while (this.#kept > this.#limit) {
			const first = this.#chunks[0];
			if (first === undefined) break;
			const excess = this.#kept - this.#limit;
			if (first.byteLength <= excess) {
				this.#chunks.shift();
				this.#kept -= first.byteLength;
			} else {
				this.#chunks[0] = first.slice(excess);
				this.#kept -= excess;
			}
		}
	}
}

/**
 * Removes a run's copy. A run can take the write permission off its directories, or nest
 * them deeper than the host's paths reach, so if the host can't remove it, a sandbox with
 * no network empties it, as the copy's owner, following no link, and the host removes the
 * empty directory.
 */
async function removeCopy(image: string, spec: RunSpec, copy: string): Promise<void> {
	try {
		await rm(copy, { recursive: true, force: true });
		return;
	} catch {
		await emptyWorkspace(image, { taskId: spec.runId, laneId: spec.laneId, repo: spec.repo, dir: copy });
	}
	await rm(copy, { recursive: true, force: true });
}
