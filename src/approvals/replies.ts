/**
 * An approver's reply on an approvals issue (decision 0002 §5). Only the first non-empty
 * line counts, and only these commands; anything else is conversation:
 *
 *   /approve until YYYY-MM-DD   approves exactly the action the issue requests
 *   /refuse                     refuses it; the refusal binds (L-0006 §4)
 *   /withdraw                   withdraws the refusal on this issue
 *   /lift                       on a halt issue, lifts the halt (L-0005 §6)
 *
 * An approval covers the action the issue names, not a class of actions: bounded classes
 * may come later. It runs to the end of its date, in UTC, and must name a date within a
 * year, since an open-ended approval is void (L-0006 §2).
 */

export type Reply = { readonly command: "approve"; readonly until: string } | { readonly command: "refuse" | "withdraw" | "lift" };

const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

export function parseReply(body: string, now: Date): Reply | undefined {
	const line = body.split(/\r?\n/).find(text => text.trim() !== "")?.trim();
	if (line === "/refuse" || line === "/withdraw" || line === "/lift") return { command: line.slice(1) as "refuse" | "withdraw" | "lift" };
	const approve = /^\/approve until (\d{4}-\d{2}-\d{2})$/.exec(line ?? "");
	if (!approve?.[1]) return undefined;
	const until = approve[1];
	const end = Date.parse(`${until}T23:59:59.999Z`);
	// Date.parse accepts 2026-02-30; the round trip catches it.
	if (Number.isNaN(end) || new Date(end).toISOString().slice(0, 10) !== until) return undefined;
	if (end < now.getTime() || end - now.getTime() > MAX_DAYS * DAY_MS) return undefined;
	return { command: "approve", until };
}

/** Whether an approval running until `until` (a date, UTC) still holds at `now`. */
export function unexpired(until: string, now: Date): boolean {
	return now.getTime() <= Date.parse(`${until}T23:59:59.999Z`);
}
