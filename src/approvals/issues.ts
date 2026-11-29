import type { TokenScope } from "../control-plane/as-factory";
import { appToken } from "../control-plane/github-app";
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
}

export interface IssueApi {
	/** Opens an issue; returns its number. */
	open(title: string, body: string): Promise<number>;
	/** Every comment in the repository written or edited since `since`, oldest first. */
	commentsSince(since: Date): Promise<readonly IssueComment[]>;
	/** One comment, as GitHub has it now, or undefined if there is no such comment. */
	comment(id: number): Promise<IssueComment | undefined>;
	/** An issue's author, with its `@`, and body, as GitHub has them now; undefined if there is no such issue. */
	issue(issue: number): Promise<{ readonly author: string; readonly body: string } | undefined>;
	reply(issue: number, body: string): Promise<void>;
	close(issue: number): Promise<void>;
}

export class IssueApiError extends Error {
	override readonly name = "IssueApiError";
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
		if (!response.ok && response.status !== 404) throw new IssueApiError(`${method} ${url}: HTTP ${response.status}`);
		return response;
	};
	/** Every page of a listing, by GitHub's `Link: rel="next"`. */
	const list = async (url: string): Promise<IssueComment[]> => {
		const all: IssueComment[] = [];
		let next: string | undefined = url;
		for (let page = 0; next !== undefined && page < MAX_PAGES; page += 1) {
			const response = await request("GET", next);
			const found: unknown = await response.json();
			if (!Array.isArray(found)) throw new IssueApiError(`GET ${next}: not a list`);
			all.push(...found.map(parseComment));
			next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
		}
		if (next !== undefined) throw new IssueApiError(`GET ${url}: more than ${MAX_PAGES} pages`);
		return all;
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
			return response.status === 404 ? undefined : parseComment(await response.json());
		},
		async issue(issue) {
			const response = await request("GET", `/issues/${issue}`);
			if (response.status === 404) return undefined;
			const found: unknown = await response.json();
			const user = isRecord(found) ? found.user : undefined;
			if (!isRecord(found) || !isRecord(user) || typeof user.login !== "string") throw new IssueApiError("GitHub returned an issue without its author");
			return { author: `@${user.login}`, body: typeof found.body === "string" ? found.body : "" };
		},
		async reply(issue, body) {
			const response = await request("POST", `/issues/${issue}/comments`, { body });
			if (response.status === 404) throw new IssueApiError(`no issue #${issue} to reply to`);
		},
		async close(issue) {
			const response = await request("PATCH", `/issues/${issue}`, { state: "closed" });
			if (response.status === 404) throw new IssueApiError(`no issue #${issue} to close`);
		},
	};
}

/** A comment as GitHub's REST API returns it. */
export function parseComment(value: unknown): IssueComment {
	const user = isRecord(value) ? value.user : undefined;
	const issueUrl = isRecord(value) ? value.issue_url : undefined;
	const issue = typeof issueUrl === "string" ? Number(/\/issues\/(\d+)$/.exec(issueUrl)?.[1]) : Number.NaN;
	if (!isRecord(value) || typeof value.id !== "number" || typeof value.body !== "string" || !isRecord(user) || typeof user.login !== "string" || !Number.isInteger(issue)) {
		throw new IssueApiError("GitHub returned a comment without its id, issue, body or author");
	}
	return { id: value.id, issue, author: `@${user.login}`, byUser: user.type === "User", body: value.body };
}
