import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { outsideReferences } from "../changes/checks";
import type { Scanner } from "../changes/scan";
import { HaltState, liftHalt, type HaltOptions } from "../halt/halt";
import { isRecord } from "../util/guards";
import { IssueGoneError, type IssueApi, type IssueComment } from "./issues";
import { parseReply, unexpired } from "./replies";
import { actionJson, describeAction, equivalenceKey, parseAction, type ApprovalRequest, type ReservedAction } from "./requests";

/**
 * The approvals channel (decision 0002 §5). Requests, halts and other interruptions go to
 * issues in a private repository; approvers reply there; the decisions are recorded in the
 * event log, and every state here is replayed from it.
 *
 * - A request is decided only by a comment from a person on the roster (L-0004), as GitHub
 *   reports its author. `/approve until <date>` approves exactly the issue's action.
 * - A refusal binds (L-0006 §4): a later request for the same kind of action for the same
 *   task cites it, and only the approver who refused can approve it, which withdraws the
 *   refusal; or that approver replies `/withdraw` on the refused issue.
 * - A request's issue closes once it has an outcome. One that is not refused and has none
 *   when its task's session stops (`sandbox.stopped`) fails as `session_ended`, since the
 *   control plane carries an approval out only while the session runs. A refused request
 *   stays open, so its refusal can be withdrawn.
 * - A halt in force gets an issue of its own; `/lift` there lifts it (L-0005 §6).
 * - Pending interruptions are delivered once each (L-0032).
 *
 * Talking to approvers goes on during a halt: it is how a halt is reported and lifted
 * (decision 0002 §4). Carrying out an approved action does not; see `executor.ts`.
 */

/** The line in a request issue that says, exactly, what is approved. The executor checks it. */
export const ACTION_MARKER = "sf-action:";
const MAX_OPEN_REQUESTS = 5;
const TITLE_LIMIT = 200;

export interface RequestRecord {
	readonly request: string;
	readonly issue: number;
	readonly task: string;
	readonly lane: string;
	readonly key: string;
	readonly action: ReservedAction;
	/** Requests refused earlier for the same thing, which this one cites. */
	readonly cites: readonly string[];
	/** The latest decision: the approver, the comment and, for an approval, its last day. */
	decision?: { readonly kind: "granted"; readonly approver: string; readonly comment: number; readonly until: string } | { readonly kind: "refused"; readonly approver: string; readonly comment: number };
	withdrawn: boolean;
	outcome?: "taken" | "failed";
	/** Why the request failed, if its first outcome was `reserved.failed`. */
	failure?: string;
	/** The task's session stopped (`sandbox.stopped`) after this request was made, so nothing will carry it out. */
	sessionEnded: boolean;
	closed: boolean;
}

export interface ChannelState {
	readonly requests: ReadonlyMap<string, RequestRecord>;
	readonly byIssue: ReadonlyMap<number, RequestRecord>;
	/** Halt issues, by issue: the scope and the halt event they report. */
	readonly haltIssues: ReadonlyMap<number, { readonly scope: string; readonly raised: number; closed: boolean }>;
	/** The `halt.raised` events already reported. */
	readonly reportedHalts: ReadonlySet<number>;
	/** The `interruption.pending` events already delivered. */
	readonly delivered: ReadonlySet<number>;
	/** Comments already acted on: decisions, lifts, and approvals a standing refusal blocked. */
	readonly handled: ReadonlySet<number>;
}

