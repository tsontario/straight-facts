import type { TokenScope } from "../control-plane/as-factory";
import { appToken, forgetAppToken } from "../control-plane/github-app";
import { isRecord } from "../util/guards";

/**
 * The approvals channel's GitHub side (decision 0002 §5): issues in a private repository
 * only approvers can see, opened by the factory's App, and the comments approvers reply
 * with. GitHub, not the factory, says who wrote a comment.
 */

/** The private repository approval requests, halts and other interruptions go to. */
export const APPROVALS_REPO = "tsontario/straight-facts-approvals";

export interface IssueComment {
	readonly id: number;
	readonly issue: number;
	/** The author's handle, with its `@`. */
	readonly author: string;
	/** Whether the author is a person's account, not a bot's or an App's. */
	readonly byUser: boolean;
	readonly body: string;
	/** When it was written or last edited, as GitHub says (`updated_at`). */
	readonly updated: Date;
}

export interface CommentPage {
	/** Oldest change first. */
	readonly comments: readonly IssueComment[];
	/** False when there were more than one listing reads; the rest changed after the last one here. */
	readonly complete: boolean;
}

export interface IssueApi {
	/** Opens an issue; returns its number. */
	open(title: string, body: string): Promise<number>;
	/** The comments in the repository written or edited since `since`, as many as one listing reads. */
	commentsSince(since: Date): Promise<CommentPage>;
	/** One comment, as GitHub has it now, or undefined if there is no such comment. */
	comment(id: number): Promise<IssueComment | undefined>;
	/** An issue's author, with its `@`, and body, as GitHub has them now; undefined if there is no such issue. */
	issue(issue: number): Promise<{ readonly author: string; readonly body: string } | undefined>;
	/** Throws `IssueGoneError` if the issue was deleted or moved away. */
	reply(issue: number, body: string): Promise<void>;
	/** Throws `IssueGoneError` if the issue was deleted or moved away. */
	close(issue: number): Promise<void>;
}

export class IssueApiError extends Error {
	override readonly name: string = "IssueApiError";
}

/** GitHub has no such issue any more: it was deleted (410) or transferred (404). */
export class IssueGoneError extends IssueApiError {
	override readonly name = "IssueGoneError";
}

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

/** The App's issues in `repo`, with a token that can do nothing else, reused while it lasts. */
export function githubIssues(repo: string = APPROVALS_REPO): IssueApi {
	const scope: TokenScope = { repo, permissions: { issues: "write", metadata: "read" } };
	const request = async (method: string, url: string, body?: Record<string, string>): Promise<Response> => {
		const response = await fetch(url.startsWith("https://") ? url : `${API}/repos/${repo}${url}`, {
			method,
			headers: { Authorization: `Bearer ${await appToken(scope)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		// A revoked token is minted again at the next call, not kept until it would have expired.
		if (response.status === 401) forgetAppToken(scope);
		if (!response.ok && !gone(response)) throw new IssueApiError(`${method} ${url}: HTTP ${response.status}`);
		return response;
	};
	/** Up to `MAX_PAGES` pages of a listing, by GitHub's `Link: rel="next"`. */
	const list = async (url: string): Promise<CommentPage> => {
		const comments: IssueComment[] = [];
		let next: string | undefined = url;
		for (let page = 0; next !== undefined && page < MAX_PAGES; page += 1) {
			const response = await request("GET", next);
			const found: unknown = await response.json();
			if (!Array.isArray(found)) throw new IssueApiError(`GET ${next}: not a list`);
			comments.push(...found.map(parseComment));
			next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
		}
		return { comments, complete: next === undefined };
	};
	return {
		async open(title, body) {
			const issue: unknown = await (await request("POST", "/issues", { title, body })).json();
			if (!isRecord(issue) || typeof issue.number !== "number") throw new IssueApiError("GitHub returned no issue number");
			return issue.number;
		},
		commentsSince: since => list(`/issues/comments?sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since.toISOString())}`),
		async comment(id) {
			const response = await request("GET", `/issues/comments/${id}`);
			return gone(response) ? undefined : parseComment(await response.json());
		},
		async issue(issue) {
			const response = await request("GET", `/issues/${issue}`);
			if (gone(response)) return undefined;
			const found: unknown = await response.json();
			const user = isRecord(found) ? found.user : undefined;
			if (!isRecord(found) || !isRecord(user) || typeof user.login !== "string") throw new IssueApiError("GitHub returned an issue without its author");
			return { author: `@${user.login}`, body: typeof found.body === "string" ? found.body : "" };
		},
		async reply(issue, body) {
			if (gone(await request("POST", `/issues/${issue}/comments`, { body }))) throw new IssueGoneError(`no issue #${issue} to reply to`);
		},
		async close(issue) {
			if (gone(await request("PATCH", `/issues/${issue}`, { state: "closed" }))) throw new IssueGoneError(`no issue #${issue} to close`);
		},
	};
}

function gone(response: Response): boolean {
	return response.status === 404 || response.status === 410;
}

/** A comment as GitHub's REST API returns it. */
export function parseComment(value: unknown): IssueComment {
	const user = isRecord(value) ? value.user : undefined;
	const issueUrl = isRecord(value) ? value.issue_url : undefined;
	const issue = typeof issueUrl === "string" ? Number(/\/issues\/(\d+)$/.exec(issueUrl)?.[1]) : Number.NaN;
	const updated = isRecord(value) && typeof value.updated_at === "string" ? new Date(value.updated_at) : new Date(Number.NaN);
	if (!isRecord(value) || typeof value.id !== "number" || typeof value.body !== "string" || !isRecord(user) || typeof user.login !== "string" || !Number.isInteger(issue) || Number.isNaN(updated.getTime())) {
		throw new IssueApiError("GitHub returned a comment without its id, issue, body, author or time");
	}
	return { id: value.id, issue, author: `@${user.login}`, byUser: user.type === "User", body: value.body, updated };
}
