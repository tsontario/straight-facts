import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCapped } from "./stream";

/**
 * git as the control plane runs it (decision 0002 §5): only in its own bare clones, never
 * in a workspace, and with nothing a repository or the host could add. No hooks, no
 * fsmonitor, no attributes file, no system or user configuration, objects checked on
 * every transfer, and only HTTPS, plus a local file for a bundle the caller names.
 */

export class GitError extends Error {
	override readonly name: string = "GitError";
}

/** git wrote more than the caller would read. */
export class GitOutputLimit extends GitError {
	override readonly name = "GitOutputLimit";
}

export interface GitOptions {
	/** Allows git's local file transport: needed to fetch from a bundle the control plane wrote. */
	readonly allowFile?: boolean;
	/** Extra environment: a commit's identity, or an index file. */
	readonly env?: Readonly<Record<string, string>>;
	readonly stdin?: Uint8Array | string;
	/** Extra configuration, e.g. a credential helper for a push. */
	readonly config?: readonly string[];
	/** The most output to read: past it, git is stopped and `GitOutputLimit` thrown. */
	readonly maxBytes?: number;
}

export interface GitResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** An empty home directory, so git finds no user configuration through HOME either. */
const HOME = mkdtempSync(join(tmpdir(), "sf-git-home-"));
/** git's error output is kept only this long. */
const MAX_STDERR_BYTES = 64 * 1024;

/** The configuration every control-plane git command runs with. */
export function safeConfig(allowFile: boolean): string[] {
	const settings = [
		"core.hooksPath=/dev/null",
		"core.fsmonitor=false",
		"core.attributesFile=/dev/null",
		"core.symlinks=false",
		"protocol.allow=never",
		"protocol.https.allow=always",
		`protocol.file.allow=${allowFile ? "always" : "never"}`,
		"transfer.fsckObjects=true",
		"fetch.fsckObjects=true",
		"receive.fsckObjects=true",
	];
	return settings.flatMap(setting => ["-c", setting]);
}

/** Runs git in `dir`, a control-plane clone. */
export async function git(dir: string, args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
	const config = [...safeConfig(options.allowFile ?? false), ...(options.config ?? []).flatMap(setting => ["-c", setting])];
	const input = typeof options.stdin === "string" ? new TextEncoder().encode(options.stdin) : options.stdin;
	const proc = Bun.spawn(["git", ...config, "-C", dir, ...args], {
		stdin: input ?? "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			LC_ALL: "C",
			...options.env,
		},
	});
	const limit = options.maxBytes ?? Number.POSITIVE_INFINITY;
	const [stdout, stderr, code] = await Promise.all([
		readCapped(proc.stdout, limit, () => proc.kill()),
		readCapped(proc.stderr, MAX_STDERR_BYTES, () => proc.kill()),
		proc.exited,
	]);
	if (stdout === undefined) throw new GitOutputLimit(`git ${args[0] ?? ""} wrote more than ${limit} bytes`);
	return { code, stdout, stderr: stderr ?? "(git's error output was too long)" };
}

/** Runs git and returns its output, or throws with its error. */
export async function gitOk(dir: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
	const result = await git(dir, args, options);
	if (result.code !== 0) throw new GitError(`git ${args[0] ?? ""} failed (exit ${result.code}): ${result.stderr.trim()}`);
	return result.stdout;
}
