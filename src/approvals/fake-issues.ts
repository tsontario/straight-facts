import { FACTORY_BOT } from "../control-plane/identity";
import { IssueGoneError, type CommentPage, type IssueApi, type IssueComment } from "./issues";

/**
 * GitHub's issues, in memory, for tests: the factory's App opens issues and replies; a
 * test plays the approvers, and anyone else, by adding comments in their names.
 */
export class FakeIssues implements IssueApi {
	readonly issues = new Map<number, { author: string; title: string; body: string; closed: boolean; comments: IssueComment[] }>();
	/** Issues deleted since they were opened: GitHub answers 410 for them. */
	readonly gone = new Set<number>();
	/** How many comments one listing reads, like GitHub's page cap. */
	pageLimit = Number.POSITIVE_INFINITY;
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

	async commentsSince(since: Date): Promise<CommentPage> {
		this.reads += 1;
		const changed = [...this.issues.entries()]
			.filter(([number]) => !this.gone.has(number))
			.flatMap(([, issue]) => issue.comments)
			.filter(comment => comment.updated >= since)
			.sort((a, b) => a.updated.getTime() - b.updated.getTime() || a.id - b.id);
		return { comments: changed.slice(0, this.pageLimit), complete: changed.length <= this.pageLimit };
	}

	async comment(id: number): Promise<IssueComment | undefined> {
		this.lookups += 1;
		return [...this.issues.values()].flatMap(issue => issue.comments).find(comment => comment.id === id);
	}

	async issue(issue: number): Promise<{ readonly author: string; readonly body: string } | undefined> {
		const found = this.gone.has(issue) ? undefined : this.issues.get(issue);
		return found && { author: found.author, body: found.body };
	}

	async reply(issue: number, body: string): Promise<void> {
		if (this.gone.has(issue)) throw new IssueGoneError(`no issue #${issue} to reply to`);
		this.add(issue, `@${FACTORY_BOT.name}`, body, false);
	}

	async close(issue: number): Promise<void> {
		if (this.gone.has(issue)) throw new IssueGoneError(`no issue #${issue} to close`);
		const found = this.issues.get(issue);
		if (found) found.closed = true;
	}

	/** Adds a comment as `author`, a person unless `byUser` says otherwise, written at `updated`; returns it. */
	add(issue: number, author: string, body: string, byUser = true, updated = new Date()): IssueComment {
		const found = this.issues.get(issue);
		if (!found) throw new Error(`no issue #${issue}`);
		const comment: IssueComment = { id: this.#nextComment++, issue, author, byUser, body, updated };
		found.comments.push(comment);
		return comment;
	}

	/** Changes a comment's text, as its author could on GitHub. */
	edit(id: number, body: string): void {
		for (const issue of this.issues.values()) {
			const at = issue.comments.findIndex(comment => comment.id === id);
			const found = issue.comments[at];
			if (found) issue.comments[at] = { ...found, body, updated: new Date() };
		}
	}

	/** The factory's own replies on an issue. */
	replies(issue: number): string[] {
		return (this.issues.get(issue)?.comments ?? []).filter(comment => comment.author === `@${FACTORY_BOT.name}`).map(comment => comment.body);
	}
}
