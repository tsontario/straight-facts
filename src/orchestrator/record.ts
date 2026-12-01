import { join } from "node:path";
import { ControlClone } from "../changes/clone";
import { betterleaks } from "../changes/scan";
import { loadApprovers } from "../control-plane/roster";
import { STATE_DIR } from "../control-plane/state";
import type { EventLog } from "../event-log/event-log";
import { HaltState } from "../halt/halt";
import type { ControlPlane } from "../launcher/launcher";
import { loadFactoryBudget, loadFactoryWindow, loadLaneCharters, windowEnd, type LaneCharter, type Window } from "../model-proxy/budgets";
import { Ledger } from "../model-proxy/ledger";
import { loadPricePolicy, type Amount } from "../model-proxy/policy";
import { loadTaxonomy, type TaskKind, type Taxonomy } from "../tasks/taxonomy";
import { loadCriterionNumbers } from "./charter";
import { taskBudget, type TaskFile } from "./task-file";

/**
 * Recording a task (decision 0007 §2): `checkTask` refuses a task the laws or the record
 * forbid, recording only `task.refused` with a code; `recordTask` records the rest as
 * `task.recorded`, under an approver's roster handle. `record` does both, for
 * `bun src/orchestrator/cli.ts record`.
 *
 * `checkTask` refuses, in this order, a task with:
 *
 * - no acceptance criteria (`no_criteria`, L-0019 §1);
 * - a kind not declared in `tasks/taxonomy.toml` (`undeclared_kind`, L-0009 §1);
 * - a lane without an open charter in `lanes/` (`no_lane`, L-0008 §3);
 * - a `serves` naming a number that isn't one of the lane charter's numbered success
 *   criteria (`unknown_criterion`, decision 0005 §6);
 * - an id used before (`reused_id`: criteria can't change once work begins, L-0019 §4);
 * - a model outside the price policy (`unknown_model`);
 * - a halt covering its lane or repository (`halted`, L-0005);
 * - a lane whose wall-clock window has closed, or whose charter gives none
 *   (`lane_window`, L-0027 §1): `opened` plus `budget.wall_clock_weeks`;
 * - the same of the factory (`factory_window`): `window_start` plus `wall_clock_weeks`
 *   in `lanes/factory-budget.yml`;
 * - a money or token budget that doesn't fit what remains of its lane's budget
 *   (`lane_budget`, L-0027 §3), or of the factory's (`factory_budget`). What remains is
 *   the budget less the spend the event log records: settled calls, and reservations not
 *   yet settled, in full (L-0027 §6);
 * - anything the pinned scanner finds in the file (`secret`, L-0038);
 * - a base not on `main` (`base_not_on_main`).
 *
 * - Limit: what remains of a budget counts spend only, not the unspent budgets of tasks
 *   recorded and not yet run, so tasks recorded together can together promise more than
 *   remains. The orchestrator's check before each session start (decision 0007 §6,
 *   `src/orchestrator/orchestrator.ts`) counts the unspent budgets of the sessions
 *   running, and holds a task that doesn't fit.
 */

export type TaskRefusalCode =
	| "no_criteria"
	| "undeclared_kind"
	| "no_lane"
	| "unknown_criterion"
	| "reused_id"
	| "unknown_model"
	| "halted"
	| "lane_window"
	| "factory_window"
	| "lane_budget"
	| "factory_budget"
	| "secret"
	| "base_not_on_main";

export class TaskRefused extends Error {
	override readonly name = "TaskRefused";
	constructor(
		readonly code: TaskRefusalCode,
		message: string,
	) {
		super(message);
	}
}

/** A task that can't be checked for a reason of the operator's, not the task's: nothing is recorded. */
export class RecordError extends Error {
	override readonly name = "RecordError";
}

/** What `checkTask` reads from the control plane. */
export type CheckPlane = Pick<ControlPlane, "log" | "approvers" | "scanner" | "clone">;

export interface CheckOptions {
	/** The operator: an approver's roster handle, under which the task is recorded. */
	readonly by: string;
	/** The repository the task works on. */
	readonly repo: string;
	readonly taxonomy: Taxonomy;
	/** The lane charters, by lane id. */
	readonly lanes: ReadonlyMap<string, LaneCharter>;
	/** Each lane's numbered success criteria, by lane id, as `charterCriteria` reads its charter. */
	readonly criteria: ReadonlyMap<string, readonly number[]>;
	/** The factory's budget and its wall-clock window, which is undefined when the file gives none. */
	readonly factory: { readonly budget: Amount; readonly window: Window | undefined };
	/** The models in the price policy. */
	readonly models: ReadonlySet<string>;
	/** The time the windows are checked at; now by default. */
	readonly now?: Date;
}

