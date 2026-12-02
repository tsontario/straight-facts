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

/**
 * 2: the task projection's `recorded.deadline`, and each lit lane's own first reason on the Floor's lamp.
 * 3: the Vision; each lane's criteria with their status and evidence; the Floor renamed the Flow; a task's
 * verifier sessions and runs folded into it; its doer sessions, gates, verifications, verdicts and close.
 * 4: a lamp reason's `text` is a plain sentence from the phrasebook (decision 0008 §2), and its `fact` the raw
 * event type and code behind it.
 * 5: Home, the briefing (decision 0008 §1), replaces the Vision and the Desk; the Flow's `waitingOnYou` becomes
 * `needsYou`, Home's Needs you count, and the factory's lamp is blue exactly when that count isn't 0.
 */
export const PROJECTION_VERSION = 5;

export const NOT_RECORDED = "not recorded";
export type NotRecorded = typeof NOT_RECORDED;
/** A fact, or `"not recorded"` where nothing records it. */
export type Recorded<T> = T | NotRecorded;

/** The five lamps of decision 0005 §4. */
export type LampColor = "white" | "green" | "blue" | "amber" | "red";

/** Lamps from least to most urgent; a lamp shows the most urgent of its reasons. Their plain words are the phrasebook's `LAMP_TERMS`. */
export const LAMP_ORDER: readonly LampColor[] = ["white", "green", "amber", "blue", "red"];

/** One fact that lights a lamp, as a sentence, with the raw fact and the event it comes from when there are ones. */
export interface LampReason {
	readonly color: LampColor;
	readonly text: string;
	/** The event type and code, or the state, behind the sentence, as the log names them. */
	readonly fact?: string;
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

/** A pull request merged into main, from its squash commit in the checkout's history (`history.ts`). */
export interface MergedPullRequest {
	readonly number: number;
	readonly title: string;
	readonly commit: string;
	/** When it reached main: the commit's committer date. */
	readonly date: string;
	/** Its `Serves:` lines, and old titles' `lane-NNNN, criterion N`. */
	readonly serves: readonly { readonly lane: string; readonly criterion: number }[];
	/**
	 * Its `Builds:` lines, and old titles' `decision NNNN step N`; a step as written, `6a` included. With `carries`:
	 * a step it carried for a closed stacked pull request, as `lanes/carried.toml` records it.
	 */
	readonly builds: readonly { readonly decision: string; readonly step: string; readonly carries?: number }[];
	/** Lines that start `Serves:` or `Builds:` and don't parse: ignored. */
	readonly malformed: readonly string[];
}

/** main's first-parent history in the checkout: the branch read, its head, and the pull requests merged. */
export interface MainHistory {
	/** `main`, or `HEAD` when the checkout has no `main` branch. */
	readonly ref: string;
	readonly head: string;
	readonly commits: number;
	/** Newest first. */
	readonly pullRequests: readonly MergedPullRequest[];
}

/**
 * Where a criterion stands, from the work linked to it, and never `met` (L-0008 §4):
 * - `not started`: no merged pull request and no task is linked to it;
 * - `in progress`: some are;
 * - `built`: it names decisions, and every step of each one's build order has a merged pull request that builds it;
 * - `lane closed`: its lane's charter is closed, which says where the lane ended; no status is derived (L-0003).
 */
export type CriterionStatus = "not started" | "in progress" | "built" | "lane closed";

/** A merged pull request linked to a criterion, and how: its `Serves` line, or the decision steps it builds that the criterion names. */
export interface PullRequestEvidence {
	readonly number: number;
	readonly title: string;
	readonly date: string;
	readonly via: readonly string[];
}

/** One step of a decision's build order, and the merged pull requests that build it. */
export interface StepProgress {
	readonly step: number;
	/** Not recorded for a cited step the decision's build order doesn't have, which is never built. */
	readonly title: Recorded<string>;
	/** Each pull request, with the step as it names it: `6a` builds step 6. */
	readonly builtBy: readonly { readonly number: number; readonly step: string; readonly carries?: number }[];
	readonly built: boolean;
}

/** A decision a criterion names, with the steps of its build order the criterion cites, or all of them. */
export interface DecisionProgress {
	readonly decision: string;
	readonly title: Recorded<string>;
	/** The steps the criterion cites (`Built by [decision 0007](…) steps 1 and 2.`), or `every step` when it links the decision whole. */
	readonly cited: "every step" | readonly number[];
	/** The cited steps; not recorded when the checkout has no such decision, or it has no numbered build order. */
	readonly steps: Recorded<readonly StepProgress[]>;
	/** Every cited step has a merged pull request that builds it; false when its steps aren't recorded. */
	readonly built: boolean;
}

/** A lane criterion, from its charter, with the work linked to it. */
export interface CriterionProgress {
	readonly number: number;
	/** The criterion's bold lead, or its first sentence. */
	readonly title: string;
	/** The whole criterion as its charter writes it, in Markdown. */
	readonly text: string;
	/** Not recorded when the checkout's history can't be read and no task serves it. */
	readonly status: Recorded<CriterionStatus>;
	/** No charter records a criterion as met yet: the approver attests it. */
	readonly met: NotRecorded;
	readonly decisions: readonly DecisionProgress[];
	/** Newest first. */
	readonly pullRequests: readonly PullRequestEvidence[];
	readonly tasks: readonly TaskTag[];
	/** What its step citations get wrong, such as a reversed range, which cites no step. */
	readonly problems: readonly string[];
}

/** How many of a lane's criteria stand where. */
export interface CriteriaCount {
	readonly notStarted: number;
	readonly inProgress: number;
	readonly built: number;
	readonly notRecorded: number;
	/** The criteria of a closed lane, which have no derived status. */
	readonly laneClosed: number;
	readonly met: NotRecorded;
}

/** A verdict as a tag shows it. */
export interface VerdictMark {
	readonly verification: number;
	readonly outcome: Recorded<string>;
	readonly seq: number;
}

/**
 * One rule for every surface: a task whose pull request's "(#N)" squash commit is on main's first-parent
 * history is merged, whatever the log has recorded yet; a task run by hand that submitted, with nothing
 * recorded after (no check result, verification, merge or close), is followed by nothing.
 */
export type TaskAfter = { readonly kind: "merged on main"; readonly number: number; readonly commit: string } | { readonly kind: "run by hand"; readonly seq: number; readonly ts: string } | null;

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
	/** The numbers of its lane's criteria its record names; not recorded in records from before `serves`. */
	readonly serves: Recorded<readonly number[]>;
	/** Each verdict on it, oldest first. */
	readonly verdicts: readonly VerdictMark[];
	/** The newest control-plane `change.submitted`'s pull request. */
	readonly pullRequest: Recorded<string>;
	/** What main's history or the log says that the task's state doesn't; null when nothing does. */
	readonly after: TaskAfter;
}

