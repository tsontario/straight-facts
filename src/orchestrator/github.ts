import type { TokenScope } from "../control-plane/as-factory";
import { appToken, forgetAppToken } from "../control-plane/github-app";
import { isRecord } from "../util/guards";

/**
 * What the orchestrator reads from and writes to a task's repository on GitHub for its
 * gates, verification and branch sync (decision 0007 §4, §5), as the factory's GitHub App
 * (L-0031), each with a token for that repository and only the permissions it needs:
 *
 * - the conclusions of the check runs GitHub Actions reported on a commit, with "Checks"
 *   read, a scope of its own: the control plane's publishing scope doesn't include it;
 * - a pull request's title and body, which the verifier gets as the doer's claims; its
 *   state, open, merged or closed; and the comments the verdicts and a not-done task's
 *   closing are posted as, with "Pull requests" write, which the publishing scope has too.
 */

/** One check run on a commit, as GitHub reports it. */
export interface CheckRun {
	readonly id: number;
	readonly name: string;
	/** `queued`, `in_progress` or `completed`, among others GitHub may add. */
	readonly status: string;
	/** Set once completed: `success`, `failure`, `cancelled`, `timed_out` and the like. */
	readonly conclusion: string | null;
}

/** A pull request's state on GitHub: open, merged with its merge commit, or closed without merging. */
export type PullRequestState = { readonly state: "open" } | { readonly state: "merged"; readonly mergeCommit: string | null } | { readonly state: "closed" };

export interface PullRequests {
	/** The check runs GitHub Actions reported on `head`, the newest of each name. */
	checkRuns(head: string): Promise<readonly CheckRun[]>;
	/** The pull request's title and body as GitHub has them now. */
	text(pullRequest: string): Promise<{ readonly title: string; readonly body: string }>;
	/** Whether the pull request is open, merged or closed, as GitHub has it now. */
	state(pullRequest: string): Promise<PullRequestState>;
	/** Posts `body` as a comment on the pull request; returns the comment's id and link. */
	comment(pullRequest: string, body: string): Promise<{ readonly id: number; readonly url: string }>;
	/** A comment's body as GitHub has it now, by id; undefined if there is no such comment. */
	commentBody(id: number): Promise<string | undefined>;
}

export class GitHubError extends Error {
	override readonly name = "GitHubError";
}

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;
/** Only GitHub Actions' check runs count: the workflows on the protected `.github/` run there. */
const ACTIONS_APP = "github-actions";

/** The number of a pull request in `repo` from its link; throws if the link is to anything else. */
export function pullRequestNumber(repo: string, url: string): number {
	const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
	if (match === null || match[1]?.toLowerCase() !== repo.toLowerCase()) throw new GitHubError(`not a pull request of ${repo}: ${url}`);
	return Number(match[2]);
}

/** The newest check run of each name GitHub Actions reported, from a check-runs listing. */
export function latestActionsRuns(listing: unknown): CheckRun[] {
	const runs = isRecord(listing) && Array.isArray(listing.check_runs) ? listing.check_runs : undefined;
	if (runs === undefined) throw new GitHubError("GitHub returned no check runs");
	const latest = new Map<string, CheckRun>();
	for (const run of runs) {
		const app = isRecord(run) && isRecord(run.app) ? run.app.slug : undefined;
		if (!isRecord(run) || app !== ACTIONS_APP || typeof run.id !== "number" || typeof run.name !== "string" || typeof run.status !== "string") continue;
		const conclusion = typeof run.conclusion === "string" ? run.conclusion : null;
		const seen = latest.get(run.name);
		if (seen === undefined || run.id > seen.id) latest.set(run.name, { id: run.id, name: run.name, status: run.status, conclusion });
	}
	return [...latest.values()];
}

/** A pull request's state, from GitHub's pull request object: `merged` once merged, whatever else it says; then its `state`. */
export function pullRequestState(found: unknown): PullRequestState {
	if (!isRecord(found) || (found.state !== "open" && found.state !== "closed")) throw new GitHubError("GitHub returned a pull request without its state");
	if (found.merged === true) return { state: "merged", mergeCommit: typeof found.merge_commit_sha === "string" ? found.merge_commit_sha : null };
	return found.state === "open" ? { state: "open" } : { state: "closed" };
}

/** The factory App's view of `repo`'s pull requests and check runs. */
export function githubPullRequests(repo: string): PullRequests {
	const checks: TokenScope = { repo, permissions: { checks: "read", metadata: "read" } };
	const pulls: TokenScope = { repo, permissions: { pull_requests: "write", metadata: "read" } };
	const request = async (scope: TokenScope, method: string, path: string, body?: Record<string, string>): Promise<Response> => {
		const response = await fetch(`${API}/repos/${repo}${path}`, {
			method,
			headers: { Authorization: `Bearer ${await appToken(scope)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		// A revoked token is minted again at the next call.
		if (response.status === 401) forgetAppToken(scope);
		if (!response.ok && response.status !== 404) throw new GitHubError(`${method} ${path}: HTTP ${response.status}`);
		return response;
	};
	const json = async (response: Response, what: string): Promise<Record<string, unknown>> => {
		if (response.status === 404) throw new GitHubError(`GitHub has no ${what}`);
		const found: unknown = await response.json();
		if (!isRecord(found)) throw new GitHubError(`GitHub returned no ${what}`);
		return found;
	};
	return {
		async checkRuns(head) {
			if (!/^[0-9a-f]{40}$/.test(head)) throw new GitHubError(`not a commit: ${head}`);
			return latestActionsRuns(await json(await request(checks, "GET", `/commits/${head}/check-runs?per_page=100`), `check runs on ${head}`));
		},
		async text(pullRequest) {
			const found = await json(await request(pulls, "GET", `/pulls/${pullRequestNumber(repo, pullRequest)}`), `pull request ${pullRequest}`);
			if (typeof found.title !== "string") throw new GitHubError(`GitHub returned pull request ${pullRequest} without its title`);
			return { title: found.title, body: typeof found.body === "string" ? found.body : "" };
		},
		async state(pullRequest) {
			return pullRequestState(await json(await request(pulls, "GET", `/pulls/${pullRequestNumber(repo, pullRequest)}`), `pull request ${pullRequest}`));
		},
		async comment(pullRequest, body) {
			const found = await json(await request(pulls, "POST", `/issues/${pullRequestNumber(repo, pullRequest)}/comments`, { body }), `pull request ${pullRequest}`);
			if (typeof found.id !== "number" || typeof found.html_url !== "string") throw new GitHubError("GitHub returned a comment without its id or link");
			return { id: found.id, url: found.html_url };
		},
		async commentBody(id) {
			const response = await request(pulls, "GET", `/issues/comments/${id}`);
			if (response.status === 404) return undefined;
			const found = await json(response, `comment ${id}`);
			return typeof found.body === "string" ? found.body : "";
		},
	};
}
