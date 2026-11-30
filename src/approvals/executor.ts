import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { FACTORY_BOT } from "../control-plane/identity";
import { NPM_ENDPOINT, endpointUrl } from "../gateway/endpoints";
import { HaltState } from "../halt/halt";
import { actionLine, channelState, rosterHandle, standingRefusals, type RequestRecord } from "./channel";
import type { IssueApi } from "./issues";
import { parseReply, unexpired } from "./replies";
import { actionJson, describeAction, type ReservedAction } from "./requests";

/**
 * Carries out a task's approved reserved actions (decision 0002 §5), in the process that
 * runs the task's session, since only it holds the task's budget and gateway.
 *
 * The event log says what was approved, but anything that can write the log could write
 * that (decision 0002 §7). So before acting, the executor asks GitHub itself:
 *
 * - the approving comment exists, by a person on the roster, the same one the log names,
 *   and it still says `/approve until` the same date;
 * - it is on the request's issue, which the factory's App opened, and whose action line
 *   names the same request and the same action as the log.
 *
 * Then, unless the approval has expired, a halt covers the task, or a refusal of the same
 * thing still stands, it carries the action out once, records `reserved.taken` citing the
 * approval, and tells the agent. Only a request's first record and first outcome count, so
 * a request replayed in the log is never carried out again; a replayed comment fails the
 * action-line check, which names the request. An approval GitHub doesn't bear out is
 * looked at again later, less and less often.
 */

const FIRST_DOUBT_MS = 15_000;
const MAX_DOUBT_MS = 60 * 60_000;

export interface ExecutorContext {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly issues: IssueApi;
	readonly task: { readonly taskId: string; readonly laneId: string; readonly repo: string };
	/** Carries the action out on the task's budget or gateway. */
	readonly apply: (action: ReservedAction) => Promise<void>;
	/** Tells the agent, in its session. */
	readonly notify: (message: string) => Promise<void>;
	readonly now?: () => Date;
}

export class ApprovalExecutor {
	readonly #context: ExecutorContext;
	/** Requests whose outcome the agent has been told, in this session. */
	readonly #told = new Set<string>();
	/** Approvals GitHub didn't bear out, and when to look again: each miss doubles the wait. */
	readonly #doubted = new Map<string, { misses: number; next: number }>();
	#running: Promise<void> = Promise.resolve();

	constructor(context: ExecutorContext) {
		this.#context = context;
	}

	/** Acts on what has been decided since the last poll. One poll runs at a time. */
	poll(): Promise<void> {
		const run = this.#running.then(() => this.#poll());
		this.#running = run.catch(() => {});
		return run;
	}

	async #poll(): Promise<void> {
		const { log, approvers, task } = this.#context;
		const now = this.#context.now?.() ?? new Date();
		const record = (type: string, request: RequestRecord, payload: Readonly<Record<string, JsonValue>>): void => {
			log.append({ type, actor: "control-plane", task: task.taskId, lane: task.laneId, payload: { request: request.request, ...payload } });
		};
		const state = channelState(log, approvers);
		for (const request of state.requests.values()) {
			if (request.task !== task.taskId || this.#told.has(request.request)) continue;
			const decision = request.decision;
			if (request.outcome !== undefined) {
				this.#told.add(request.request);
				continue;
			}
			if (decision?.kind === "refused") {
				this.#told.add(request.request);
				await this.#context.notify(`Your request to ${describeAction(request.action)} (approvals issue #${request.issue}) was refused by ${decision.approver}. The refusal binds: don't do it another way, and a new request for it must give a new reason.`);
				continue;
			}
			if (decision?.kind !== "granted") continue;
			if (!unexpired(decision.until, now)) {
				record("reserved.failed", request, { code: "expired" });
				this.#told.add(request.request);
				await this.#context.notify(`The approval of your request on approvals issue #${request.issue} expired before it could be carried out.`);
				continue;
			}
			if (new HaltState(log, approvers).refresh().covers({ lane: task.laneId, repo: task.repo })) continue;
			// A refusal of the same thing still standing binds, whenever it came (L-0006 §4).
			if (standingRefusals(state, request.key).some(other => other.request !== request.request)) continue;
			const doubt = this.#doubted.get(request.request);
			if (doubt && Date.now() < doubt.next) continue;
			if (!(await this.#confirmed(request, decision, now))) {
				const misses = (doubt?.misses ?? 0) + 1;
				this.#doubted.set(request.request, { misses, next: Date.now() + Math.min(MAX_DOUBT_MS, FIRST_DOUBT_MS * 2 ** misses) });
				continue;
			}
			try {
				await this.#context.apply(request.action);
			} catch {
				record("reserved.failed", request, { code: "failed" });
				this.#told.add(request.request);
				await this.#context.notify(`Your approved request on approvals issue #${request.issue} could not be carried out.`);
				continue;
			}
			record("reserved.taken", request, { comment: decision.comment, approver: decision.approver, action: actionJson(request.action) });
			this.#told.add(request.request);
			await this.#context.notify(`Approved by ${decision.approver} and done: ${describeAction(request.action)}.${howToUse(request.action)}`);
		}
	}

	/** Whether GitHub bears out the approval the log records. */
	async #confirmed(request: RequestRecord, decision: { readonly approver: string; readonly comment: number; readonly until: string }, now: Date): Promise<boolean> {
		const { issues, approvers } = this.#context;
		const comment = await issues.comment(decision.comment);
		if (!comment || !comment.byUser || comment.issue !== request.issue || rosterHandle(approvers, comment.author) !== decision.approver) return false;
		const reply = parseReply(comment.body, now);
		if (reply?.command !== "approve" || reply.until !== decision.until) return false;
		const issue = await issues.issue(request.issue);
		return issue !== undefined && issue.author === `@${FACTORY_BOT.name}` && issue.body.split("\n").some(line => line.trim() === `\`${actionLine(request.request, request.action)}\``);
	}
}

/**
 * What the agent needs, beyond the action being done, to use it. A sandbox's environment
 * is fixed when it starts, so a widening that adds the npm endpoint leaves bun and npm
 * pointed where they were; the agent has to name the endpoint itself.
 */
function howToUse(action: ReservedAction): string {
	if (action.kind !== "network_widen" || !action.readOnly.includes(NPM_ENDPOINT.host)) return "";
	const registry = `${endpointUrl(NPM_ENDPOINT)}/`;
	return ` The npm registry's read-only endpoint is ${registry}. Your sandbox's environment was set when it started, so unless your task's profile listed the registry then, bun and npm don't use the endpoint: for the rest of this session pass \`--registry ${registry}\` to bun install, or set BUN_CONFIG_REGISTRY=${registry} (npm_config_registry for npm).`;
}
