import type { EventLog, LoggedEvent } from "../event-log/event-log";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import { isRecord } from "../util/guards";
import { taskState, type TaskState } from "./state";

/**
 * `record --follow` (decision 0007 §8): once a task is recorded, follows its events as the
 * orchestrator runs it, says when each session starts and ends, when it is held and when
 * it waits on an approvals issue, and, once the task has submitted or closed, prints the
 * summary the hand-run command printed: the outcome, the pull request, the task's spend,
 * the follow-ups, the refusals, and whether its last call was refused over budget.
 */

export interface FollowResult {
	readonly taskId: string;
	/** `submitted`, or the reason the task closed. */
	readonly outcome: string;
	/** The task's pull request, from its latest submission, if it made one. */
	readonly pullRequest: string | undefined;
	/** Follow-ups sent, over all its sessions. */
	readonly followUps: number;
	/** The task's spend, from the model proxy's ledger events. */
	readonly spend: Amount;
	/** The task's refusals, in order: the launcher's, the model proxy's, its submissions' and its approval requests'. */
	readonly refusals: readonly { readonly type: string; readonly code: string }[];
	/** Whether an unsubmitted task's last model call was refused over budget. */
	readonly endedOverBudget: boolean;
}

export interface FollowOptions {
	/** How often the log is read again; one second by default. */
	readonly pollMs?: number;
	/** Whether the orchestrator still runs; following stops once it doesn't. */
	readonly running: () => boolean;
	readonly say: (line: string) => void;
}

const NANO_PER_USD = 1_000_000_000;
const POLL_MS = 1_000;
const REFUSALS = ["launch.refused", "model.refused", "change.refused", "approval.request_refused"];
/** The states in which the orchestrator still has the task: it hasn't submitted or closed. */
const PENDING: readonly TaskState["state"][] = ["queued", "held", "working"];

/**
 * Follows the task until it has submitted or closed, and returns its summary; returns
 * undefined if the orchestrator stops first.
 */
export async function followTask(log: EventLog, approvers: ReadonlySet<string>, taskId: string, options: FollowOptions): Promise<FollowResult | undefined> {
	let seen = 0;
	for (;;) {
		for (const event of log.readTask(taskId)) {
			if (event.seq <= seen) continue;
			seen = event.seq;
			const line = describe(event);
			if (line !== undefined) options.say(`task ${taskId}: ${line}`);
		}
		const state = taskState(log, approvers, taskId);
		if (state !== undefined && !PENDING.includes(state.state)) return result(log, taskId, state);
		if (!options.running()) return undefined;
		await Bun.sleep(options.pollMs ?? POLL_MS);
	}
}

/** What the operator is told of one of the task's events, if anything. */
function describe(event: LoggedEvent): string | undefined {
	if (event.actor !== "control-plane" || !isRecord(event.payload)) return undefined;
	const payload = event.payload;
	const minutes = typeof payload.minutes === "number" ? `${payload.minutes.toFixed(2)} minutes` : "";
	switch (event.type) {
		case "task.session_started":
			return `session ${String(payload.session)} (${String(payload.purpose)}) started, with ${minutes}`;
		case "task.session_ended":
			return `session ${String(payload.session)} ended (${String(payload.reason)}), having used ${minutes}`;
		case "task.held":
			return `held (${String(payload.code)})`;
		case "approval.requested":
			return `waiting on approvals issue #${String(payload.issue)}`;
		default:
			return undefined;
	}
}

function result(log: EventLog, taskId: string, state: TaskState): FollowResult {
	const events = [...log.readTask(taskId)].filter(event => event.actor === "control-plane");
	const payloads = (type: string): Record<string, unknown>[] => events.filter(event => event.type === type && isRecord(event.payload)).map(event => event.payload as Record<string, unknown>);
	const pullRequest = payloads("change.submitted")
		.map(payload => payload.pull_request)
		.findLast((url): url is string => typeof url === "string");
	const followUps = payloads("task.session_ended").reduce((sum, payload) => sum + (typeof payload.follow_ups === "number" ? payload.follow_ups : 0), 0);
	const refusals = events.filter(event => REFUSALS.includes(event.type)).flatMap(event => (isRecord(event.payload) && typeof event.payload.code === "string" ? [{ type: event.type, code: event.payload.code }] : []));
	const outcome = state.state === "closed" ? (state.outcome === "merged" ? "merged" : state.reason) : state.state;
	const lastCall = events.findLast(event => event.type === "model.call" || event.type === "model.refused");
	const endedOverBudget = state.state === "closed" && lastCall?.type === "model.refused" && isRecord(lastCall.payload) && lastCall.payload.code === "over_budget";
	return { taskId, outcome, pullRequest, followUps, spend: Ledger.fromLog(log).spent({ task: taskId }), refusals, endedOverBudget };
}

/** The task's summary, as `record --follow` prints it. */
export function summary(result: FollowResult): string {
	return [
		`task ${result.taskId}: ${result.outcome}`,
		`pull request: ${result.pullRequest ?? "none"}`,
		`spend: $${(result.spend.nanoUsd / NANO_PER_USD).toFixed(4)}, ${result.spend.tokens} tokens`,
		`follow-ups: ${result.followUps}`,
		`refusals: ${result.refusals.length === 0 ? "none" : result.refusals.map(refusal => `${refusal.type} ${refusal.code}`).join(", ")}`,
		...(result.endedOverBudget
			? [
					"over budget: the model proxy refused the agent's last call, because a budget (the task's, its lane's or the factory's) could not cover what the call reserves, so the agent could not go on. A new task needs a budget that covers at least one call; see the budget note in src/orchestrator/task-file.ts.",
				]
			: []),
	].join("\n");
}
