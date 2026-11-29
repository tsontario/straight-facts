import { asFactory, type TokenScope } from "../control-plane/as-factory";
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
	/** An issue's comments, oldest first. */
	comments(issue: number): Promise<readonly IssueComment[]>;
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

/** The App's issues in `repo`, with a token that can do nothing else. */
export function githubIssues(repo: string = APPROVALS_REPO): IssueApi {
	const scope: TokenScope = { repo, permissions: { issues: "write", metadata: "read" } };
	const api = async (args: readonly string[]): Promise<unknown> => JSON.parse(await asFactory(["gh", "api", ...args], scope)) as unknown;
	return {
		async open(title, body) {
			const issue = await api(["-X", "POST", `repos/${repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`]);
			if (!isRecord(issue) || typeof issue.number !== "number") throw new IssueApiError("GitHub returned no issue number");
			return issue.number;
		},
		async comments(issue) {
			// --slurp gathers every page into one array of pages.
			const pages = await api(["--paginate", "--slurp", `repos/${repo}/issues/${issue}/comments`]);
			if (!Array.isArray(pages)) throw new IssueApiError("GitHub returned no comments");
			return pages.flatMap(page => (Array.isArray(page) ? page : [])).map(parseComment);
		},
		async comment(id) {
			try {
				return parseComment(await api([`repos/${repo}/issues/comments/${id}`]));
			} catch (error) {
				if (error instanceof Error && /HTTP 404/.test(error.message)) return undefined;
				throw error;
			}
		},
		async issue(issue) {
			let found: unknown;
			try {
				found = await api([`repos/${repo}/issues/${issue}`]);
			} catch (error) {
				if (error instanceof Error && /HTTP 404/.test(error.message)) return undefined;
				throw error;
			}
			const user = isRecord(found) ? found.user : undefined;
			if (!isRecord(found) || !isRecord(user) || typeof user.login !== "string") throw new IssueApiError("GitHub returned an issue without its author");
			return { author: `@${user.login}`, body: typeof found.body === "string" ? found.body : "" };
		},
		async reply(issue, body) {
			await api(["-X", "POST", `repos/${repo}/issues/${issue}/comments`, "-f", `body=${body}`]);
		},
		async close(issue) {
			await api(["-X", "PATCH", `repos/${repo}/issues/${issue}`, "-f", "state=closed"]);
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