/** Replays the channel's state from the log. Decisions count only under an approver's name. */
export function channelState(log: EventLog, approvers: ReadonlySet<string>): ChannelState {
	const requests = new Map<string, RequestRecord>();
	const byIssue = new Map<number, RequestRecord>();
	const haltIssues = new Map<number, { scope: string; raised: number; closed: boolean }>();
	const reportedHalts = new Set<number>();
	const delivered = new Set<number>();
	const handled = new Set<number>();
	const requestedAt = new Map<string, number>();
	const stoppedAt = new Map<string, number>();
	for (const event of log.read()) {
		const payload = event.payload;
		if (!isRecord(payload)) continue;
		const record = typeof payload.request === "string" ? requests.get(payload.request) : undefined;
		const comment = typeof payload.comment === "number" ? payload.comment : undefined;
		// Only a request's first record counts: a later one with the same id can't reset its decision or outcome.
		if (event.type === "approval.requested" && event.actor === "control-plane" && typeof payload.request === "string" && !requests.has(payload.request) && typeof payload.issue === "number" && event.task && event.lane) {
			let action: ReservedAction;
			try {
				action = parseAction(payload.action);
			} catch {
				continue;
			}
			const cites = Array.isArray(payload.cites) ? payload.cites.filter(cite => typeof cite === "string") : [];
			const created: RequestRecord = { request: payload.request, issue: payload.issue, task: event.task, lane: event.lane, key: equivalenceKey(event.task, action), action, cites, withdrawn: false, sessionEnded: false, closed: false };
			requestedAt.set(created.request, event.seq);
			requests.set(created.request, created);
			byIssue.set(created.issue, created);
		} else if (approvers.has(event.actor) && record && comment !== undefined) {
			handled.add(comment);
			if (event.type === "approval.granted" && typeof payload.until === "string") record.decision = { kind: "granted", approver: event.actor, comment, until: payload.until };
			else if (event.type === "approval.refused") record.decision = { kind: "refused", approver: event.actor, comment };
			else if (event.type === "approval.withdrawn") record.withdrawn = true;
		} else if (event.actor === "control-plane" && record && (event.type === "reserved.taken" || event.type === "reserved.failed")) {
			if (record.outcome === undefined) {
				record.outcome = event.type === "reserved.taken" ? "taken" : "failed";
				if (typeof payload.code === "string") record.failure = payload.code;
			}
		} else if (event.actor === "control-plane" && event.type === "sandbox.stopped" && event.task) {
			stoppedAt.set(event.task, event.seq);
		} else if (event.actor === "control-plane" && event.type === "approvals.closed" && typeof payload.issue === "number") {
			const closed = byIssue.get(payload.issue) ?? haltIssues.get(payload.issue);
			if (closed) closed.closed = true;
		} else if (event.actor === "control-plane" && event.type === "halt.reported" && typeof payload.issue === "number" && typeof payload.scope === "string" && typeof payload.raised === "number") {
			haltIssues.set(payload.issue, { scope: payload.scope, raised: payload.raised, closed: false });
			reportedHalts.add(payload.raised);
		} else if (event.actor === "control-plane" && event.type === "interruption.delivered" && typeof payload.interruption === "number") {
			delivered.add(payload.interruption);
		} else if (event.actor === "control-plane" && event.type === "approval.blocked" && comment !== undefined) {
			handled.add(comment);
		} else if (event.type === "halt.lifted" && approvers.has(event.actor) && comment !== undefined) {
			handled.add(comment);
		}
	}
	for (const record of requests.values()) record.sessionEnded = (stoppedAt.get(record.task) ?? 0) > (requestedAt.get(record.request) ?? 0);
	return { requests, byIssue, haltIssues, reportedHalts, delivered, handled };
}

/** The refusals still standing for `key`: refused, and not withdrawn. */
export function standingRefusals(state: ChannelState, key: string): RequestRecord[] {
	return [...state.requests.values()].filter(record => record.key === key && record.decision?.kind === "refused" && !record.withdrawn);
}

export interface RequestContext {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly issues: IssueApi;
	readonly scanner: Scanner;
	readonly task: { readonly taskId: string; readonly laneId: string; readonly repo: string };
}

export type RequestOutcome =
	| { readonly ok: true; readonly request: string; readonly issue: number; readonly cites: readonly number[] }
	| { readonly ok: false; readonly code: "halted" | "too_many" | "secret" | "references"; readonly detail: string };

