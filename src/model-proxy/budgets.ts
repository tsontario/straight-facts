import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../util/guards";
import type { Amount } from "./policy";

/**
 * The money and token budgets the model proxy enforces (L-0027): the factory's,
 * from `lanes/factory-budget.yml`, and each lane's, from its charter's front
 * matter in `lanes/*.md`. Both files are protected core. The same front matter
 * says whether a lane is open, which a task's lane must be (L-0008 §3), and both
 * files give a wall-clock window (L-0027 §1), within which a task is recorded.
 */

export const LANES_DIR = join(import.meta.dir, "../../lanes");
const NANO_PER_USD = 1_000_000_000;

export class BudgetError extends Error {
	override readonly name = "BudgetError";
}

export async function loadFactoryBudget(lanesDir: string = LANES_DIR): Promise<Amount> {
	const path = join(lanesDir, "factory-budget.yml");
	return budgetFrom(Bun.YAML.parse(await Bun.file(path).text()), path);
}

/**
 * A wall-clock window (L-0027 §1): from the start of `start`'s day, in UTC, for
 * `weeks` weeks. It closes at the start of the day `weeks` weeks later.
 */
export interface Window {
	readonly start: Date;
	readonly weeks: number;
}

/** When a window closes. */
export function windowEnd(window: Window): Date {
	return new Date(window.start.getTime() + window.weeks * 7 * 86_400_000);
}

/**
 * The factory's window: `window_start` plus `wall_clock_weeks`. Undefined when either
 * is missing or malformed, so the window can't be shown to be open.
 */
export async function loadFactoryWindow(lanesDir: string = LANES_DIR): Promise<Window | undefined> {
	const file: unknown = Bun.YAML.parse(await Bun.file(join(lanesDir, "factory-budget.yml")).text());
	return isRecord(file) ? windowFrom(file.window_start, file.wall_clock_weeks) : undefined;
}

/** What a lane's charter front matter says that the control plane acts on. */
export interface LaneCharter {
	/** Whether its `status` is `open`; any other status counts as closed. */
	readonly open: boolean;
	/** Its `priority`, a whole number from 1, the highest: the orchestrator starts a higher-priority lane's tasks first (decision 0007 §3). */
	readonly priority: number;
	readonly budget: Amount;
	/**
	 * `opened` plus `budget.wall_clock_weeks`. Undefined when either is missing or
	 * malformed, as `opened` is in a draft charter, so the window can't be shown to be open.
	 */
	readonly window: Window | undefined;
}

/** Every lane's charter, by lane id. */
export async function loadLaneCharters(lanesDir: string = LANES_DIR): Promise<ReadonlyMap<string, LaneCharter>> {
	const charters = new Map<string, LaneCharter>();
	for (const name of (await readdir(lanesDir)).filter(file => file.endsWith(".md") && file !== "README.md").sort()) {
		const path = join(lanesDir, name);
		const match = /^---\n([\s\S]*?)\n---\n/.exec(await Bun.file(path).text());
		if (!match?.[1]) throw new BudgetError(`${path}: no front matter`);
		const front: unknown = Bun.YAML.parse(match[1]);
		if (!isRecord(front) || typeof front.id !== "string") throw new BudgetError(`${path}: front matter needs an id`);
		if (charters.has(front.id)) throw new BudgetError(`${path}: lane ${front.id} is declared twice`);
		const window = windowFrom(front.opened, isRecord(front.budget) ? front.budget.wall_clock_weeks : undefined);
		if (typeof front.priority !== "number" || !Number.isSafeInteger(front.priority) || front.priority < 1) throw new BudgetError(`${path}: priority must be a whole number from 1`);
		charters.set(front.id, { open: front.status === "open", priority: front.priority, budget: budgetFrom(front.budget, path), window });
	}
	return charters;
}

/** Every lane's budget, by lane id. */
export async function loadLaneBudgets(lanesDir: string = LANES_DIR): Promise<ReadonlyMap<string, Amount>> {
	return new Map([...(await loadLaneCharters(lanesDir))].map(([id, charter]) => [id, charter.budget]));
}

function budgetFrom(value: unknown, path: string): Amount {
	const usd = isRecord(value) ? value.money_usd : undefined;
	const tokens = isRecord(value) ? value.tokens : undefined;
	if (typeof usd !== "number" || !(usd >= 0) || typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 0) {
		throw new BudgetError(`${path}: a budget needs money_usd and a whole number of tokens`);
	}
	return { nanoUsd: Math.round(usd * NANO_PER_USD), tokens };
}

/** A window from a `YYYY-MM-DD` date that exists and a positive number of weeks; otherwise undefined. */
function windowFrom(start: unknown, weeks: unknown): Window | undefined {
	if (typeof start !== "string" || typeof weeks !== "number" || !Number.isFinite(weeks) || weeks <= 0) return undefined;
	const date = new Date(`${start}T00:00:00Z`);
	// Only a date written back exactly as given: a day that doesn't exist, such as
	// 2026-02-30, rolls over, and any other form, such as 2026-1-5, isn't YYYY-MM-DD.
	return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== start ? undefined : { start: date, weeks };
}
