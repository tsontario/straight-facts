import { FACTORY_BOT } from "../control-plane/identity";
import type { IssueApi, IssueComment } from "./issues";

/**
 * GitHub's issues, in memory, for tests: the factory's App opens issues and replies; a
 * test plays the approvers, and anyone else, by adding comments in their names.
 */
export class FakeIssues implements IssueApi {
	readonly issues = new Map<number, { author: string; title: string; body: string; closed: boolean; comments: IssueComment[] }>();
	/** When each comment was last written, as GitHub's `updated_at`. */
	readonly #written = new Map<number, number>();
	#nextIssue = 1;
	#nextComment = 1_000;
	/** Calls that list comments, and that look one up, so a test can count them. */
	reads = 0;
	lookups = 0;

	async open(title: string, body: string): Promise<number> {
		const number = this.#nextIssue++;
		this.issues.set(number, { author: `@${FACTORY_BOT.name}`, title, body, closed: false, comments: [] });
		return number;
	}

	async commentsSince(since: Date): Promise<readonly IssueComment[]> {
		this.reads += 1;
		return [...this.issues.values()].flatMap(issue => issue.comments).filter(comment => (this.#written.get(comment.id) ?? 0) >= since.getTime());
	}

	async comment(id: number): Promise<IssueComment | undefined> {
		this.lookups += 1;
		return [...this.issues.values()].flatMap(issue => issue.comments).find(comment => comment.id === id);
	}

	async issue(issue: number): Promise<{ readonly author: string; readonly body: string } | undefined> {
		const found = this.issues.get(issue);
		return found && { author: found.author, body: found.body };
	}

	async reply(issue: number, body: string): Promise<void> {
		this.add(issue, `@${FACTORY_BOT.name}`, body, false);
	}

	async close(issue: number): Promise<void> {
		const found = this.issues.get(issue);
		if (found) found.closed = true;
	}

	/** Adds a comment as `author`, a person unless `byUser` says otherwise; returns it. */
	add(issue: number, author: string, body: string, byUser = true): IssueComment {
		const found = this.issues.get(issue);
		if (!found) throw new Error(`no issue #${issue}`);
		const comment: IssueComment = { id: this.#nextComment++, issue, author, byUser, body };
		found.comments.push(comment);
		this.#written.set(comment.id, Date.now());
		return comment;
	}

	/** Changes a comment's text, as its author could on GitHub. */
	edit(id: number, body: string): void {
		for (const issue of this.issues.values()) {
			const at = issue.comments.findIndex(comment => comment.id === id);
			const found = issue.comments[at];
			if (found) issue.comments[at] = { ...found, body };
		}
		this.#written.set(id, Date.now());
	}

	/** The factory's own replies on an issue. */
	replies(issue: number): string[] {
		return (this.issues.get(issue)?.comments ?? []).filter(comment => comment.author === `@${FACTORY_BOT.name}`).map(comment => comment.body);
	}
}
