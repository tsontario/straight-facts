import type { EventSource } from "../event-log/event-log";
import { isRecord } from "../util/guards";

/**
 * A task's state, computed from its events (decision 0007 §3), by one function the
 * orchestrator, `record --follow` and the console's read model share. Each state is
 * entered by the events of §3's table, read in the log's order:
 *
 * | State     | Entered by |
 * |-----------|------------|
 * | queued    | `task.recorded` by an approver on the roster; `task.session_ended` with no submission in that session, until the orchestrator starts the next session or records `task.closed`; and `change.conflicted` for the branch's current head, which queues a `conflict` session (§5): at once while submitted or done, and at the session's end if a session runs |
 * | held      | `task.held`, with its `code` |
 * | working   | `task.session_started` with `role: "doer"`, or, for an older hand run, which recorded no session, the task's `sandbox.started` while it is queued |
 * | submitted | `change.submitted` by the control plane, then `task.session_ended`; and, once done, a control-plane push that moves the branch's head (`change.pushed`, `change.submitted`, `change.synced`), whose new head awaits its gates, or a `verification.verdict` on the verified head that didn't pass |
 * | gating    | a `gate.result` while submitted, or while held: a gate wait a halt held is read again once the halt is lifted (§6), and nothing records the lift; and, once done, a `gate.result` on the verified head that didn't pass |
 * | verifying | `verification.started` |
 * | done      | `task.verified` whose `head` is the branch's current head: the newest commit of the task's control-plane `change.pushed`, `change.submitted` or `change.synced`; while no later `gate.result` or `verification.verdict` on that head failed. A clean catch-up of a done head moves the head, so the task awaits its gates again; the orchestrator records `task.verified` for the new head once they pass (§5) |
 * | closed    | `task.closed`, with `outcome` `merged`, or `not_done` and a `reason`; and `change.merged` or `change.closed`, the pull request's merge or close, which the orchestrator follows with `task.closed`, `merged`, or `not_done` with reason `closed` (§5) |
 *
 * The hand-run command, `src/launcher/run.ts` until the orchestrator replaced it, recorded
 * no session events: it recorded `task.run_ended` when its one session ended, and nothing
 * ran the task again. The log keeps those records, so a `task.run_ended` with reason
 * `submitted` leaves the task submitted, its pull request awaiting its gates and
 * verification; any other reason closes it `not_done`, with that reason
 * (`no_submission`, `deadline`, `halted`, `failed` or `interrupted`).
 *
 * Only the control plane's events count, besides the first `task.recorded` by an approver
 * on the roster (decision 0007 §2): anyone could append an event naming the task. `closed`
 * is final: a pull request's merge after the task closed `not_done` doesn't change it.
 * Events before that `task.recorded`, such as refusals, count for nothing.
 */

export type HoldCode = "halted" | "lane_budget" | "factory_budget";

export type TaskState =
	| { readonly state: "queued" }
	| { readonly state: "held"; readonly code: HoldCode }
	| { readonly state: "working" }
	| { readonly state: "submitted" }
	| { readonly state: "gating" }
	| { readonly state: "verifying" }
	| { readonly state: "done" }
	| { readonly state: "closed"; readonly outcome: "merged" }
	| { readonly state: "closed"; readonly outcome: "not_done"; readonly reason: string };

const HOLD_CODES: readonly string[] = ["halted", "lane_budget", "factory_budget"];
/** The control plane's events that move the task's branch; each gives its new head as `commit`. */
export const HEAD_MOVES: readonly string[] = ["change.pushed", "change.submitted", "change.synced"];

/**
 * The task's state, or undefined if the log has no `task.recorded` of the task's by one
 * of `approvers`, the roster's handles.
 */
export function taskState(log: EventSource, approvers: ReadonlySet<string>, task: string): TaskState | undefined {
	let state: TaskState | undefined;
	/** Whether the doer session under way has submitted. */
	let submittedInSession = false;
	/** The branch's head, as the control plane last pushed it. */
	let head: string | undefined;
	/** Whether a catch-up found that head conflicted with `main`, since it was pushed and since the latest doer session started. */
	let conflicted = false;
	for (const event of log.read()) {
		if (event.task !== task) continue;
		if (state === undefined) {
			if (event.type === "task.recorded" && approvers.has(event.actor)) state = { state: "queued" };
			continue;
		}
		if (state.state === "closed" || event.actor !== "control-plane") continue;
		const payload = isRecord(event.payload) ? event.payload : {};
		if (HEAD_MOVES.includes(event.type) && typeof payload.commit === "string") {
			head = payload.commit;
			conflicted = false;
			// Done holds for the head verified: a new head awaits its gates again.
			if (state.state === "done") state = { state: "submitted" };
		}
		// Done holds only while every check on the head passes: a later failure on it is not done.
		// The orchestrator records none after done, since `nextStep` does nothing for a verified
		// head; this keeps the state true of any log the read model replays. A failing gate reads as gating, below.
		const failedOnHead = head !== undefined && payload.head === head && ((event.type === "gate.result" && payload.result !== "passed") || (event.type === "verification.verdict" && payload.outcome !== "pass"));
		if (state.state === "done" && failedOnHead) state = { state: "submitted" };
		switch (event.type) {
			case "task.held":
				if (typeof payload.code === "string" && HOLD_CODES.includes(payload.code)) state = { state: "held", code: payload.code as HoldCode };
				break;
			case "task.session_started":
				if (payload.role === "doer") {
					state = { state: "working" };
					submittedInSession = false;
					conflicted = false;
				}
				break;
			case "sandbox.started":
				if (state.state === "queued") state = { state: "working" };
				break;
			case "change.submitted":
				// Reset when a doer session starts, so it counts for the session under way.
				submittedInSession = true;
				break;
			case "task.session_ended":
				// A session's submission that a catch-up found conflicted while it ran queues a `conflict` session.
				if (state.state === "working") state = submittedInSession && !conflicted ? { state: "submitted" } : { state: "queued" };
				break;
			case "task.run_ended":
				if (state.state === "working" || state.state === "queued") {
					state = payload.reason === "submitted" ? { state: "submitted" } : { state: "closed", outcome: "not_done", reason: typeof payload.reason === "string" ? payload.reason : "failed" };
				}
				break;
			case "gate.result":
				if (state.state === "submitted" || state.state === "held") state = { state: "gating" };
				break;
			case "verification.started":
				state = { state: "verifying" };
				break;
			case "task.verified":
				if (head !== undefined && payload.head === head) state = { state: "done" };
				break;
			case "change.conflicted":
				// A conflict on the head is an agent's to resolve: a `conflict` session is queued (§5).
				if (head === undefined || payload.head !== head) break;
				conflicted = true;
				if (state.state === "submitted" || state.state === "done") state = { state: "queued" };
				break;
			case "change.merged":
				state = { state: "closed", outcome: "merged" };
				break;
			case "change.closed":
				state = { state: "closed", outcome: "not_done", reason: "closed" };
				break;
			case "task.closed":
				state =
					payload.outcome === "merged"
						? { state: "closed", outcome: "merged" }
						: { state: "closed", outcome: "not_done", reason: typeof payload.reason === "string" ? payload.reason : "unknown" };
				break;
		}
	}
	return state;
}
