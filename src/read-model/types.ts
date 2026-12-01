import type { JsonValue } from "../event-log/canonical-json";
import type { LoggedEvent, VerifyResult } from "../event-log/event-log";
import type { Amount } from "../model-proxy/policy";
import type { TaskState } from "../orchestrator/state";

/**
 * The projections of the read model (decision 0005 §1): what `factctl <room> --json` prints
 * and what the console renders. A surface draws these and computes no figure of its own.
 *
 * Every projection carries `version`; a change to any type here that a renderer would
 * notice raises it. A fact the log or the checkout doesn't hold is the string
 * `"not recorded"`, never 0 and never a guess (L-0003 §5).
 */

/** 2: the task projection's `recorded.deadline`, and each lit lane's own first reason on the Floor's lamp. */
export const PROJECTION_VERSION = 2;

export const NOT_RECORDED = "not recorded";
export type NotRecorded = typeof NOT_RECORDED;
/** A fact, or `"not recorded"` where nothing records it. */
export type Recorded<T> = T | NotRecorded;

/** The five lamps of decision 0005 §4. */
export type LampColor = "white" | "green" | "blue" | "amber" | "red";

/** Each lamp's word: colour is never the only signal. */
export const LAMP_WORDS: Readonly<Record<LampColor, string>> = {
	white: "idle",
	green: "running",
	blue: "needs you",
	amber: "off normal",
	red: "stopped",
};

/** Lamps from least to most urgent; a lamp shows the most urgent of its reasons. */
export const LAMP_ORDER: readonly LampColor[] = ["white", "green", "amber", "blue", "red"];

/** One fact that lights a lamp, with the event it comes from when there is one. */
export interface LampReason {
	readonly color: LampColor;
	readonly text: string;
	readonly seq?: number;
}

/** A lamp: white, with no reasons, when nothing lights it. */
export interface Lamp {
	readonly color: LampColor;
	readonly reasons: readonly LampReason[];
}

/** Where the projection stands in the log. */
export interface LogPosition {
	/** The projection shows the factory as of this event: every event up to it and none after. 0 for an empty log. */
	readonly at: number;
	/** The newest event in the log when it was read. `at` is less than `head` only in a replay. */
	readonly head: number;
	/** When event `at` was appended. */
	readonly atTime: Recorded<string>;
	/** The result of verifying the whole log's hash chain, whatever `at` is. */
	readonly chain: VerifyResult;
}

/**
 * Money and tokens: what the budget allows, the spend the model proxy recorded in the log, and the
 * difference, which is negative when the recorded spend exceeds the budget. Spend made outside the
 * proxy, as a lane's before the proxy metered it, is not in `spent`: it is recorded spend, not all spend.
 */
export interface BudgetGauge {
	readonly total: Amount;
	readonly spent: Amount;
	readonly remaining: Amount;
}

/** A wall-clock window (L-0027 §1). */
export interface WindowGauge {
	/** `YYYY-MM-DD`: the window opens at the start of this day, UTC. */
	readonly start: string;
	readonly weeks: number;
	/** `YYYY-MM-DD`: it closes at the start of this day, UTC. */
	readonly closes: string;
	/** Whole days from `asOf` until it closes, rounded up; 0 once it has closed. */
	readonly daysLeft: number;
	/** Whether a task may be recorded under it now: until it closes, as `record` decides. */
	readonly open: boolean;
}

/** The six stations of decision 0005 §4, in order along a lane. */
export type Station = "Orders" | "Cells" | "Gates" | "Assay" | "Dock" | "Main";
/** A task closed without being done is on no station. */
export const OFF_THE_LINE = "off the line";
export type TaskStation = Station | typeof OFF_THE_LINE;

/**
 * Each station, and whether code on main records the events that put a task there:
 * `partly` when it records some of them. A station that isn't recorded is drawn hollow.
 */
export interface StationColumn {
	readonly station: Station;
	readonly recorded: "yes" | "partly" | "no";
}

/** A lane criterion, from its charter. No event records a criterion as shown yet (decision 0005, open question 5). */
export interface CriterionProgress {
	readonly number: number;
	/** The criterion's bold lead, or its first sentence. */
	readonly title: string;
	readonly progress: NotRecorded;
}

/** A task as it hangs on its lane's line. */
export interface TaskTag {
	readonly id: string;
	/** The first line of its instructions. */
	readonly title: Recorded<string>;
	readonly kind: Recorded<string>;
	readonly repo: Recorded<string>;
	/** From `taskState`; not recorded when no approver recorded the task. */
	readonly state: Recorded<TaskState>;
	readonly station: Recorded<TaskStation>;
	readonly lamp: Lamp;
}

/** A halt in force, with the newest `halt.raised` of its scope. */
export interface HaltInForce {
	readonly scope: string;
	readonly by: string;
	readonly reason: string;
	readonly seq: number;
	readonly ts: string;
}

