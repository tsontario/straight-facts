import type { EventLog } from "../event-log/event-log";
import { isRecord } from "../util/guards";

/**
 * What the orchestrator reads of a task's pull request from the event log for branch sync
 * (decision 0007 §3, §5): whether GitHub's merge or close of it has been recorded, and
 * whether a not-done task's closing comment is still to be posted on it, with the
 * comment's fixed text.
 */

/** Whether the control plane has recorded the task's pull request as merged or closed: its catch-ups and reads stop. */
export function pullRequestEnded(log: EventLog, taskId: string): boolean {
	for (const event of log.readTask(taskId)) if ((event.type === "change.merged" || event.type === "change.closed") && event.actor === "control-plane") return true;
	return false;
}

/**
 * The closing comment a not-done task's pull request still needs: the task's `task.closed`
 * names the pull request, its reason isn't `closed` (the pull request is closed already),
 * no `change.commented` records the comment posted, and no `change.merged` or
 * `change.closed` records the pull request ended, which a comment would come too late for.
 */
export function pendingClosingComment(log: EventLog, taskId: string): { readonly pullRequest: string; readonly reason: string } | undefined {
	let pending: { pullRequest: string; reason: string } | undefined;
	for (const event of log.readTask(taskId)) {
		if (event.actor !== "control-plane" || !isRecord(event.payload)) continue;
		const { outcome, reason, pull_request: pullRequest } = event.payload;
		if (event.type === "task.closed" && pending === undefined && outcome === "not_done" && typeof reason === "string" && reason !== "closed" && typeof pullRequest === "string") pending = { pullRequest, reason };
		if (event.type === "change.commented" || event.type === "change.merged" || event.type === "change.closed") return undefined;
	}
	return pending;
}

/** Why the task closed, by `task.closed` reason, in its closing comment's fixed text. */
const CLOSING_REASONS: Readonly<Record<string, string>> = {
	no_lane: "its lane has no open charter",
	undeclared_kind: "its kind is no longer declared in the taxonomy",
	lane_window: "its lane's wall-clock window closed",
	factory_window: "the factory's wall-clock window closed",
	deadline: "its sessions used all of its deadline minutes",
	budget: "its budget is spent",
	no_submission: "its session ended without submitting, after one follow-up",
	halted: "a halt stopped its session, and the factory doesn't resume work a halt stopped",
	interrupted: "the orchestrator was stopped while its session ran",
	failed: "its session failed or was lost three times",
	criteria: "the verifier found an acceptance criterion it can't check: corrected criteria need a new task",
	gates: "a CI gate failed again after its rework session",
	verdict: "the verifier found the work doesn't pass again after its rework session",
	verifier_no_verdict: "its verifier ended without a verdict",
	verifier_deadline: "its verifier used all of its minutes without a verdict",
	verifier_budget: "its verifier spent its budget without a verdict",
	verifier_failed: "its verification failed or was lost three times",
};

/** The closing comment's fixed text for a task closed not done with `reason` (decision 0007 §3). */
export function closingComment(taskId: string, reason: string): string {
	const why = CLOSING_REASONS[reason] ?? "the control plane closed it";
	return [
		`The factory closed task \`${taskId}\`, not done (\`${reason}\`): ${why}.`,
		"This pull request stays open: whether to close it is an approver's decision. The factory no longer brings it up to date with main, and still records its merge or close.",
	].join("\n\n");
}
