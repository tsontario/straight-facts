import { join } from "node:path";
import type { Amount } from "../model-proxy/policy";
import { isRecord } from "../util/guards";

/**
 * The independent verifier's policy, from the protected `tasks/verifier.toml` (decision
 * 0007 §4, L-0020 §3): its instructions, the models it may use in order, its runtime and
 * auth, its budget, session minutes and run minutes per verification, and the limits of
 * each run. Read once, when the orchestrator starts; a file with a missing, unknown or
 * out-of-range key stops it from starting, with every problem reported at once.
 */

export const VERIFIER_POLICY_PATH = join(import.meta.dir, "../../tasks/verifier.toml");

export interface VerifierPolicy {
	/** The verifier's instructions. */
	readonly instructions: string;
	/** Ordered; the verifier takes the first that differs from the doer's model. */
	readonly models: readonly string[];
	readonly runtime: "omp";
	readonly auth: "api_key";
	/** Money and tokens, per verification. */
	readonly budget: Amount;
	/** Session minutes per verification; they run while the session waits on its runs. */
	readonly sessionMinutes: number;
	/** Run minutes per verification: the summed wall time of its run sandboxes. */
	readonly runMinutes: number;
	/** Each run's limits: its minutes, the output kept (the last `outputBytes`), and runs at once per verification. */
	readonly run: { readonly minutes: number; readonly outputBytes: number; readonly atOnce: 1 };
}

export class VerifierPolicyError extends Error {
	override readonly name = "VerifierPolicyError";
}

const NANO_PER_USD = 1_000_000_000;
const KEYS = ["models", "runtime", "auth", "instructions", "budget", "runs"];
const BUDGET_KEYS = ["money_usd", "tokens", "session_minutes", "run_minutes"];
const RUNS_KEYS = ["minutes", "output_bytes", "at_once"];

/**
 * Reads the policy from the file's text, reporting every problem at once. `models` is the
 * price policy's model ids: the verifier may use only a model the model proxy can price.
 */
export function parseVerifierPolicy(text: string, models: ReadonlySet<string>, path = VERIFIER_POLICY_PATH): VerifierPolicy {
	let root: unknown;
	try {
		root = Bun.TOML.parse(text);
	} catch (error) {
		throw new VerifierPolicyError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(root)) throw new VerifierPolicyError(`${path}: not a TOML table`);
	const problems: string[] = [];
	const keys = (table: Record<string, unknown>, allowed: readonly string[], prefix: string): void => {
		for (const key of Object.keys(table)) if (!allowed.includes(key)) problems.push(`unknown key: ${prefix}${key}`);
		for (const key of allowed) if (!(key in table)) problems.push(`missing key: ${prefix}${key}`);
	};
	const table = (key: string, allowed: readonly string[]): Record<string, unknown> => {
		const value = root[key];
		if (value === undefined) return {};
		if (!isRecord(value)) {
			problems.push(`${key} must be a table`);
			return {};
		}
		keys(value, allowed, `${key}.`);
		return value;
	};
	keys(root, KEYS, "");
	const budget = table("budget", BUDGET_KEYS);
	const runs = table("runs", RUNS_KEYS);

	const modelList = root.models;
	let ordered: string[] = [];
	if (modelList !== undefined) {
		if (!Array.isArray(modelList) || modelList.length === 0 || !modelList.every((model): model is string => typeof model === "string")) {
			problems.push("models must be a non-empty list of model ids");
		} else {
			ordered = modelList;
			if (new Set(ordered).size !== ordered.length) problems.push("models must not list a model twice");
			for (const model of ordered) if (!models.has(model)) problems.push(`models: ${JSON.stringify(model)} is not in policy/models.toml`);
		}
	}
	if (root.runtime !== undefined && root.runtime !== "omp") {
		problems.push(`runtime must be "omp": a verifier on Claude Code isn't built until decision 0006 step 3`);
	}
	if (root.auth !== undefined && root.auth !== "api_key") {
		problems.push(`auth must be "api_key": plan auth isn't built until decision 0006 step 4`);
	}
	let instructions = "";
	if (typeof root.instructions === "string" && root.instructions.trim().length > 0) instructions = root.instructions;
	else if (root.instructions !== undefined) problems.push("instructions must be a non-empty string");

	const positive = (record: Record<string, unknown>, key: string, name: string): number => {
		const value = record[key];
		if (value === undefined) return 0;
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
		problems.push(`${name} must be a positive number`);
		return 0;
	};
	const whole = (record: Record<string, unknown>, key: string, name: string): number => {
		const value = record[key];
		if (value === undefined) return 0;
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
		problems.push(`${name} must be a whole number from 1`);
		return 0;
	};
	const moneyUsd = positive(budget, "money_usd", "budget.money_usd");
	const tokens = whole(budget, "tokens", "budget.tokens");
	const sessionMinutes = positive(budget, "session_minutes", "budget.session_minutes");
	const runMinutes = positive(budget, "run_minutes", "budget.run_minutes");
	const runLimit = positive(runs, "minutes", "runs.minutes");
	const outputBytes = whole(runs, "output_bytes", "runs.output_bytes");
	if (runs.at_once !== undefined && runs.at_once !== 1) problems.push("runs.at_once must be 1: the control plane runs one run at a time per verification");
	if (sessionMinutes > 0 && runMinutes > 0 && sessionMinutes <= runMinutes) {
		problems.push("budget.session_minutes must be greater than budget.run_minutes: the session's minutes run while it waits on its runs");
	}
	if (runLimit > 0 && runMinutes > 0 && runLimit > runMinutes) problems.push("runs.minutes must be at most budget.run_minutes");

	if (problems.length > 0) throw new VerifierPolicyError(`${path}:\n- ${problems.join("\n- ")}`);
	return {
		instructions,
		models: ordered,
		runtime: "omp",
		auth: "api_key",
		budget: { nanoUsd: Math.round(moneyUsd * NANO_PER_USD), tokens },
		sessionMinutes,
		runMinutes,
		run: { minutes: runLimit, outputBytes, atOnce: 1 },
	};
}

export async function loadVerifierPolicy(models: ReadonlySet<string>, path = VERIFIER_POLICY_PATH): Promise<VerifierPolicy> {
	return parseVerifierPolicy(await Bun.file(path).text(), models, path);
}

/** The verifier's model: the first of the policy's models that differs from the doer's, or undefined if none does. */
export function verifierModel(policy: Pick<VerifierPolicy, "models">, doerModel: string): string | undefined {
	return policy.models.find(model => model !== doerModel);
}