/** A task `checkTask` let through, with what recording and launching it needs. */
export interface CheckedTask {
	readonly task: TaskFile;
	readonly by: string;
	readonly repo: string;
	readonly kind: TaskKind;
	/** The base commit, with `main` resolved. */
	readonly base: string;
}

/**
 * Checks a task before it is recorded, with nothing the model proxy holds. Throws
 * `TaskRefused`, after recording `task.refused`, if the task is refused; and
 * `RecordError`, recording nothing, if `options.by` is not an approver or the
 * repository has no `main`. Records nothing for a task it lets through.
 */
export async function checkTask(plane: CheckPlane, task: TaskFile, options: CheckOptions): Promise<CheckedTask> {
	if (!plane.approvers.has(options.by)) throw new RecordError(`${options.by} is not an approver: a task is recorded under an approver's roster handle`);
	const refuse = (code: TaskRefusalCode, message: string): TaskRefused => refuseTask(plane.log, task, code, message);
	if (task.acceptance.length === 0) throw refuse("no_criteria", "a task needs at least one acceptance criterion (L-0019 §1)");
	const kind = options.taxonomy.kinds.get(task.kind);
	if (!kind) throw refuse("undeclared_kind", `${task.kind} is not a kind declared in tasks/taxonomy.toml (L-0009 §1)`);
	const lane = options.lanes.get(task.lane);
	if (!lane?.open) throw refuse("no_lane", `${task.lane} has no open charter in lanes/ (L-0008 §3)`);
	const numbers = options.criteria.get(task.lane) ?? [];
	const unknown = task.serves.filter(number => !numbers.includes(number));
	if (unknown.length > 0) throw refuse("unknown_criterion", `${task.lane}'s charter has no success criterion ${unknown.join(", ")}: serves names the lane's numbered criteria`);
	if (used(plane.log, task.id)) throw refuseReused(plane.log, task);
	if (!options.models.has(task.model)) throw refuse("unknown_model", `${task.model} is not a model in the price policy`);
	if (new HaltState(plane.log, plane.approvers).refresh().covers({ lane: task.lane, repo: options.repo })) throw refuse("halted", `a halt covers lane ${task.lane} or ${options.repo}`);
	const now = options.now ?? new Date();
	if (!windowOpen(lane.window, now)) throw refuse("lane_window", `${task.lane}'s wall-clock window ${closing(lane.window)} (L-0027 §1)`);
	if (!windowOpen(options.factory.window, now)) throw refuse("factory_window", `the factory's wall-clock window ${closing(options.factory.window)} (L-0027 §1)`);
	const ledger = Ledger.fromLog(plane.log);
	const wanted = taskBudget(task);
	if (!fits(wanted, lane.budget, ledger.spent({ lane: task.lane }))) throw refuse("lane_budget", `the task's budget doesn't fit what remains of ${task.lane}'s (L-0027 §3)`);
	if (!fits(wanted, options.factory.budget, ledger.spent("factory"))) throw refuse("factory_budget", "the task's budget doesn't fit what remains of the factory's (L-0027 §3)");
	if (!(await plane.scanner.text(task.source))) throw refuse("secret", "the scanner found a secret or personal data in the task file (L-0038)");
	const clone = await plane.clone(options.repo);
	const main = await clone.fetchBranch("main", `refs/sf/remote-main/${task.id}`);
	if (main === undefined) throw new RecordError(`${options.repo} has no main branch`);
	const base = task.base === "main" ? main : task.base;
	if (!(await clone.isAncestor(base, main).catch(() => false))) throw refuse("base_not_on_main", `${base} is not on ${options.repo}'s main`);
	return { task, by: options.by, repo: options.repo, kind, base };
}

/**
 * Records a checked task as `task.recorded`, under the operator's roster handle: the
 * person's words, the criteria and instructions, the lane criteria it serves, with the
 * resolved base, model, budget and `deadline_minutes`, the minutes its sessions may run
 * (decision 0007 §2, §3). Checks the id again in the same transaction as the append,
 * since another command may have
 * recorded it since the task was checked, and throws `TaskRefused` after recording
 * `task.refused` if so.
 */