/** A lane as the Floor shows it: the five things L-0032 §1 names, its budget, window and tasks. */
export interface LaneLine {
	readonly id: string;
	readonly title: Recorded<string>;
	/** The charter's `status`, `open` or `closed`. */
	readonly status: Recorded<string>;
	readonly priority: Recorded<number>;
	readonly lamp: Lamp;
	/** Nothing needs the approver and nothing is off normal or stopped: the lane folds to one line. */
	readonly quiet: boolean;
	readonly budget: BudgetGauge;
	/** Not recorded when the charter gives no valid `opened` date. */
	readonly window: Recorded<WindowGauge>;
	readonly criteria: readonly CriterionProgress[];
	readonly breaker: NotRecorded;
	readonly recentDefects: NotRecorded;
	/** Approval requests of the lane's tasks waiting on an approver's decision. */
	readonly openDecisions: number;
	readonly tasks: readonly TaskTag[];
}

/** Figures that hold for every room reading the log. */
interface LogRoom {
	readonly version: typeof PROJECTION_VERSION;
	readonly log: LogPosition;
}

/** L-0037: supervision holds until each of the five laws it names is in force. */
export interface Supervision {
	/**
	 * False only when each of the five lists its enforcement in the checkout, and every entry is
	 * `runtime`, `ci` or `review` (laws/README.md). An empty list, `advisory`, a misspelling, or a
	 * law that isn't found keeps it in force.
	 */
	readonly inForce: boolean;
	/** The five laws of L-0037 §1, as their files in the checkout state them. */
	readonly laws: readonly { readonly id: string; readonly enforcement: Recorded<readonly string[]> }[];
}

/** Rooms whose figures depend on the time as well, such as days left. */
interface TimedRoom extends LogRoom {
	/** The time the figures are computed for: now, or in a replay the time of event `at`. */
	readonly asOf: string;
}

/** The Floor: every lane as a line, and the factory's halt, budget and supervision. */
export interface FloorProjection extends TimedRoom {
	readonly room: "floor";
	/** The worst lamp lit anywhere: the factory's own reasons, and each lane's lamp. */
	readonly lamp: Lamp;
	readonly halts: readonly HaltInForce[];
	readonly factory: { readonly budget: BudgetGauge; readonly window: Recorded<WindowGauge> };
	readonly supervision: Supervision;
	readonly stations: readonly StationColumn[];
	/** In priority order, then by id. */
	readonly lanes: readonly LaneLine[];
	/** How many decision slips wait on the approver: the Desk's `waitingOnYou`. */
	readonly waitingOnYou: number;
	readonly interruptions: InterruptionCount;
}

/** A lane's own screen: its charter as written, and its line. */
export interface LaneProjection extends TimedRoom {
	readonly room: "lane";
	readonly lane: LaneLine;
	readonly charter: {
		readonly sponsor: Recorded<string>;
		readonly opened: Recorded<string>;
		readonly closed: Recorded<string>;
		/** The body's sections, as written in the checkout. */
		readonly goal: Recorded<string>;
		readonly successCriteria: Recorded<string>;
		readonly scope: Recorded<string>;
	};
}

/** One step a task's state took, with the event that took it. */
export interface StationStamp {
	readonly state: TaskState;
	readonly station: TaskStation;
	readonly seq: number;
	readonly ts: string;
}

/** One sandbox session of a task: a `sandbox.started`, and its `sandbox.stopped` if recorded. */
export interface SessionView {
	readonly seq: number;
	readonly started: string;
	readonly model: Recorded<string>;
	readonly deadline: Recorded<string>;
	readonly stop: Recorded<{ readonly seq: number; readonly ts: string; readonly reason: Recorded<string>; readonly exitCode: Recorded<number> }>;
	/** From start to stop; with no stop recorded, from start to `asOf`. */
	readonly elapsedMs: number;
	/** Model spend recorded between its start and its stop (or `at`). */
	readonly spent: Amount;
}

/** The task's traveler. */
export interface TaskProjection extends TimedRoom {
	readonly room: "task";
	readonly id: string;
	readonly lane: Recorded<string>;
	/** What the approver recorded with `task.recorded`. */
	readonly recorded: Recorded<{
		readonly by: string;
		readonly seq: number;
		readonly ts: string;
		readonly title: string;
		readonly repo: Recorded<string>;
		readonly kind: Recorded<string>;
		readonly base: Recorded<string>;
		readonly model: Recorded<string>;
		readonly deadlineMinutes: Recorded<number>;
		/** The deadline itself, as recordings from before `deadline_minutes` give it. */
		readonly deadline: Recorded<string>;
		readonly instructions: Recorded<string>;
		/** The acceptance criteria; no event records one as shown yet. */
		readonly acceptance: readonly { readonly number: number; readonly text: string; readonly shown: NotRecorded }[];
	}>;
	readonly state: Recorded<TaskState>;
	readonly station: Recorded<TaskStation>;
	readonly lamp: Lamp;
	/** Each change of state, in order. */
	readonly stamps: readonly StationStamp[];
	readonly sessions: readonly SessionView[];
	/** Not recorded when the task's budget isn't. */
	readonly budget: Recorded<BudgetGauge>;
	/** The newest control-plane `change.submitted`'s pull request. */
	readonly pullRequest: Recorded<string>;
	/** The newest `task.run_ended`'s reason. */
	readonly endReason: Recorded<string>;
	/** Every event naming the task, for tracing each figure to the ledger (L-0030). */
	readonly events: readonly { readonly seq: number; readonly type: string; readonly actor: string }[];
}