/** A halt in force, with the newest `halt.raised` of its scope. */
export interface HaltInForce {
	readonly scope: string;
	readonly by: string;
	readonly reason: string;
	readonly seq: number;
	readonly ts: string;
}

/** A lane as the Flow and its own page show it: the five things L-0032 §1 names, its criteria, budget, window and tasks. */
export interface LaneLine {
	readonly id: string;
	readonly title: Recorded<string>;
	/** The charter's `status`, `open` or `closed`. */
	readonly status: Recorded<string>;
	/** The charter's `closed` date when its status is closed; not recorded when it gives none; null while the lane is not closed. */
	readonly closed: Recorded<string> | null;
	readonly priority: Recorded<number>;
	readonly lamp: Lamp;
	/** Nothing needs the approver and nothing is off normal or stopped: the lane folds to one line. */
	readonly quiet: boolean;
	readonly budget: BudgetGauge;
	/** Not recorded when the charter gives no valid `opened` date. */
	readonly window: Recorded<WindowGauge>;
	/** Each success criterion of its charter, with its status and evidence. */
	readonly criteria: readonly CriterionProgress[];
	readonly progress: CriteriaCount;
	readonly breaker: NotRecorded;
	readonly recentDefects: NotRecorded;
	/** Approval requests of the lane's tasks waiting on an approver's decision. */
	readonly openDecisions: number;
	readonly tasks: readonly TaskTag[];
	/** Its tasks whose records name no criterion: upkeep. */
	readonly upkeep: readonly string[];
	/** Its tasks whose records are from before `serves`, so what they serve is not recorded: never upkeep. */
	readonly servesNotRecorded: readonly string[];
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

/** The Flow: every lane as a line of stations, and the factory's halt, budget and supervision. */
export interface FlowProjection extends TimedRoom {
	readonly room: "flow";
	/** The worst lamp lit anywhere: the factory's own reasons, and each lane's lamp. */
	readonly lamp: Lamp;
	readonly halts: readonly HaltInForce[];
	readonly factory: { readonly budget: BudgetGauge; readonly window: Recorded<WindowGauge> };
	readonly supervision: Supervision;
	readonly stations: readonly StationColumn[];
	/** In priority order, then by id. */
	readonly lanes: readonly LaneLine[];
	/** How many things need the approver: the length of Home's Needs you list. The lamp is blue exactly when it isn't 0, unless red. */
	readonly needsYou: number;
	readonly interruptions: InterruptionCount;
}

/** A task's facts as Home lists it. */
interface TaskItem {
	readonly task: string;
	readonly lane: Recorded<string>;
	/** The first line of its instructions. */
	readonly title: Recorded<string>;
}

/** A task the orchestrator holds for a budget, which only an approver can raise (L-0027 §5). */
export interface HeldTask extends TaskItem {
	readonly code: "lane_budget" | "factory_budget";
	/** The `task.held` that holds it. */
	readonly seq: number;
	readonly ts: string;
}

/**
 * One thing that needs the approver (decision 0008 §1), and nothing in progress:
 * - `review`: a task verified and not closed, its pull request awaiting the approver's review, until the log records
 *   the merge or `main`'s first-parent history holds its squash commit;
 * - `approval`: an open approval request;
 * - `interruption`: an `image_flagged` interruption with no `images.cleared` after it, or a `budget_hold` while a task
 *   of its reference is held with its code, those tasks listed in it;
 * - `halt`: a halt in force;
 * - `held`: a task held for a budget whose hold no uncleared `budget_hold` interruption covers;
 * - `lane_built`: an open lane whose every criterion is built, to close once the approver has checked they're met;
 * - `budget_spent`: an open lane's or the factory's money or tokens spent;
 * - `window`: an open lane's or the factory's wall-clock window closed or not given;
 * - `chain_broken`: the log's hash chain doesn't verify.
 * A log or checkout that can't be read gives no projection: the surfaces say that it needs the approver.
 */
export type NeedsYouItem =
	| (TaskItem & {
			readonly kind: "review";
			readonly pullRequest: Recorded<string>;
			/** How many criteria the newest verdict found met, of how many it judged. */
			readonly met: Recorded<{ readonly met: number; readonly of: number }>;
			/** Recorded spend against its budget: its working sessions'. */
			readonly budget: Recorded<BudgetGauge>;
			/** Its `task.verified`. */
			readonly seq: number;
			readonly ts: string;
	  })
	| ApprovalSlip
	| InterruptionSlip
	| (HaltInForce & { readonly kind: "halt" })
	| (HeldTask & { readonly kind: "held" })
	| { readonly kind: "lane_built"; readonly lane: string; readonly title: Recorded<string>; readonly criteria: number }
	| { readonly kind: "budget_spent"; readonly scope: string; readonly title: Recorded<string>; readonly budget: BudgetGauge }
	| { readonly kind: "window"; readonly scope: string; readonly title: Recorded<string>; readonly window: Recorded<WindowGauge> }
	| { readonly kind: "chain_broken"; readonly seq: number; readonly reason: string };

/** A task working, at its checks or being verified, and since when it has been at that station. */
export interface MovingTask extends TaskItem {
	readonly state: TaskState;
	readonly station: TaskStation;
	/** The event that brought it to its station. */
	readonly seq: number;
	readonly since: string;
	readonly elapsedMs: number;
}

/** A task run by hand that submitted its work, with nothing recorded of its pull request after: no check result, verdict, merge or close. */
export interface HandRunTask extends TaskItem {
	readonly pullRequest: Recorded<string>;
	/** Its newest submission. */
	readonly seq: number;
	readonly ts: string;
}

/** A task queued or held, and since when. */
export interface WaitingTask extends TaskItem {
	readonly state: TaskState;
	readonly seq: number;
	readonly since: string;
}

/** An open lane as one row of Home: its criteria built of the total, those still open, its spend and its days left. */
export interface LaneRow {
	readonly id: string;
	readonly title: Recorded<string>;
	readonly lamp: Lamp;
	readonly criteria: number;
	readonly built: number;
	/** The criteria not built, by their short titles. */
	readonly open: readonly { readonly number: number; readonly title: string; readonly status: Recorded<CriterionStatus> }[];
	readonly budget: BudgetGauge;
	readonly window: Recorded<WindowGauge>;
}

/**
 * Home, the console's front page and `factctl home`: a briefing of what needs the approver, what is
 * moving, what waits to start and what just happened, then the lanes (decision 0008 §1). The full
 * view of a lane, each criterion with the work linked to it, is its own page.
 */
export interface HomeProjection extends TimedRoom {
	readonly room: "home";
	/** In order: the log, halts, windows, budgets, holds and images, approval requests, reviews, lanes to close. */
	readonly needsYou: readonly NeedsYouItem[];
	/** By the time each reached its station, oldest first. */
	readonly movingNow: readonly MovingTask[];
	readonly waitingToStart: readonly WaitingTask[];
	/** Tasks run by hand, before the orchestrator, that submitted, and of which nothing is recorded after: their checks, verdict and close are not followed. */
	readonly handRuns: readonly HandRunTask[];
	/** The newest events of the phrasebook's notable types, newest first, at most ten. */
	readonly recently: readonly LoggedEvent[];
	/** Open lanes, in priority order, then by id. */
	readonly lanes: readonly LaneRow[];
	readonly closedLanes: readonly { readonly id: string; readonly title: Recorded<string>; readonly closed: Recorded<string> }[];
	/** The history read, as of the checkout: not recorded when the checkout isn't a git checkout, or git can't read it. */
	readonly history: Recorded<{ readonly ref: string; readonly head: string; readonly commits: number; readonly pullRequests: number }>;
	/** Merged pull requests linked to no lane's criterion, newest first. */
	readonly unlinked: readonly { readonly number: number; readonly title: string; readonly date: string }[];
	/** Links that name no lane, criterion, decision or step the checkout has, and link lines that don't parse. */
	readonly problems: readonly { readonly pullRequest: number; readonly problem: string }[];
	/** Interruptions no recorded fact answers, such as a stale image pin's: shown apart, never counted as needing you. */
	readonly raisedNoAnswer: readonly InterruptionSlip[];
	readonly waitingQuietly: readonly QuietItem[];
	readonly interruptions: InterruptionCount;
}

/** A lane's own screen: its charter as written, and its line with its criteria. */
export interface LaneProjection extends TimedRoom {
	readonly room: "lane";
	readonly lane: LaneLine;
	readonly charter: {
		readonly sponsor: Recorded<string>;
		readonly opened: Recorded<string>;
		readonly closed: Recorded<string>;
		/** The body's sections, as written in the checkout, in Markdown. */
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

/**
 * One doer session of a task: its `task.session_started`, with its sandbox's `sandbox.started`
 * and `sandbox.stopped`, and its `task.session_ended`. A hand run recorded no session events:
 * each of its sandboxes is a session, whose number, purpose, minutes and end are not recorded.
 */
export interface SessionView {
	/** Its `task.session_started`, or for a hand run its `sandbox.started`. */
	readonly seq: number;
	readonly started: string;
	readonly number: Recorded<number>;
	readonly purpose: Recorded<string>;
	/** The minutes it may run. */
	readonly minutes: Recorded<number>;
	readonly model: Recorded<string>;
	readonly deadline: Recorded<string>;
	/** Its sandbox's start; not recorded when its launch was refused or failed. */
	readonly sandbox: Recorded<{ readonly seq: number; readonly ts: string }>;
	readonly stop: Recorded<{ readonly seq: number; readonly ts: string; readonly reason: Recorded<string>; readonly exitCode: Recorded<number> }>;
	readonly ended: Recorded<{ readonly seq: number; readonly ts: string; readonly reason: Recorded<string>; readonly minutes: Recorded<number> }>;
	/** Its sandbox's start to stop; with no stop recorded, to `asOf`; 0 with no sandbox. */
	readonly elapsedMs: number;
	/** The task's model spend recorded from its start to its end (or `at`). */
	readonly spent: Amount;
}

/** One `gate.result`. */
export interface GateView {
	readonly seq: number;
	readonly ts: string;
	readonly gate: Recorded<string>;
	readonly head: Recorded<string>;
	readonly result: Recorded<string>;
}

/** A criterion's or a gate's value, as `verification.verdict` records it. */
export type VerdictValue = string;

/** One verification of a task (decision 0007 §4): its verifier session, `<task>--v<n>`, and that session's runs, `<task>--v<n>--r<m>`. */
export interface VerificationView {
	readonly number: number;
	readonly seq: number;
	readonly ts: string;
	readonly session: Recorded<string>;
	readonly head: Recorded<string>;
	readonly model: Recorded<string>;
	/** Its cap, from `verification.started`, and the spend recorded under its session's id. */
	readonly budget: Recorded<BudgetGauge>;
	readonly minutes: Recorded<number>;
	readonly runMinutes: Recorded<number>;
	readonly runs: readonly { readonly run: Recorded<number>; readonly seq: number; readonly exitCode: Recorded<number | null>; readonly timedOut: boolean; readonly wallMs: Recorded<number> }[];
	/** `verification.run_refused` and `verification.verdict_refused`. */
	readonly refusals: readonly { readonly seq: number; readonly type: string; readonly code: Recorded<string> }[];
	readonly verdict: Recorded<{
		readonly seq: number;
		readonly ts: string;
		readonly outcome: Recorded<string>;
		readonly criteria: readonly VerdictValue[];
		readonly gates: readonly { readonly gate: string; readonly value: VerdictValue }[];
		/** Whether the verdict's comment on the pull request is recorded. */
		readonly comment: boolean;
	}>;
	readonly ended: Recorded<{ readonly seq: number; readonly ts: string; readonly reason: Recorded<string>; readonly minutes: Recorded<number>; readonly runs: Recorded<number> }>;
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
		/** The lane's criteria it serves; not recorded in records from before `serves`. */
		readonly serves: Recorded<readonly number[]>;
		/** The acceptance criteria, each with its value in the newest verdict, if any. */
		readonly acceptance: readonly {
			readonly number: number;
			readonly text: string;
			readonly verdict: Recorded<{ readonly value: VerdictValue; readonly verification: number; readonly seq: number; readonly comment: boolean }>;
		}[];
	}>;
	readonly state: Recorded<TaskState>;
	readonly station: Recorded<TaskStation>;
	readonly lamp: Lamp;
	/** Each change of state, in order. */
	readonly stamps: readonly StationStamp[];
	readonly sessions: readonly SessionView[];
	/** Not recorded when the task's budget isn't. Its doer sessions' spend: a verification has a cap of its own. */
	readonly budget: Recorded<BudgetGauge>;
	readonly gates: readonly GateView[];
	readonly verifications: readonly VerificationView[];
	readonly verified: Recorded<{ readonly seq: number; readonly ts: string; readonly head: Recorded<string>; readonly verification: Recorded<number> }>;
	readonly closed: Recorded<{ readonly seq: number; readonly ts: string; readonly outcome: Recorded<string>; readonly reason: Recorded<string> }>;
	/** The newest control-plane `change.submitted`'s pull request. */
	readonly pullRequest: Recorded<string>;
	readonly after: TaskAfter;
	/** The newest `task.run_ended`'s reason: hand runs only. */
	readonly endReason: Recorded<string>;
	/** Every event naming the task or one of its verifier sessions and runs, for tracing each figure to the ledger (L-0030). */
	readonly events: readonly { readonly seq: number; readonly type: string; readonly actor: string; readonly task: string }[];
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

/**
 * An `interruption.pending` event. No event answers one: an `image_flagged` one is cleared by the next
 * `images.cleared`, and a `budget_hold` one once no task of its reference is still held with its code.
 */
export interface InterruptionSlip {
	readonly kind: "interruption";
	readonly seq: number;
	readonly ts: string;
	readonly category: Recorded<string>;
	/** `lane:<id>` or `factory` for a `budget_hold`; an image reference, or `rescan.yml`, for an image. */
	readonly reference: Recorded<string>;
	readonly decision: Recorded<string>;
	readonly options: Recorded<readonly string[]>;
	readonly recommendation: Recorded<string>;
	readonly evidence: Recorded<JsonValue>;
	/** The issue the channel opened for it; not recorded until delivered. */
	readonly issue: Recorded<number>;
	readonly replies: NotRecorded;
	readonly expires: NotRecorded;
	/** For a `budget_hold`: the tasks of its reference held with its code now, listed in it rather than on their own. */
	readonly held: readonly HeldTask[];
}

/** A granted request not yet carried out: nothing waits on the approver. */
export interface QuietItem {
	readonly request: string;
	readonly task: string;
	readonly issue: number;
	readonly approver: string;
	readonly until: string;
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
	/**
	 * Sandboxes with no stop recorded: what a halt covering their lane or repository stops. `task` is the
	 * task, and `session` the sandbox's own id: the task's, or a verifier session's or run's. `repo` is in
	 * lowercase, as a halt scope names it.
	 */
	readonly sessions: readonly { readonly task: string; readonly session: string; readonly lane: Recorded<string>; readonly repo: Recorded<string>; readonly seq: number; readonly started: string }[];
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

export type Projection = HomeProjection | FlowProjection | LaneProjection | TaskProjection | LedgerProjection | HaltProjection | RulesProjection;
