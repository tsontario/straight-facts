import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { git, gitOk, GitError } from "./git";

/**
 * The control plane's own clone of a task's repository (decision 0002 §5): bare, so no
 * work tree is ever checked out and no repository content is ever run, and fetched only
 * from the repository's fixed remote or from a bundle the control plane itself wrote.
 *
 * Fetches into a clone are serialized, across processes, by the lock file
 * `sf-fetch.lock` in it: `record` and a session's `submit_work` or catch-up can fetch into
 * the same clone at once. The lock holds the process id of its holder; a lock whose holder
 * no longer runs is removed, and so is one left without a process id for 5 seconds, whose
 * holder stopped between making it and writing it. A fetch waits for the lock for at most
 * `lockWaitMs`, two minutes by default, then fails, naming the lock file.
 * - Limit: two waiters that find the same dead holder at once can both remove the lock;
 *   the second can then remove the first's new one, and their fetches overlap, as every
 *   fetch could before the lock.
 */

const SHA = /^[0-9a-f]{40}$/;
const FETCH_LOCK = "sf-fetch.lock";
const LOCK_WAIT_MS = 120_000;
const LOCK_POLL_MS = 25;
/** How long a lock file without a process id counts as held: its holder writes the id as it makes the file. */
const UNWRITTEN_LOCK_MS = 5_000;

export interface CloneOptions {
	/** How long a fetch waits for another's lock; two minutes by default. */
	readonly lockWaitMs?: number;
}

export class ControlClone {
	private constructor(
		readonly dir: string,
		/** The repository's fixed remote: an `https://` URL, or a local path in tests. */
		readonly remote: string,
		private readonly lockWaitMs: number,
	) {}

	/** Opens the clone at `dir`, creating an empty bare repository there if there is none. */
	static async open(dir: string, remote: string, options: CloneOptions = {}): Promise<ControlClone> {
		if (!remote.startsWith("https://") && !isAbsolute(remote)) throw new GitError(`a remote must be an https:// URL or an absolute path, not ${JSON.stringify(remote)}`);
		if (!existsSync(join(dir, "HEAD"))) {
			mkdirSync(dirname(dir), { recursive: true });
			await gitOk(dirname(dir), ["init", "--bare", "--quiet", dir]);
		}
		return new ControlClone(dir, remote, options.lockWaitMs ?? LOCK_WAIT_MS);
	}

	/** Whether the remote is reached through git's local file transport (tests only). */
	get #local(): boolean {
		return !this.remote.startsWith("https://");
	}

	run(args: readonly string[], options: Parameters<typeof git>[2] = {}): ReturnType<typeof gitOk> {
		return gitOk(this.dir, args, { ...options, allowFile: options.allowFile ?? this.#local });
	}

	/** Fetches `branch` from the remote into `ref`; returns its commit, or undefined if the remote has no such branch. */
	async fetchBranch(branch: string, ref: string): Promise<string | undefined> {
		const listed = await this.run(["ls-remote", "--heads", this.remote, `refs/heads/${branch}`]);
		if (listed.trim() === "") return undefined;
		await this.#fetching(() => this.run(["fetch", "--quiet", "--no-tags", this.remote, `+refs/heads/${branch}:${ref}`]));
		return this.commit(ref);
	}

	/** The commit a ref or revision names. */
	async commit(revision: string): Promise<string> {
		const sha = (await this.run(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`])).trim();
		if (!SHA.test(sha)) throw new GitError(`not a commit: ${revision}`);
		return sha;
	}

	async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
		const result = await git(this.dir, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFile: this.#local });
		if (result.code > 1) throw new GitError(`git merge-base failed: ${result.stderr.trim()}`);
		return result.code === 0;
	}

	/** Writes a bundle of `ref` and everything it reaches to `file`. */
	async bundle(ref: string, file: string): Promise<void> {
		await this.run(["bundle", "create", "--quiet", file, ref]);
	}

	/** Fetches a bundle's `HEAD` into `ref` and returns its commit. The bundle is a file the control plane wrote. */
	async fetchBundle(file: string, ref: string): Promise<string> {
		await this.#fetching(() => this.run(["fetch", "--quiet", "--no-tags", file, `+HEAD:${ref}`], { allowFile: true }));
		return this.commit(ref);
	}

	/** Runs `work` holding the clone's fetch lock, taken once no running process holds it. */
	async #fetching<T>(work: () => Promise<T>): Promise<T> {
		const path = join(this.dir, FETCH_LOCK);
		const until = Date.now() + this.lockWaitMs;
		for (;;) {
			try {
				writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
				break;
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
			if (!holderRuns(path)) {
				rmSync(path, { force: true });
				continue;
			}
			if (Date.now() >= until) throw new GitError(`another fetch into ${this.dir} has held ${path} for ${this.lockWaitMs / 1000}s; if no fetch is going, remove that file`);
			await Bun.sleep(LOCK_POLL_MS);
		}
		try {
			return await work();
		} finally {
			rmSync(path, { force: true });
		}
	}

	/**
	 * Merges `theirs` into `ours` with `git merge-tree`, which checks nothing out: the merged
	 * tree, and whether the merge is clean. A conflicted merge still writes a tree, with
	 * conflict markers in it.
	 */
	async mergeTree(ours: string, theirs: string): Promise<{ readonly tree: string; readonly clean: boolean }> {
		const result = await git(this.dir, ["merge-tree", "--write-tree", "--no-messages", "--name-only", ours, theirs], { allowFile: this.#local });
		if (result.code > 1) throw new GitError(`git merge-tree failed: ${result.stderr.trim()}`);
		const tree = result.stdout.split("\n", 1)[0] ?? "";
		if (!SHA.test(tree)) throw new GitError("git merge-tree wrote no tree");
		return { tree, clean: result.code === 0 };
	}

	/** A file's content at a commit, or undefined if the commit has no such file. */
	async show(commit: string, path: string): Promise<string | undefined> {
		const result = await git(this.dir, ["cat-file", "blob", `${commit}:${path}`], { allowFile: this.#local });
		return result.code === 0 ? result.stdout : undefined;
	}
}

/**
 * Whether the process a lock file names still runs. A file without a process id is taken
 * as held while it is younger than `UNWRITTEN_LOCK_MS`, since its holder may be about to
 * write it; an older one was left by a holder that stopped between making it and writing it.
 */
function holderRuns(path: string): boolean {
	let text: string;
	let age: number;
	try {
		text = readFileSync(path, "utf8");
		age = Date.now() - statSync(path).mtimeMs;
	} catch {
		// Released meanwhile: not held.
		return false;
	}
	const pid = Number.parseInt(text, 10);
	if (!Number.isInteger(pid) || pid <= 0) return age < UNWRITTEN_LOCK_MS;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process runs, under another user.
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}