/** Interruptions the log records (L-0032 §4): approval requests, other interruptions, and halt reports, each of which opened an issue for the approver. */
export interface InterruptionCount {
	readonly total: number;
	readonly approvalRequests: number;
	readonly pending: number;
	readonly haltReports: number;
	/** Human time is not measured (decision 0005 §5). */
	readonly time: NotRecorded;
}

/** An approval request waiting on an approver's decision. */
export interface ApprovalSlip {
	readonly kind: "approval";
	readonly request: string;
	readonly task: string;
	readonly lane: string;
	readonly seq: number;
	readonly ts: string;
	readonly issue: number;
	/** The action asked for, as the request's issue states it. */
	readonly action: string;
	/** The request's own text is on its issue, not in the log (docs/events.md, `approval.requested`). */
	readonly decision: NotRecorded;
	readonly options: NotRecorded;
	readonly recommendation: NotRecorded;
	readonly evidence: NotRecorded;
	/** The replies the approvals channel reads on the issue. */
	readonly replies: readonly string[];
	/** A request has no expiry until it is granted. */
	readonly expires: NotRecorded;
	/** Earlier refused requests for the same thing that it cites. */
	readonly cites: readonly string[];
}

/** An `interruption.pending` event. No event records an answer to one. */
export interface InterruptionSlip {
	readonly kind: "interruption";
	readonly seq: number;
	readonly ts: string;
	readonly category: Recorded<string>;
	readonly decision: Recorded<string>;
	readonly options: Recorded<readonly string[]>;
	readonly recommendation: Recorded<string>;
	readonly evidence: Recorded<JsonValue>;
	/** The issue the channel opened for it; not recorded until delivered. */
	readonly issue: Recorded<number>;
	readonly replies: NotRecorded;
	readonly expires: NotRecorded;
}

export type DecisionSlip = ApprovalSlip | InterruptionSlip;

/** A granted request not yet carried out: nothing waits on the approver. */
export interface QuietItem {
	readonly request: string;
	readonly task: string;
	readonly issue: number;
	readonly approver: string;
	readonly until: string;
}

/** The Desk: what waits on the approver, and what waits quietly. */
export interface DeskProjection extends LogRoom {
	readonly room: "desk";
	readonly waitingOnYou: readonly DecisionSlip[];
	readonly waitingQuietly: readonly QuietItem[];
	readonly interruptions: InterruptionCount;
}

/** Which events the Ledger lists; every given field must match. */
export interface LedgerFilter {
	readonly type?: string;
	readonly task?: string;
	readonly lane?: string;
	/** Only the newest this many of the matching events. */
	readonly limit?: number;
}

/** The Ledger: the event log up to `at`, filtered, with the result of verifying its chain. */
export interface LedgerProjection extends LogRoom {
	readonly room: "ledger";
	readonly filter: LedgerFilter;
	/** How many events up to `at` match the filter, before `limit`. */
	readonly matched: number;
	readonly events: readonly LoggedEvent[];
}

/** The Stop room: the halts in force and what a halt would stop. */
export interface HaltProjection extends LogRoom {
	readonly room: "halt";
	readonly inForce: readonly HaltInForce[];
	/** Scopes a halt can be raised on: the factory, each chartered lane, and each repository a task names. */
	readonly scopes: readonly string[];
	/** Sessions with no stop recorded: what a halt covering their lane or repository stops. `repo` is in lowercase, as a halt scope names it. */
	readonly sessions: readonly { readonly task: string; readonly lane: Recorded<string>; readonly repo: Recorded<string>; readonly seq: number; readonly started: string }[];
}

export interface LawEntry {
	readonly id: string;
	readonly title: Recorded<string>;
	readonly status: Recorded<string>;
	readonly enforcement: Recorded<readonly string[]>;
	/** One of the laws L-0037 waits on. */
	readonly supervising: boolean;
	/** The path in the checkout. */
	readonly file: string;
}

export interface AmendmentEntry {
	readonly id: Recorded<string>;
	readonly title: Recorded<string>;
	readonly kind: Recorded<string>;
	readonly status: Recorded<string>;
	readonly proposed: Recorded<string>;
	readonly approved: Recorded<string>;
	readonly file: string;
}

export interface DecisionEntry {
	readonly number: string;
	readonly title: Recorded<string>;
	/** The record's Status line, as written. */
	readonly status: Recorded<string>;
	readonly file: string;
}

/** The Rulebook, from the checkout alone: it reads no event. */
export interface RulesProjection {
	readonly version: typeof PROJECTION_VERSION;
	readonly room: "rules";
	readonly laws: readonly LawEntry[];
	readonly supervision: Supervision;
	readonly amendments: readonly AmendmentEntry[];
	readonly decisions: readonly DecisionEntry[];
}

export type Projection = FloorProjection | LaneProjection | TaskProjection | DeskProjection | LedgerProjection | HaltProjection | RulesProjection;
