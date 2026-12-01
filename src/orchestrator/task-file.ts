import type { Amount } from "../model-proxy/policy";
import { isRecord } from "../util/guards";
import { ID_PATTERN } from "../util/ids";

/**
 * The task file (decision 0007 §2): what an approver writes to record a task, with
 * `bun src/orchestrator/cli.ts record`. It is TOML; any other key is refused, and
 * `[budget]` comes last, since TOML puts every key after a table's header in that table:
 *
 *   id = "t-docs-0001"          # a task id, used once: at most 50 characters, no "--"
 *   lane = "lane-0002"           # a lane with an open charter in lanes/
 *   kind = "docs"                # a kind declared in tasks/taxonomy.toml
 *   base = "main"                # "main", resolved when the task is recorded, or a commit on main
 *   model = "<model id>"         # a model in the price policy
 *   deadline_minutes = 60        # the minutes its sessions may run: at most 24 days
 *   acceptance = [               # at least one, each checkable (L-0019)
 *     "docs/x.md explains ...",
 *   ]
 *   serves = [2, 4]              # optional: the numbers of the lane's success criteria it serves
 *   instructions = """
 *   What to do, for the agent.
 *   """
 *   [budget]
 *   money_usd = 25.0
 *   tokens = 2000000
 *
 * A task id is at most 50 characters and has no `--`: a verifier's session is
 * `<task>--v<n>` and its run sandboxes `<task>--v<n>--r<m>` (decision 0007 §4), so
 * neither is ever a task's id, and each fits the 63 characters of `ID_PATTERN`, from
 * which Docker names and labels are built.
 *
 * The budget must cover the most one model call could cost, which the model proxy
 * reserves before each call; it refuses a call the task's budget can't cover. That is
 * the call's `max_tokens` at the model's output rate, plus its counted input with a 10%
 * margin at the highest input rate. `max_tokens` is omp's choice, not the price policy's,
 * so no minimum is checked before the run: in the tests omp asked for 128,000 tokens a
 * call, a reservation of 130,200 tokens and $5.16 for a model whose output costs $40 per
 * million, with 2,000 input tokens counted. A real session counts more input than that.
 */

/** A task as its file states it. */
export interface TaskFile {
	readonly id: string;
	readonly lane: string;
	readonly kind: string;
	/** `main`, or a commit on main. */
	readonly base: string;
	readonly model: string;
	readonly deadlineMinutes: number;
	readonly budget: { readonly moneyUsd: number; readonly tokens: number };
	/** Empty when the file gives none, which `checkTask` refuses. */
	readonly acceptance: readonly string[];
	/**
	 * The numbers of the lane's success criteria the task serves, in its charter's
	 * numbering; empty when the file gives none, and the task is upkeep. `checkTask`
	 * refuses a number the charter doesn't have.
	 */
	readonly serves: readonly number[];
	readonly instructions: string;
	/** The file's text, for the scanner. */
	readonly source: string;
}

export class TaskFileError extends Error {
	override readonly name = "TaskFileError";
	constructor(readonly problems: readonly string[]) {
		super(`invalid task file:\n- ${problems.join("\n- ")}`);
	}
}

/** The longest task id: a verifier's run sandbox, `<task>--v<n>--r<m>`, must still fit `ID_PATTERN`'s 63. */
export const MAX_TASK_ID = 50;
const TASK_KEYS = ["id", "lane", "kind", "base", "model", "deadline_minutes", "budget", "acceptance", "serves", "instructions"];
const BUDGET_KEYS = ["money_usd", "tokens"];
const SHA = /^[0-9a-f]{40}$/;
/** The launcher refuses a deadline more than 24 days away. */
const MAX_DEADLINE_MINUTES = 24 * 24 * 60;
const NANO_PER_USD = 1_000_000_000;

/** Reads a task file, reporting every problem at once. */
export function parseTaskFile(source: string): TaskFile {
	let root: unknown;
	try {
		root = Bun.TOML.parse(source);
	} catch (error) {
		throw new TaskFileError([error instanceof Error ? error.message : String(error)]);
	}
	if (!isRecord(root)) throw new TaskFileError(["not a TOML table"]);
	const problems: string[] = [];
	for (const key of Object.keys(root)) if (!TASK_KEYS.includes(key)) problems.push(`unknown key: ${key}`);
	const text = (key: string): string => {
		const value = root[key];
		if (typeof value === "string" && value.trim() !== "") return value;
		problems.push(`${key} must be a non-empty string`);
		return "";
	};
	const id = text("id");
	if (id !== "" && (!ID_PATTERN.test(id) || id.length > MAX_TASK_ID)) problems.push(`id must be lowercase letters, digits and hyphens, at most ${MAX_TASK_ID}: ${JSON.stringify(id)}`);
	if (id.includes("--")) problems.push(`id must not contain "--", which only a verifier's session or run has: ${JSON.stringify(id)}`);
	const lane = text("lane");
	if (lane !== "" && !ID_PATTERN.test(lane)) problems.push(`lane is not a lane id: ${JSON.stringify(lane)}`);
	const kind = text("kind");
	const base = text("base");
	if (base !== "" && base !== "main" && !SHA.test(base)) problems.push(`base must be "main" or a full commit id: ${JSON.stringify(base)}`);
	const model = text("model");
	const instructions = text("instructions");
	const deadline = root.deadline_minutes;
	if (typeof deadline !== "number" || !Number.isInteger(deadline) || deadline < 1 || deadline > MAX_DEADLINE_MINUTES) {
		problems.push(`deadline_minutes must be a whole number of minutes from 1 to ${MAX_DEADLINE_MINUTES}`);
	}
	const budget = isRecord(root.budget) ? root.budget : undefined;
	if (!budget) problems.push("budget must be a table with money_usd and tokens");
	for (const key of Object.keys(budget ?? {})) {
		if (BUDGET_KEYS.includes(key)) continue;
		problems.push(TASK_KEYS.includes(key) ? `${key} is inside [budget]: put [budget] after every other key` : `unknown key: budget.${key}`);
	}
	const moneyUsd = budget?.money_usd;
	if (budget && (typeof moneyUsd !== "number" || !Number.isFinite(moneyUsd) || moneyUsd <= 0)) problems.push("budget.money_usd must be a positive number of US dollars");
	const tokens = budget?.tokens;
	if (budget && (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens <= 0)) problems.push("budget.tokens must be a positive whole number");
	const acceptance = root.acceptance ?? [];
	if (!Array.isArray(acceptance) || !acceptance.every(criterion => typeof criterion === "string" && criterion.trim() !== "")) {
		problems.push("acceptance must be a list of non-empty strings");
	}
	const serves = root.serves ?? [];
	if (!Array.isArray(serves) || !serves.every(number => typeof number === "number" && Number.isInteger(number) && number >= 1) || new Set(serves).size !== serves.length) {
		problems.push("serves must be a list of different whole numbers from 1: the lane's criteria the task serves");
	}
	if (problems.length > 0) throw new TaskFileError(problems);
	return {
		id,
		lane,
		kind,
		base,
		model,
		deadlineMinutes: deadline as number,
		budget: { moneyUsd: moneyUsd as number, tokens: tokens as number },
		acceptance: acceptance as string[],
		serves: serves as number[],
		instructions,
		source,
	};
}

/** The task's budget as the model proxy counts it: nano-dollars and tokens. */
export function taskBudget(task: TaskFile): Amount {
	return { nanoUsd: Math.round(task.budget.moneyUsd * NANO_PER_USD), tokens: task.budget.tokens };
}
