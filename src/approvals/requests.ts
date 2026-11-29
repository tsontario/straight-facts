import type { JsonValue } from "../event-log/canonical-json";
import { GatewayConfigError, parseGatewayConfig } from "../gateway/config";
import { isRecord } from "../util/guards";

/**
 * What an agent may ask an approver for (decision 0002 §5, L-0006): a reserved action,
 * named exactly, with the decision, options, recommendation and evidence an interruption
 * must carry (L-0032 §3). The control plane carries the action out only once an approver
 * has approved that request, before the expiry the approval names.
 */

/** Raising the task's own budget: spending beyond what was approved (L-0006 §1.3). */
export interface BudgetRaise {
	readonly kind: "budget_raise";
	readonly moneyUsd: number;
	readonly tokens: number;
}

/** Reaching hosts beyond the task kind's network profile: widening access (L-0006 §1.2, L-0024 §5). */
export interface NetworkWiden {
	readonly kind: "network_widen";
	readonly hosts: readonly string[];
	readonly methods: readonly string[];
	readonly readOnly: readonly string[];
}

export type ReservedAction = BudgetRaise | NetworkWiden;

export interface ApprovalRequest {
	/** The decision the approver is asked to make. */
	readonly decision: string;
	readonly options: readonly string[];
	readonly recommendation: string;
	readonly evidence: string;
	readonly action: ReservedAction;
}

export class RequestError extends Error {
	override readonly name = "RequestError";
}

const LIMITS = { decision: 500, option: 300, options: 6, recommendation: 1_000, evidence: 10_000, list: 20, entry: 253 } as const;
const MAX_RAISE_USD = 1_000;
const MAX_RAISE_TOKENS = 1_000_000_000;
/** Control characters other than tab and line feed. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;

/** Checks an agent's `request_approval` arguments, which come from the model; throws `RequestError`. */
export function parseRequest(args: unknown): ApprovalRequest {
	if (!isRecord(args)) throw new RequestError("request_approval takes an object");
	const text = (field: string, limit: number): string => {
		const value = args[field];
		if (typeof value !== "string" || value.trim() === "" || value.length > limit || CONTROL.test(value)) {
			throw new RequestError(`${field} must be text of 1 to ${limit} characters, with no control characters but tabs and line breaks`);
		}
		return value;
	};
	const options = args.options;
	if (!Array.isArray(options) || options.length < 2 || options.length > LIMITS.options) throw new RequestError(`options must list 2 to ${LIMITS.options} choices`);
	return {
		decision: text("decision", LIMITS.decision),
		options: options.map((option, index) => {
			if (typeof option !== "string" || option.trim() === "" || option.length > LIMITS.option || CONTROL.test(option)) {
				throw new RequestError(`option ${index + 1} must be text of 1 to ${LIMITS.option} characters`);
			}
			return option;
		}),
		recommendation: text("recommendation", LIMITS.recommendation),
		evidence: text("evidence", LIMITS.evidence),
		action: parseAction(args.action),
	};
}

export function parseAction(value: unknown): ReservedAction {
	if (!isRecord(value)) throw new RequestError("action must be an object with a kind");
	if (value.kind === "budget_raise") {
		const { money_usd: moneyUsd, tokens } = value;
		if (typeof moneyUsd !== "number" || !Number.isFinite(moneyUsd) || moneyUsd < 0 || moneyUsd > MAX_RAISE_USD) {
			throw new RequestError(`a budget raise's money_usd must be from 0 to ${MAX_RAISE_USD}`);
		}
		if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 0 || tokens > MAX_RAISE_TOKENS) {
			throw new RequestError(`a budget raise's tokens must be a whole number from 0 to ${MAX_RAISE_TOKENS}`);
		}
		if (moneyUsd === 0 && tokens === 0) throw new RequestError("a budget raise must raise something");
		return { kind: "budget_raise", moneyUsd, tokens };
	}
	if (value.kind === "network_widen") {
		const list = (field: string): string[] => {
			const entries = value[field] ?? [];
			if (!Array.isArray(entries) || entries.length > LIMITS.list) throw new RequestError(`${field} must list at most ${LIMITS.list} entries`);
			return entries.map(entry => {
				if (typeof entry === "string" && entry.includes("*")) throw new RequestError(`${field} holds a wildcard; name each host`);
				if (typeof entry !== "string" || !/^[A-Za-z0-9.*-]{1,253}$/.test(entry)) throw new RequestError(`${field} holds an entry that is not a host name or method`);
				return entry;
			});
		};
		const widen: NetworkWiden = { kind: "network_widen", hosts: list("hosts"), methods: list("methods"), readOnly: list("read_only") };
		if (widen.hosts.length + widen.readOnly.length === 0) throw new RequestError("a network widening must name at least one host");
		// What the gateway would refuse to load can't be approved.
		const profile = { name: "request", hosts: widen.hosts, methods: widen.methods, readOnly: widen.readOnly };
		try {
			parseGatewayConfig(JSON.stringify({ task: "request", lane: "request", repo: "request/request", profile }));
		} catch (error) {
			if (error instanceof GatewayConfigError) throw new RequestError(error.message.replace(/^profile\./, ""));
			throw error;
		}
		return widen;
	}
	throw new RequestError('action.kind must be "budget_raise" or "network_widen"');
}

/** An action as the event log records it, in its own field names. */
export function actionJson(action: ReservedAction): JsonValue {
	return action.kind === "budget_raise"
		? { kind: action.kind, money_usd: action.moneyUsd, tokens: action.tokens }
		: { kind: action.kind, hosts: [...action.hosts], methods: [...action.methods], read_only: [...action.readOnly] };
}

/** Requests are equivalent when they ask for the same kind of action for the same task (L-0006 §4). */
export function equivalenceKey(task: string, action: ReservedAction): string {
	return `${task}:${action.kind}`;
}

/**
 * The action in plain words, for an issue's title and the agent's messages. Says what the
 * gateway will do: a host is reachable over HTTPS with any method, and over plain HTTP with
 * the methods the task allows, which hold for every host it may reach.
 */
export function describeAction(action: ReservedAction): string {
	if (action.kind === "budget_raise") return `raise the task's budget by $${action.moneyUsd} and ${action.tokens} tokens`;
	const parts = [
		action.hosts.length > 0 ? `reach ${action.hosts.join(", ")} (HTTPS with any method, plain HTTP with its allowed methods)` : undefined,
		action.methods.length > 0 ? `use ${action.methods.join(", ")} over plain HTTP with every host it may reach` : undefined,
		action.readOnly.length > 0 ? `read ${action.readOnly.join(", ")} through the gateway's read-only endpoints (GET and HEAD only)` : undefined,
	].filter(part => part !== undefined);
	return `let the task ${parts.join(", ")}`;
}
