import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsFactoryError, asFactory, type TokenScope } from "../control-plane/as-factory";
import { SOURCE_REPO } from "../images/images";
import { fenceAfter, LINE_BREAK } from "../read-model/history";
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

/** The one remote the factory App publishes to. */
export const FACTORY_REMOTE = `https://github.com/${SOURCE_REPO}.git`;

/**
 * What publishing needs, and nothing more. Without `workflows`, GitHub itself refuses a
 * push that changes a workflow, behind `submitWork`'s own refusal.
 */
const PUBLISH_SCOPE: TokenScope = { repo: SOURCE_REPO, permissions: { contents: "write", pull_requests: "write", metadata: "read" } };

/**
 * A task's pull request body as the factory publishes it: the agent's body, less any line
 * of its own that starts `Serves:` or `Builds:`, then a `Serves: <lane> #<n>` line for each
 * criterion the task's record names (decision 0005 §6). Squash merges use the body as the
 * commit message, so the lines reach `main`, where the read model finds them. Only the
 * approver's record says what a task serves: an agent can't link its work to a criterion.
 * A lone carriage return ends a line too, as the read model and GitHub may read it. A body
 * that ends inside a code fence has it closed first, as the read model reads fences
 * (`fenceAfter`), so the lines after it aren't quoted.
 */
export function withServes(body: string, lane: string, serves: readonly number[]): string {
	const kept = body.split(LINE_BREAK).filter(line => !LINK_LINE.test(line));
	const open = kept.reduce<string | undefined>((fence, line) => fenceAfter(fence, line).open, undefined);
	const own = kept.join("\n").trimEnd();
	const links = serves.map(criterion => `Serves: ${lane} #${criterion}`);
	if (links.length === 0) return own;
	const closed = open === undefined ? own : `${own}\n${open}`;
	return `${closed === "" ? "" : `${closed}\n\n`}${links.join("\n")}\n`;
}

/** A line that links a pull request to a lane criterion or a decision step, as the read model reads one. */
const LINK_LINE = /^\s*(?:Serves|Builds):/i;

/** The factory App's publisher. */
export function factoryPublisher(): Publisher {
	return {
		async push(clone, commit, branch) {
			// The checks ran against the clone's remote: that is where the work goes, and it must be ours.
			if (clone.remote !== FACTORY_REMOTE) throw new PublishError(`the factory publishes only to ${FACTORY_REMOTE}, not ${clone.remote}`);
			await publish(["git", ...safeConfig(false), "-C", clone.dir, "push", "--quiet", clone.remote, `${commit}:refs/heads/${branch}`]);
		},
		async pullRequest(branch, title, body) {
			const dir = await mkdtemp(join(tmpdir(), "sf-pr-"));
			try {
				const bodyFile = join(dir, "body.md");
				await Bun.write(bodyFile, body);
				const open: unknown = JSON.parse(await publish(["gh", "pr", "list", "--repo", SOURCE_REPO, "--head", branch, "--state", "open", "--json", "number,url"]));
				const existing = Array.isArray(open) ? open.find(isRecord) : undefined;
				if (existing && typeof existing.number === "number" && typeof existing.url === "string") {
					await publish(["gh", "api", "-X", "PATCH", `repos/${SOURCE_REPO}/pulls/${existing.number}`, "-f", `title=${title}`, "-F", `body=@${bodyFile}`]);
					return existing.url;
				}
				return (await publish(["gh", "pr", "create", "--repo", SOURCE_REPO, "--head", branch, "--base", "main", "--title", title, "--body-file", bodyFile])).trim();
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}

async function publish(command: readonly string[]): Promise<string> {
	try {
		return await asFactory(command, PUBLISH_SCOPE);
	} catch (error) {
		throw error instanceof AsFactoryError ? new PublishError(error.message) : error;
	}
}
