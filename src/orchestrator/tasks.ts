import type { EventLog, LoggedEvent } from "../event-log/event-log";
import type { SessionPurpose } from "../launcher/launcher";
import type { Amount } from "../model-proxy/policy";
import { isRecord } from "../util/guards";

/**
 * What the orchestrator reads of a task from the event log (decision 0007 §1): its
 * `task.recorded`, and its sessions, holds and approved budget raises. The log is the
 * orchestrator's only state, so each is read again whenever it is needed.
 */

const NANO_PER_USD = 1_000_000_000;
const PURPOSES: readonly string[] = ["work", "rework", "conflict", "retry"];

/** A task as an approver recorded it, with what its sessions need. */
export interface RecordedTask {
	readonly id: string;
	readonly lane: string;
	/** The sequence number of its `task.recorded`, which orders the queue. */
	readonly seq: number;
	readonly repo: string;
	readonly kind: string;
	readonly base: string;
	readonly model: string;
	readonly budget: Amount;
	readonly deadlineMinutes: number;
	readonly acceptance: readonly string[];
	/** The numbers of its lane's criteria it serves; empty when its record names none. */
	readonly serves: readonly number[];
	readonly instructions: string;
}

/**
 * Every task an approver on the roster recorded, in the order recorded: the first
 * `task.recorded` of each id by an approver. Records without what a session needs, such
 * as the hand-run command's older ones, which give a deadline date instead of minutes,
 * are left out.
 */
export function recordedTasks(log: EventLog, approvers: ReadonlySet<string>): RecordedTask[] {
	const tasks = new Map<string, RecordedTask | undefined>();
	for (const event of log.read()) {
		if (event.type !== "task.recorded" || event.task === null || tasks.has(event.task) || !approvers.has(event.actor)) continue;
		tasks.set(event.task, readRecord(event));
	}
	return [...tasks.values()].filter((task): task is RecordedTask => task !== undefined);
}

function readRecord(event: LoggedEvent): RecordedTask | undefined {
	const payload = event.payload;
	if (event.task === null || event.lane === null || !isRecord(payload)) return undefined;
	const { repo, kind, base, model, budget, deadline_minutes: minutes, acceptance, serves, instructions } = payload;
	if (typeof repo !== "string" || typeof kind !== "string" || typeof base !== "string" || typeof model !== "string" || typeof instructions !== "string") return undefined;
	if (typeof minutes !== "number" || !(minutes > 0)) return undefined;
	if (!isRecord(budget) || typeof budget.money_usd !== "number" || typeof budget.tokens !== "number") return undefined;
	if (!Array.isArray(acceptance) || !acceptance.every(criterion => typeof criterion === "string")) return undefined;
	return {
		id: event.task,
		lane: event.lane,
		seq: event.seq,
		repo,
		kind,
		base,
		model,
		budget: { nanoUsd: Math.round(budget.money_usd * NANO_PER_USD), tokens: budget.tokens },
		deadlineMinutes: minutes,
		acceptance: acceptance as string[],
		// Records from before `serves` was recorded name no criterion.
		serves: Array.isArray(serves) ? serves.filter(number => typeof number === "number") : [],
		instructions,
	};
}

/** One of a task's sessions, as its `task.session_started` and `task.session_ended` record it. */
export interface SessionRecord {
	readonly number: number;
	readonly purpose: SessionPurpose;
	/** The sequence number of its `task.session_started`. */
	readonly seq: number;
	/**
	 * How it ended: its reason, the minutes it used, and when its end was recorded, epoch
	 * milliseconds; undefined while it runs, or if it was lost and not yet recorded so.
	 */
	readonly ended?: { readonly reason: string; readonly minutes: number; readonly at: number };
}

/** What the orchestrator decides a task's next step from, besides its state. */
export interface TaskHistory {
	readonly sessions: readonly SessionRecord[];
	/** The minutes its ended sessions used. */
	readonly minutesUsed: number;
	/** Its sessions that ended `failed` or `lost`, each of which is retried, at most twice. */
	readonly failures: number;
	/** The budget raises approvers approved for it, carried out (`reserved.taken`). */
	readonly raises: Amount;
	/** The codes it has been held with: each is recorded once per task. */
	readonly holds: ReadonlySet<string>;
}

/** The task's history, from the control plane's events of the task. */
export function taskHistory(log: EventLog, taskId: string): TaskHistory {
	const sessions: SessionRecord[] = [];
	const raises = { nanoUsd: 0, tokens: 0 };
	const holds = new Set<string>();
	for (const event of log.readTask(taskId)) {
		if (event.actor !== "control-plane" || !isRecord(event.payload)) continue;
		const payload = event.payload;
		if (event.type === "task.session_started" && payload.role === "doer" && typeof payload.session === "number" && typeof payload.purpose === "string" && PURPOSES.includes(payload.purpose)) {
			sessions.push({ number: payload.session, purpose: payload.purpose as SessionPurpose, seq: event.seq });
		} else if (event.type === "task.session_ended" && payload.role === "doer" && typeof payload.reason === "string" && typeof payload.minutes === "number") {
			const index = sessions.findIndex(session => session.number === payload.session && session.ended === undefined);
			const session = sessions[index];
			if (session) sessions[index] = { ...session, ended: { reason: payload.reason, minutes: payload.minutes, at: Date.parse(event.ts) } };
		} else if (event.type === "task.held" && typeof payload.code === "string") {
			holds.add(payload.code);
		} else if (event.type === "reserved.taken" && isRecord(payload.action) && payload.action.kind === "budget_raise") {
			const { money_usd: usd, tokens } = payload.action;
			if (typeof usd === "number" && typeof tokens === "number") {
				raises.nanoUsd += Math.round(usd * NANO_PER_USD);
				raises.tokens += tokens;
			}
		}
	}
	return {
		sessions,
		minutesUsed: sessions.reduce((sum, session) => sum + (session.ended?.minutes ?? 0), 0),
		failures: sessions.filter(session => session.ended?.reason === "failed" || session.ended?.reason === "lost").length,
		raises,
		holds,
	};
}

/** The session the log shows started and not ended, if there is one: a task has one at a time. */
export function openSession(history: TaskHistory): SessionRecord | undefined {
	const last = history.sessions.at(-1);
	return last?.ended === undefined ? last : undefined;
}

/**
 * The minutes a session used, from its `sandbox.started` after `since`, the sequence number
 * of its `task.session_started`, to its `sandbox.stopped`, or to `end` if none is
 * recorded; none if its sandbox never started. Rounded to the millisecond.
 */
export function sessionMinutes(log: EventLog, taskId: string, since: number, end: Date): number {
	let started: number | undefined;
	let stopped: number | undefined;
	for (const event of log.readTask(taskId)) {
		if (event.seq <= since || event.actor !== "control-plane") continue;
		if (event.type === "sandbox.started" && started === undefined) started = Date.parse(event.ts);
		else if (event.type === "sandbox.stopped" && started !== undefined && stopped === undefined) stopped = Date.parse(event.ts);
	}
	if (started === undefined) return 0;
	return minutesBetween(started, stopped ?? end.getTime());
}

/** Minutes from `from` to `to`, epoch milliseconds, never negative, to the millisecond. */
export function minutesBetween(from: number, to: number): number {
	return Math.max(0, to - from) / 60_000;
}
