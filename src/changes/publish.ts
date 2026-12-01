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
	/**
	 * Opens the branch's pull request against `main`, or updates its title and body; returns
	 * its URL. Throws `PullRequestEnded` if the branch's pull request was merged or closed:
	 * a task has one pull request, and the factory opens no second (decision 0007 §5).
	 */
	pullRequest(branch: string, title: string, body: string): Promise<string>;
	/** The branch's pull request, if GitHub shows it merged or closed and the branch has none open: asked before a push, which would otherwise bring back a merged pull request's deleted branch. */
	endedPullRequest(branch: string): Promise<EndedPullRequest | undefined>;
}

export interface EndedPullRequest {
	readonly url: string;
	readonly state: "merged" | "closed";
}

export class PublishError extends Error {
	override readonly name = "PublishError";
}

/** The branch's pull request was merged or closed: the factory opens no second one for its task. */
export class PullRequestEnded extends PublishError {
	constructor(
		readonly url: string,
		readonly state: "merged" | "closed",
	) {
		super(`${url} was ${state}`);
	}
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

/** The factory App's publisher; `run` runs a `git` or `gh` command as the App, `asFactory` with the publishing scope by default. */
export function factoryPublisher(run: (command: readonly string[]) => Promise<string> = publish): Publisher {
	return {
		async push(clone, commit, branch) {
			// The checks ran against the clone's remote: that is where the work goes, and it must be ours.
			if (clone.remote !== FACTORY_REMOTE) throw new PublishError(`the factory publishes only to ${FACTORY_REMOTE}, not ${clone.remote}`);
			await run(["git", ...safeConfig(false), "-C", clone.dir, "push", "--quiet", clone.remote, `${commit}:refs/heads/${branch}`]);
		},
		async pullRequest(branch, title, body) {
			const dir = await mkdtemp(join(tmpdir(), "sf-pr-"));
			try {
				const bodyFile = join(dir, "body.md");
				await Bun.write(bodyFile, body);
				const { open, ended } = await branchPullRequests(run, branch);
				if (open !== undefined) {
					await run(["gh", "api", "-X", "PATCH", `repos/${SOURCE_REPO}/pulls/${open.number}`, "-f", `title=${title}`, "-F", `body=@${bodyFile}`]);
					return open.url;
				}
				if (ended !== undefined) throw new PullRequestEnded(ended.url, ended.state);
				return (await run(["gh", "pr", "create", "--repo", SOURCE_REPO, "--head", branch, "--base", "main", "--title", title, "--body-file", bodyFile])).trim();
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
		async endedPullRequest(branch) {
			const { open, ended } = await branchPullRequests(run, branch);
			return open === undefined ? ended : undefined;
		},
	};
}

/**
 * The branch's pull requests in the factory's repository: the newest open one, and the
 * newest merged or closed one. `gh pr list --head` also lists pull requests from forks
 * whose branch has the same name, which anyone can open: those are left out.
 */
async function branchPullRequests(
	run: (command: readonly string[]) => Promise<string>,
	branch: string,
): Promise<{ readonly open: { readonly number: number; readonly url: string } | undefined; readonly ended: EndedPullRequest | undefined }> {
	const listed: unknown = JSON.parse(await run(["gh", "pr", "list", "--repo", SOURCE_REPO, "--head", branch, "--state", "all", "--json", "number,url,state,isCrossRepository"]));
	const ours = (Array.isArray(listed) ? listed : []).flatMap(pull =>
		isRecord(pull) && pull.isCrossRepository === false && typeof pull.number === "number" && typeof pull.url === "string" ? [{ number: pull.number, url: pull.url, state: pull.state }] : [],
	);
	const open = ours.find(pull => pull.state === "OPEN");
	const ended = ours.find(pull => pull.state !== "OPEN");
	return {
		open: open === undefined ? undefined : { number: open.number, url: open.url },
		ended: ended === undefined ? undefined : { url: ended.url, state: ended.state === "MERGED" ? "merged" : "closed" },
	};
}

async function publish(command: readonly string[]): Promise<string> {
	try {
		return await asFactory(command, PUBLISH_SCOPE);
	} catch (error) {
		throw error instanceof AsFactoryError ? new PublishError(error.message) : error;
	}
}
