import { rename, writeFile } from "node:fs/promises";
import { loadApprovers } from "../control-plane/roster";
import type { EventLog } from "../event-log/event-log";
import { isRecord } from "../util/guards";
import { syncChannel } from "./channel";
import type { IssueApi } from "./issues";

/**
 * One pass over the approvals channel, as `approvals sync` makes it and `approvals watch`
 * and the orchestrator repeat it (decision 0002 §5, decision 0007 §1). Where the last pass
 * read comments up to is kept in a file, so the next pass, in this process or after a
 * restart, reads only what came after.
 */

export interface PassOptions {
	readonly log: EventLog;
	readonly issues: IssueApi;
	/** The halt file's directory, rewritten when a pass lifts a halt. */
	readonly haltDir: string;
	/** The cursor's file, a cache: without it, a pass reads the comments of the last 400 days. */
	readonly cursorPath: string;
	/** Hears what went wrong with one issue, or, as issue 0, with work that isn't one issue's. */
	readonly onError: (issue: number, error: unknown) => void;
	/** The approver roster, read each pass so a change takes effect without a restart; `APPROVERS.md` by default. */
	readonly approvers?: () => Promise<ReadonlySet<string>>;
}

/** Reads the cursor from its file, and returns what makes one pass. */
export async function approvalsPass(options: PassOptions): Promise<() => Promise<void>> {
	const saved: unknown = await Bun.file(options.cursorPath)
		.json()
		.catch(() => undefined);
	const savedSince = isRecord(saved) && typeof saved.since === "string" ? new Date(saved.since) : undefined;
	const cursor: { since?: Date } = savedSince && !Number.isNaN(savedSince.getTime()) ? { since: savedSince } : {};
	return async () => {
		const approvers = await (options.approvers ?? loadApprovers)();
		await syncChannel({ log: options.log, approvers, issues: options.issues, halt: { log: options.log, approvers, haltDir: options.haltDir }, cursor, onError: options.onError });
		if (cursor.since) {
			// Written whole, then renamed over the old one, so a crash never leaves half a file.
			await writeFile(`${options.cursorPath}.new`, JSON.stringify({ since: cursor.since.toISOString() }));
			await rename(`${options.cursorPath}.new`, options.cursorPath);
		}
	};
}