export function recordTask(log: EventLog, checked: CheckedTask): void {
	const { task, repo, kind, base } = checked;
	const recorded = log.appendIf(
		{
			type: "task.recorded",
			actor: checked.by,
			task: task.id,
			lane: task.lane,
			payload: {
				repo,
				kind: kind.name,
				base,
				model: task.model,
				budget: { money_usd: task.budget.moneyUsd, tokens: task.budget.tokens },
				deadline_minutes: task.deadlineMinutes,
				acceptance: [...task.acceptance],
				serves: [...task.serves],
				instructions: task.instructions,
			},
		},
		current => !used(current, task.id),
	);
	if (recorded === undefined) throw refuseReused(log, task);
}

/** Checks a task and records it: what `bun src/orchestrator/cli.ts record` does. */
export async function record(plane: CheckPlane, task: TaskFile, options: CheckOptions): Promise<CheckedTask> {
	const checked = await checkTask(plane, task, options);
	recordTask(plane.log, checked);
	return checked;
}

/** What the control plane reads from this checkout to check and run tasks. */
export interface Policies {
	readonly plane: CheckPlane;
	readonly taxonomy: Taxonomy;
	readonly lanes: ReadonlyMap<string, LaneCharter>;
	readonly criteria: ReadonlyMap<string, readonly number[]>;
	readonly factory: CheckOptions["factory"];
	readonly models: ReadonlySet<string>;
}

/**
 * What checking a task, or running one, reads, from this checkout and the state
 * directory: the roster, the taxonomy, the charters, the factory's budget and window, the
 * price policy, the pinned scanner, and the control plane's clones under `<state>/clones`.
 */
export async function loadPolicies(log: EventLog): Promise<Policies> {
	const [approvers, taxonomy, lanes, criteria, budget, window, policy, scanner] = await Promise.all([
		loadApprovers(),
		loadTaxonomy(),
		loadLaneCharters(),
		loadCriterionNumbers(),
		loadFactoryBudget(),
		loadFactoryWindow(),
		loadPricePolicy(),
		betterleaks(),
	]);
	const clone = (name: string): Promise<ControlClone> => ControlClone.open(join(STATE_DIR, "clones", `${name}.git`), `https://github.com/${name}.git`);
	return { plane: { log, approvers, scanner, clone }, taxonomy, lanes, criteria, factory: { budget, window }, models: new Set(policy.models.keys()) };
}

/** What checking a task reads (`loadPolicies`), with the operator and the repository. */
export async function loadChecks(log: EventLog, by: string, repo: string): Promise<{ readonly plane: CheckPlane; readonly options: CheckOptions }> {
	const { plane, ...policies } = await loadPolicies(log);
	return { plane, options: { by, repo, ...policies } };
}

/** Records a refusal of the task, with its code only, and returns it to throw. */
function refuseTask(log: EventLog, task: TaskFile, code: TaskRefusalCode, message: string): TaskRefused {
	log.append({ type: "task.refused", actor: "control-plane", task: task.id, lane: task.lane, payload: { code } });
	return new TaskRefused(code, message);
}

/**
 * Whether a task id was used: any event of the task's but a refusal (L-0019 §4). Reads
 * only the task's events, through the log's index, and stops at the first that counts:
 * `recordTask` runs it holding the log's write lock.
 */
function used(log: EventLog, taskId: string): boolean {
	for (const event of log.readTask(taskId)) if (event.type !== "task.refused") return true;
	return false;
}

/** Records the refusal of a task whose id was used before, and returns it to throw (L-0019 §4). */
function refuseReused(log: EventLog, task: TaskFile): TaskRefused {
	return refuseTask(log, task, "reused_id", `task ${task.id} has been recorded before: a task id is used once (L-0019 §4)`);
}

/** Whether a window is known and has not closed at `now`. */
export function windowOpen(window: Window | undefined, now: Date): boolean {
	return window !== undefined && now.getTime() < windowEnd(window).getTime();
}

function closing(window: Window | undefined): string {
	return window === undefined ? "isn't given as a start date and a number of weeks" : `closed on ${windowEnd(window).toISOString().slice(0, 10)}`;
}

/** Whether `wanted` fits in what remains of `budget` after `spent`, in money and in tokens. */
function fits(wanted: Amount, budget: Amount, spent: Amount): boolean {
	return wanted.nanoUsd <= budget.nanoUsd - spent.nanoUsd && wanted.tokens <= budget.tokens - spent.tokens;
}
