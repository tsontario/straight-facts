import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCE_REPO } from "../images/images";
import { isRecord } from "../util/guards";
import type { ControlClone } from "./clone";
import { safeConfig } from "./git";

/**
 * Where a checked submission goes (decision 0002 §5): pushed to the task's own branch on
 * the repository's fixed remote, and proposed as a pull request, both as the factory's
 * GitHub App with a token minted for that repository only (`scripts/as-factory.sh`).
 */

export interface Publisher {
	/** Pushes `commit` to `branch` on the clone's remote, never forcing: the remote refuses anything but a fast-forward. */
	push(clone: ControlClone, commit: string, branch: string): Promise<void>;
	/** Opens the branch's pull request against `main`, or updates its title and body; returns its URL. */
	pullRequest(branch: string, title: string, body: string): Promise<string>;
}

export class PublishError extends Error {
	override readonly name = "PublishError";
}

const ROOT = join(import.meta.dir, "../..");
/** The one remote the factory App publishes to. */
export const FACTORY_REMOTE = `https://github.com/${SOURCE_REPO}.git`;

/** The factory App's publisher. `scripts/as-factory.sh` mints tokens for this repository alone. */
export function factoryPublisher(): Publisher {
	return {
		async push(clone, commit, branch) {
			// The checks ran against the clone's remote: that is where the work goes, and it must be ours.
			if (clone.remote !== FACTORY_REMOTE) throw new PublishError(`the factory publishes only to ${FACTORY_REMOTE}, not ${clone.remote}`);
			await asFactory(["git", ...safeConfig(false), "-C", clone.dir, "push", "--quiet", clone.remote, `${commit}:refs/heads/${branch}`]);
		},
		async pullRequest(branch, title, body) {
			const dir = await mkdtemp(join(tmpdir(), "sf-pr-"));
			try {
				const bodyFile = join(dir, "body.md");
				await Bun.write(bodyFile, body);
				const open: unknown = JSON.parse(await asFactory(["gh", "pr", "list", "--repo", SOURCE_REPO, "--head", branch, "--state", "open", "--json", "number,url"]));
				const existing = Array.isArray(open) ? open.find(isRecord) : undefined;
				if (existing && typeof existing.number === "number" && typeof existing.url === "string") {
					await asFactory(["gh", "api", "-X", "PATCH", `repos/${SOURCE_REPO}/pulls/${existing.number}`, "-f", `title=${title}`, "-F", `body=@${bodyFile}`]);
					return existing.url;
				}
				return (await asFactory(["gh", "pr", "create", "--repo", SOURCE_REPO, "--head", branch, "--base", "main", "--title", title, "--body-file", bodyFile])).trim();
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}

async function asFactory(command: string[]): Promise<string> {
	const proc = Bun.spawn([join(ROOT, "scripts/as-factory.sh"), ...command], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new PublishError(`${command.slice(0, 2).join(" ")} failed (exit ${code}): ${stderr.trim().slice(0, 500)}`);
	return stdout;
}
