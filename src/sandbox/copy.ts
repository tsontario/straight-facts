import { SandboxError, containerName, dockerClientEnv, sandboxRunArgs } from "./sandbox";

/**
 * Copies a workspace into an empty directory (decision 0007 §4, the `run` tool's step 2).
 *
 * Two sandboxes with no network do it, under the task's labels, so a halt finds them:
 * `sf-copy-from-<task>` mounts the workspace read-only and writes it to its stdout as a
 * tar archive; `sf-copy-to-<task>` mounts the empty directory and unpacks the archive
 * from its stdin. The control plane forwards the bytes from one to the other and nothing
 * else: it never parses or stores the archive, and follows no link in the workspace, so a
 * symlink in it stays a symlink in the copy, never the content of what it points to, and
 * the control plane still never reads a workspace (decision 0002 §5). Only the image's tar
 * runs in them, so no code from the workspace runs here; and nothing comes back from
 * either but its exit code and the tail of its stderr.
 */

export interface CopySpec {
	readonly taskId: string;
	readonly laneId: string;
	readonly repo: string;
	/** Absolute host path of the workspace to copy, mounted read-only. */
	readonly from: string;
	/** Absolute host path of an empty directory, which receives the copy. */
	readonly to: string;
	/** How long the copy may take, at most; five minutes by default. */
	readonly timeoutMs?: number;
}

/** The most the control plane forwards from one container to the other: 1 GiB. */
export const MAX_COPY_BYTES = 1024 ** 3;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** How long a killed container has to exit before it is killed again. */
const KILL_RETRY_MS = 5_000;
/** How long a removed container may take to disappear. */
const REMOVE_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CHARS = 4096;

/**
 * Copies `spec.from` into `spec.to`. Throws `SandboxError` if either container fails, or
 * the copy takes longer than its time or forwards more than `maxBytes`, killing both. Either
 * way, neither container is left once it returns.
 */
export async function copyWorkspace(image: string, spec: CopySpec, maxBytes: number = MAX_COPY_BYTES): Promise<void> {
	const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!(timeoutMs > 0)) throw new SandboxError("a copy needs time to run");
	const task = { taskId: spec.taskId, laneId: spec.laneId, repo: spec.repo, network: "none", readOnly: [] };
	// Both argument lists are built, and so validated, before either container starts.
	const fromArgs = sandboxRunArgs(image, { ...task, role: "copy-from", workspace: spec.from, command: ["tar", "-C", "/workspace", "-cf", "-", "."] });
	const toArgs = sandboxRunArgs(image, { ...task, role: "copy-to", workspace: spec.to, command: ["tar", "-C", "/workspace", "-xpf", "-"] });
	const names = { from: containerName(spec.taskId, "copy-from"), to: containerName(spec.taskId, "copy-to") };

	let failure: string | undefined;
	const exits: Promise<number>[] = [];
	let killing: Promise<unknown> | undefined;
	/** Fails the copy, and kills both containers, once. */
	const fail = (message: string): void => {
		failure ??= message;
		killing ??= Promise.all([names.from, names.to].map((name, index) => killUntilExited(name, exits[index] ?? Promise.resolve(0))));
	};
	let forwarded = 0;
	const from = Bun.spawn(["docker", ...fromArgs], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: dockerClientEnv() });
	exits.push(from.exited);
	const counted = from.stdout.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				forwarded += chunk.byteLength;
				if (forwarded > maxBytes) {
					fail(`the workspace's archive is larger than ${maxBytes} bytes`);
					controller.error(new SandboxError("the copy is too large"));
					return;
				}
				controller.enqueue(chunk);
			},
		}),
	);
	const to = Bun.spawn(["docker", ...toArgs], { stdin: counted, stdout: "ignore", stderr: "pipe", env: dockerClientEnv() });
	exits.push(to.exited);
	const stderrs = [tail(from.stderr), tail(to.stderr)];
	const timer = setTimeout(() => fail(`the copy took longer than ${timeoutMs} ms`), timeoutMs);
	try {
		// Either container failing ends the copy: the other may be left waiting on a pipe.
		await Promise.all([
			from.exited.then(code => code === 0 || fail(`${names.from} exited with ${code}`)),
			to.exited.then(code => code === 0 || fail(`${names.to} exited with ${code}`)),
		]);
		await killing;
		if (failure !== undefined) {
			const [fromErr, toErr] = await Promise.all(stderrs);
			throw new SandboxError(`could not copy the workspace: ${failure}\n${names.from}: ${fromErr?.trim()}\n${names.to}: ${toErr?.trim()}`);
		}
	} finally {
		clearTimeout(timer);
		// Both ran with --rm; make sure neither is left, whatever happened.
		await Promise.all([removeContainer(names.from), removeContainer(names.to)]);
	}
}

