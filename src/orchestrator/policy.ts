import { join } from "node:path";
import { isRecord } from "../util/guards";

/**
 * The orchestrator's limits, from the protected `policy/orchestrator.toml` (decision 0007
 * §3): how many sessions run at a time, and how many of them in one lane. Read once, when
 * the orchestrator starts; a file that doesn't give both as whole numbers from 1, with the
 * lane's at most the total, stops it from starting.
 */

export const ORCHESTRATOR_POLICY_PATH = join(import.meta.dir, "../../policy/orchestrator.toml");

export interface OrchestratorLimits {
	/** Sessions at a time, verifier sessions included. */
	readonly sessions: number;
	/** Sessions at a time in one lane. */
	readonly sessionsPerLane: number;
}

export class OrchestratorPolicyError extends Error {
	override readonly name = "OrchestratorPolicyError";
}

const KEYS = ["sessions", "sessions_per_lane"];

/** Reads the limits from the policy file's text, reporting every problem at once. */
export function parseOrchestratorPolicy(text: string, path = ORCHESTRATOR_POLICY_PATH): OrchestratorLimits {
	let root: unknown;
	try {
		root = Bun.TOML.parse(text);
	} catch (error) {
		throw new OrchestratorPolicyError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(root)) throw new OrchestratorPolicyError(`${path}: not a TOML table`);
	const problems = Object.keys(root)
		.filter(key => !KEYS.includes(key))
		.map(key => `unknown key: ${key}`);
	const whole = (key: string): number => {
		const value = root[key];
		if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
		problems.push(`${key} must be a whole number from 1`);
		return 0;
	};
	const sessions = whole("sessions");
	const sessionsPerLane = whole("sessions_per_lane");
	if (sessions > 0 && sessionsPerLane > sessions) problems.push("sessions_per_lane must be at most sessions");
	if (problems.length > 0) throw new OrchestratorPolicyError(`${path}:\n- ${problems.join("\n- ")}`);
	return { sessions, sessionsPerLane };
}

export async function loadOrchestratorPolicy(path = ORCHESTRATOR_POLICY_PATH): Promise<OrchestratorLimits> {
	return parseOrchestratorPolicy(await Bun.file(path).text(), path);
}