/**
 * Asks the approvers for `request`'s action. The agent's text goes to the private issue
 * only; the log records the action, the issue and any refusals the request cites.
 */
export async function requestApproval(context: RequestContext, request: ApprovalRequest): Promise<RequestOutcome> {
	const { log, approvers, task } = context;
	const refuse = (code: "halted" | "too_many" | "secret" | "references", detail: string): RequestOutcome => {
		log.append({ type: "approval.request_refused", actor: "control-plane", task: task.taskId, lane: task.laneId, payload: { code } });
		return { ok: false, code, detail };
	};
	if (new HaltState(log, approvers).refresh().covers({ lane: task.laneId, repo: task.repo })) return refuse("halted", "a halt covers this task");
	const state = channelState(log, approvers);
	const open = [...state.requests.values()].filter(record => record.task === task.taskId && !record.closed && record.outcome === undefined);
	if (open.length >= MAX_OPEN_REQUESTS) return refuse("too_many", `a task may have at most ${MAX_OPEN_REQUESTS} approval requests open at once`);
	const text = [request.decision, ...request.options, request.recommendation, request.evidence].join("\n");
	const mentioned = outsideReferences(text, task.repo);
	if (mentioned.length > 0) return refuse("references", `a request may not mention people or reference other repositories: ${mentioned.join(", ")}`);
	if (!(await context.scanner.text(text))) return refuse("secret", "the scanner found a secret or personal data in the request");

	const id = crypto.randomUUID();
	const cited = standingRefusals(state, equivalenceKey(task.taskId, request.action));
	const issue = await context.issues.open(requestTitle(task.taskId, request.action), requestBody(id, task, request, cited));
	log.append({
		type: "approval.requested",
		actor: "control-plane",
		task: task.taskId,
		lane: task.laneId,
		payload: { request: id, issue, action: actionJson(request.action), cites: cited.map(record => record.request) },
	});
	return { ok: true, request: id, issue, cites: cited.map(record => record.issue) };
}

/** The line a request's issue carries for its action, which the executor checks before acting. */
export function actionLine(request: string, action: ReservedAction): string {
	return `${ACTION_MARKER} ${request} ${JSON.stringify(actionJson(action))}`;
}

function requestTitle(task: string, action: ReservedAction): string {
	const title = `Approval needed: ${describeAction(action)} (task ${task})`;
	return title.length > TITLE_LIMIT ? `${title.slice(0, TITLE_LIMIT - 1)}…` : title;
}

/** Text shown exactly as written, never rendered: fenced by more backticks than any run in it. */
export function verbatim(text: string): string {
	const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
	const fence = "`".repeat(longest + 1);
	return `${fence}text\n${text}\n${fence}`;
}