/**
 * Empties a copy the host can't remove: a run can take the write permission off its
 * directories, or nest them deeper than the host's paths reach. A container with no
 * network, in the `copy-to` role, as the copy's owner, gives every directory back its write
 * permission and deletes everything in it, following no link (`find -delete` works down
 * the tree a directory at a time, however deep). The host then removes the empty directory.
 * Throws `SandboxError` if it fails; the container is gone either way.
 */
export async function emptyWorkspace(image: string, spec: { readonly taskId: string; readonly laneId: string; readonly repo: string; readonly dir: string }): Promise<void> {
	const name = containerName(spec.taskId, "copy-to");
	const args = sandboxRunArgs(image, {
		taskId: spec.taskId,
		laneId: spec.laneId,
		repo: spec.repo,
		network: "none",
		readOnly: [],
		role: "copy-to",
		workspace: spec.dir,
		command: ["sh", "-c", "chmod -R u+rwx /workspace && find /workspace -mindepth 1 -delete"],
	});
	try {
		const proc = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: dockerClientEnv() });
		const timer = setTimeout(() => void killUntilExited(name, proc.exited), DEFAULT_TIMEOUT_MS);
		const [stderr, code] = await Promise.all([tail(proc.stderr), proc.exited]);
		clearTimeout(timer);
		if (code !== 0) throw new SandboxError(`could not empty the copy (exit ${code}): ${stderr.trim()}`);
	} finally {
		await removeContainer(name);
	}
}

/**
 * Kills a container, which was started with --rm, so Docker then removes it. Kills it
 * again every few seconds until its docker client has exited.
 */
export async function killUntilExited(name: string, exited: Promise<number>): Promise<void> {
	for (;;) {
		await Bun.spawn(["docker", "kill", name], { stdout: "ignore", stderr: "ignore", env: dockerClientEnv() }).exited;
		if (await Promise.race([exited.then(() => true), Bun.sleep(KILL_RETRY_MS).then(() => false)])) return;
	}
}

/** Force-removes a container by name, and waits until Docker no longer lists it; throws if it stays. */
export async function removeContainer(name: string): Promise<void> {
	const deadline = performance.now() + REMOVE_TIMEOUT_MS;
	for (;;) {
		// A container Docker is already removing after --rm can't be removed again, and is listed until it is gone.
		await Bun.spawn(["docker", "rm", "--force", name], { stdout: "ignore", stderr: "ignore", env: dockerClientEnv() }).exited;
		const list = Bun.spawn(["docker", "ps", "--all", "--quiet", "--filter", `name=^/${name}$`], { stdout: "pipe", stderr: "ignore", env: dockerClientEnv() });
		const [listed, code] = await Promise.all([new Response(list.stdout).text(), list.exited]);
		if (code === 0 && listed.trim() === "") return;
		if (performance.now() > deadline) throw new SandboxError(`container ${name} is still there after docker rm --force`);
		await Bun.sleep(250);
	}
}

/** Drains a stream, and settles with its last characters, for error messages. */
async function tail(stream: ReadableStream<Uint8Array>): Promise<string> {
	let kept = "";
	const decoder = new TextDecoder();
	try {
		for await (const chunk of stream) kept = (kept + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_CHARS);
	} catch {
		// What was read so far is what there is.
	}
	return kept;
}