function requestBody(id: string, task: RequestContext["task"], request: ApprovalRequest, cited: readonly RequestRecord[]): string {
	return [
		`Task \`${task.taskId}\` in \`${task.laneId}\` asks to **${describeAction(request.action)}**.`,
		"",
		...(cited.length > 0
			? [`**Refused before:** ${cited.map(record => `#${record.issue}`).join(", ")}. Only the approver who refused can approve this, which withdraws that refusal.`, ""]
			: []),
		"Reply with `/approve until YYYY-MM-DD` to approve exactly this action until the end of that day (UTC), or `/refuse`.",
		"",
		"The rest is written by the agent, and shown as written:",
		"",
		"**Decision**",
		verbatim(request.decision),
		"",
		"**Options**",
		verbatim(request.options.map((option, index) => `${index + 1}. ${option}`).join("\n")),
		"",
		"**Recommendation**",
		verbatim(request.recommendation),
		"",
		"**Evidence**",
		verbatim(request.evidence),
		"",
		"---",
		`\`${actionLine(id, request.action)}\``,
	].join("\n");
}

export interface ChannelContext {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly issues: IssueApi;
	readonly halt: HaltOptions;
	readonly now?: () => Date;
	/**
	 * Where the next pass reads comments from; without it, a pass reads those of the last
	 * 400 days, longer than any approval lasts. Each pass that lists comments moves it on:
	 * to where the pass began, or, if the listing stopped short, to the last comment read.
	 * A reply whose action failed before it was recorded holds it there, to be read again.
	 */
	readonly cursor?: { since?: Date };
	/**
	 * Hears what went wrong with one issue, or, as issue 0, with work that isn't one
	 * issue's; the pass goes on with the rest.
	 */
	readonly onError: (issue: number, error: unknown) => void;
}

/** A comment edited or posted this close to the cursor is read again, for clock skew. */
const CURSOR_OVERLAP_MS = 5 * 60_000;
const LOOK_BACK_MS = 400 * 86_400_000;

/**
 * One pass over the channel. Halts come first, so that nothing else, even an issue GitHub
 * can no longer serve, keeps a lift from being read. Each issue's trouble is its own.
 */
export async function syncChannel(context: ChannelContext): Promise<void> {
	const { log, approvers, issues } = context;
	const now = context.now?.() ?? new Date();
	const started = new Date();
	/** Replies whose action failed; read again unless the action was recorded anyway. */
	const failed: IssueComment[] = [];
	const guarded = async (issue: number, work: () => Promise<void>, comment?: IssueComment): Promise<void> => {
		try {
			await work();
		} catch (error) {
			if (comment) failed.push(comment);
			context.onError(issue, error);
		}
	};
	const closeIssue = async (issue: number): Promise<void> => {
		await issues.close(issue);
		log.append({ type: "approvals.closed", actor: "control-plane", payload: { issue } });
	};
	/** Says `text` and closes the issue; one GitHub no longer has is recorded closed, so no pass tries it again. */
	const settle = async (issue: number, text: string): Promise<void> => {
		try {
			await issues.reply(issue, text);
			await closeIssue(issue);
		} catch (error) {
			if (!(error instanceof IssueGoneError)) throw error;
			log.append({ type: "approvals.closed", actor: "control-plane", payload: { issue, gone: true } });
		}
	};

	await guarded(0, () => reportHalts(context));
	let state = channelState(log, approvers);
	const replies = new Map<number, IssueComment[]>();
	const since = context.cursor?.since ? new Date(context.cursor.since.getTime() - CURSOR_OVERLAP_MS) : new Date(started.getTime() - LOOK_BACK_MS);
	let readThrough: Date | undefined;
	await guarded(0, async () => {
		const page = await issues.commentsSince(since);
		for (const comment of page.comments) replies.set(comment.issue, [...(replies.get(comment.issue) ?? []), comment]);
		readThrough = page.complete ? started : (page.comments.at(-1)?.updated ?? since);
	});
	/** An approver's replies on `issue` not yet acted on. */
	const fresh = (issue: number): { comment: IssueComment; approver: string }[] =>
		(replies.get(issue) ?? []).flatMap(comment => {
			const approver = rosterHandle(approvers, comment.author);
			return comment.byUser && approver !== undefined && !state.handled.has(comment.id) ? [{ comment, approver }] : [];
		});

	const active = new HaltState(log, approvers).refresh().scopes;
	for (const [issue, halt] of state.haltIssues) {
		if (halt.closed) continue;
		if (!active.includes(halt.scope)) {
			await guarded(issue, () => settle(issue, "The halt is no longer in force."));
			continue;
		}
		const lift = fresh(issue).find(({ comment }) => parseReply(comment.body, now)?.command === "lift");
		if (!lift) continue;
		await guarded(
			issue,
			async () => {
				await liftHalt(context.halt, halt.scope, lift.approver, lift.comment.id);
				await settle(issue, `Lifted by ${lift.approver}.`);
			},
			lift.comment,
		);
	}

	await guarded(0, () => deliverInterruptions(context));
	state = channelState(log, approvers);
	for (const record of state.requests.values()) {
		if (record.closed) continue;
		if (record.outcome !== undefined) {
			await guarded(record.issue, () => settle(record.issue, outcomeText(record)));
		} else if (record.sessionEnded && record.decision?.kind !== "refused") {
			// Undecided, or approved but not carried out, and its session is over: nothing will carry it out.
			log.append({ type: "reserved.failed", actor: "control-plane", task: record.task, lane: record.lane, payload: { request: record.request, code: "session_ended" } });
			record.outcome = "failed";
			record.failure = "session_ended";
			await guarded(record.issue, () => settle(record.issue, outcomeText(record)));
		} else if (record.decision?.kind === "granted" && !unexpired(record.decision.until, now)) {
			// Granted, but its session never carried it out in time: it lapses.
			log.append({ type: "reserved.failed", actor: "control-plane", task: record.task, lane: record.lane, payload: { request: record.request, code: "expired" } });
			record.outcome = "failed";
		}
	}
	// Replies are decided in the order they were written, across issues, so a refusal binds
	// every approval written after it, on whichever request.
	const open = [...state.requests.values()].filter(record => !record.closed && record.outcome === undefined);
	const written = open.flatMap(record => fresh(record.issue).map(reply => ({ record, ...reply }))).sort((a, b) => a.comment.id - b.comment.id);
	for (const { record, comment, approver } of written) {
		await guarded(record.issue, () => decide(context, state, record, comment, approver, now, closeIssue), comment);
	}

	if (readThrough && context.cursor) {
		// Every decision and lift is recorded before GitHub hears of it, so only a reply whose
		// record failed is unfinished.
		const handled = channelState(log, approvers).handled;
		const unfinished = failed.filter(comment => !handled.has(comment.id)).map(comment => comment.updated.getTime());
		context.cursor.since = new Date(Math.min(readThrough.getTime(), ...unfinished));
	}
}

/** What the issue is told when a request is settled. */
function outcomeText(record: RequestRecord): string {
	if (record.outcome === "taken") return "Carried out.";
	if (record.failure === "session_ended") return "Not carried out: the task's session ended, so nothing will carry this out. The task can ask again in a later session.";
	return "Not carried out: the approval expired, or the action failed. The task can ask again.";
}

/** Acts on one approver's reply to a request. */
async function decide(
	context: ChannelContext,
	state: ChannelState,
	record: RequestRecord,
	comment: IssueComment,
	approver: string,
	now: Date,
	closeIssue: (issue: number) => Promise<void>,
): Promise<void> {
	const { log, issues } = context;
	const reply = parseReply(comment.body, now);
	const decided = record.decision;
	const event = { task: record.task, lane: record.lane };
	if (reply?.command === "approve" && decided === undefined) {
		// Every refusal still standing for the same thing binds, whenever it came (L-0006 §4).
		const standing = standingRefusals(state, record.key).filter(other => other.request !== record.request);
		const others = standing.filter(other => other.decision?.approver !== approver);
		if (others.length > 0) {
			// Recorded, so the approver gets this answer once, not at every pass.
			log.append({ type: "approval.blocked", actor: "control-plane", ...event, payload: { request: record.request, comment: comment.id } });
			await issues.reply(record.issue, `Not approved: ${others.map(other => `${other.decision?.approver}'s refusal on #${other.issue}`).join(", ")} still stands. Only they can withdraw it.`);
			return;
		}
		for (const own of standing) {
			log.append({ type: "approval.withdrawn", actor: approver, ...event, payload: { request: own.request, comment: comment.id } });
			own.withdrawn = true;
		}
		log.append({ type: "approval.granted", actor: approver, ...event, payload: { request: record.request, comment: comment.id, until: reply.until } });
		await issues.reply(record.issue, `Approved by ${approver} until ${reply.until}. The control plane carries it out while the task's session runs.`);
		record.decision = { kind: "granted", approver, comment: comment.id, until: reply.until };
	} else if (reply?.command === "refuse" && decided?.kind !== "refused") {
		log.append({ type: "approval.refused", actor: approver, ...event, payload: { request: record.request, comment: comment.id } });
		await issues.reply(record.issue, `Refused by ${approver}. The refusal binds until ${approver} withdraws it with \`/withdraw\` here.`);
		record.decision = { kind: "refused", approver, comment: comment.id };
	} else if (reply?.command === "withdraw" && decided?.kind === "refused" && decided.approver === approver && !record.withdrawn) {
		log.append({ type: "approval.withdrawn", actor: approver, ...event, payload: { request: record.request, comment: comment.id } });
		await issues.reply(record.issue, `Refusal withdrawn by ${approver}. The task may ask again.`);
		record.withdrawn = true;
		await closeIssue(record.issue);
	}
}

/** The roster's own handle for a GitHub author, whose login's case may differ; undefined if not an approver. */
export function rosterHandle(approvers: ReadonlySet<string>, author: string): string | undefined {
	return [...approvers].find(handle => handle.toLowerCase() === author.toLowerCase());
}

async function deliverInterruptions(context: ChannelContext): Promise<void> {
	const { log, issues } = context;
	const delivered = channelState(log, context.approvers).delivered;
	for (const event of log.read()) {
		if (event.type !== "interruption.pending" || event.actor !== "control-plane" || delivered.has(event.seq) || !isRecord(event.payload)) continue;
		const issue = await issues.open(interruptionTitle(event.payload), interruptionBody(event.payload));
		log.append({ type: "interruption.delivered", actor: "control-plane", payload: { interruption: event.seq, issue } });
	}
}

async function reportHalts(context: ChannelContext): Promise<void> {
	const { log, approvers, issues } = context;
	const reported = channelState(log, approvers).reportedHalts;
	const active = new HaltState(log, approvers).refresh().scopes;
	// The newest raise of each scope still in force.
	const raises = new Map<string, { seq: number; actor: string; reason: string }>();
	for (const event of log.read()) {
		if (event.type !== "halt.raised" || !isRecord(event.payload) || typeof event.payload.scope !== "string") continue;
		raises.set(event.payload.scope, { seq: event.seq, actor: event.actor, reason: typeof event.payload.reason === "string" ? event.payload.reason : "" });
	}
	for (const scope of active) {
		const raise = raises.get(scope);
		if (!raise || reported.has(raise.seq)) continue;
		const body = [
			`A halt is in force on \`${scope}\`, raised by ${raise.actor}.`,
			"",
			raise.reason ? `> ${raise.reason.split("\n").join("\n> ")}` : "No reason was given.",
			"",
			"Reply `/lift` to lift it. Only an approver can (L-0005 §6).",
		].join("\n");
		const issue = await issues.open(`Halt in force: ${scope}`, body);
		log.append({ type: "halt.reported", actor: "control-plane", payload: { scope, raised: raise.seq, issue } });
	}
}

function interruptionTitle(payload: Readonly<Record<string, JsonValue>>): string {
	const category = typeof payload.category === "string" ? payload.category : "interruption";
	const decision = typeof payload.decision === "string" ? payload.decision : "";
	const title = `${category.replaceAll("_", " ")}: ${decision}`;
	return title.length > TITLE_LIMIT ? `${title.slice(0, TITLE_LIMIT - 1)}…` : title;
}

function interruptionBody(payload: Readonly<Record<string, JsonValue>>): string {
	const text = (value: JsonValue | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
	const options = Array.isArray(payload.options) ? payload.options.map((option, index) => `${index + 1}. ${text(option)}`) : [text(payload.options)];
	return [
		"**Decision**",
		text(payload.decision),
		"",
		"**Options**",
		...options,
		"",
		"**Recommendation**",
		text(payload.recommendation),
		"",
		"**Evidence**",
		"```json",
		JSON.stringify(payload.evidence ?? null, null, 2),
		"```",
	].join("\n");
}
