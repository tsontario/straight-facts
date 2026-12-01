import { channelState, type ChannelState, type RequestRecord } from "../approvals/channel";
import { describeAction } from "../approvals/requests";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventSource, LoggedEvent } from "../event-log/event-log";
import { scopeCovers } from "../gateway/halt";
import { HaltState } from "../halt/halt";
import { windowEnd, type Window } from "../model-proxy/budgets";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import { taskState, type TaskState } from "../orchestrator/state";
import { isRecord } from "../util/guards";
import type { CharterFile, Checkout, MarkdownFile } from "./checkout";
import type { LogSnapshot } from "./log";
import {
	LAMP_ORDER,
	LAMP_WORDS,
	NOT_RECORDED,
	OFF_THE_LINE,
	PROJECTION_VERSION,
	type AmendmentEntry,
	type BudgetGauge,
	type CriterionProgress,
	type DecisionEntry,
	type DecisionSlip,
	type DeskProjection,
	type FloorProjection,
	type HaltInForce,
	type HaltProjection,
	type InterruptionCount,
	type Lamp,
	type LampColor,
	type LampReason,
	type LaneLine,
	type LaneProjection,
	type LawEntry,
	type LedgerFilter,
	type LedgerProjection,
	type LogPosition,
	type QuietItem,
	type Recorded,
	type RulesProjection,
	type SessionView,
	type StationColumn,
	type StationStamp,
	type Supervision,
	type TaskProjection,
	type TaskStation,
	type TaskTag,
	type WindowGauge,
} from "./types";

/**
 * The read model (decision 0005 §1): pure functions from the log up to an event and the
 * checkout to the projections in `types.ts`. They keep no state and read nothing else:
 * no file, no clock, no network. The caller reads the log (`log.ts`) and the checkout
 * (`checkout.ts`), and says what time it is.
 *
 * Every figure is replayed from the log by the code that enforces it: spend by `Ledger`,
 * halts by `HaltState`, a task's state by `taskState`, approval requests by
 * `channelState`. Only the control plane's events count, besides a task's recording by an
 * approver and the halt events `HaltState` honours.
 */

export interface ReadModelInput {
	readonly log: LogSnapshot;
	readonly checkout: Checkout;
	/** The time figures such as days left are computed for. */
	readonly asOf: Date;
}

/** The laws L-0037 §1 waits on: while any is advisory, every merge needs an approver. */
export const SUPERVISING_LAWS: readonly string[] = ["L-0001", "L-0005", "L-0006", "L-0024", "L-0027"];

export const STATIONS: readonly StationColumn[] = [
	{ station: "Orders", recorded: "yes" },
	{ station: "Cells", recorded: "yes" },
	{ station: "Gates", recorded: "partly" },
	{ station: "Assay", recorded: "no" },
	{ station: "Dock", recorded: "no" },
	{ station: "Main", recorded: "no" },
];

/** Events by the control plane that mark a task's work as off normal: refusals, conflicts, kills that failed, stale pins. */
const OFF_NORMAL: readonly string[] = ["launch.refused", "change.refused", "model.refused", "approval.request_refused", "change.conflicted", "sandbox.kill_failed", "image.pin_stale"];
/** States in which a task's work is under way. */
const RUNNING_STATES: readonly string[] = ["working", "gating", "verifying"];
/** Enforcement states that count as in force for L-0037 (laws/README.md); anything else, misspellings included, does not. */
const ENFORCED: readonly string[] = ["runtime", "ci", "review"];
const DAY_MS = 86_400_000;
const NANO_PER_USD = 1_000_000_000;
const TITLE_LIMIT = 80;
const CONTROL_PLANE = "control-plane";

export function floor(input: ReadModelInput): FloorProjection {
	const replay = replayLog(input);
	const { checkout, asOf } = input;
	const lanes = sortLanes(checkout.lanes).map(charter => laneLine(replay, charter));
	const budget = gauge(checkout.factoryBudget, replay.ledger.spent("factory"));
	const window = windowGauge(checkout.factoryWindow, asOf);
	const desk = deskSlips(replay);
	const reasons: LampReason[] = [
		...replay.halts.map(halt => ({ color: "red" as const, text: `halt in force: ${halt.scope}`, seq: halt.seq })),
		...budgetReasons("the factory's", budget, window, true),
		...desk.waitingOnYou.filter(slip => slip.kind === "interruption").map(slip => ({ color: "blue" as const, text: `interruption: ${slip.category}; no answer recorded`, seq: slip.seq })),
		// Each lit lane by the first of its own reasons that gives its colour, with that reason's event.
		...lanes.flatMap(lane => {
			if (lane.lamp.color === "white") return [];
			const first = lane.lamp.reasons.find(reason => reason.color === lane.lamp.color);
			return [{ color: lane.lamp.color, text: `${lane.id}: ${first?.text ?? LAMP_WORDS[lane.lamp.color]}`, ...(first?.seq === undefined ? {} : { seq: first.seq }) }];
		}),
	];
	return {
		version: PROJECTION_VERSION,
		room: "floor",
		log: position(input.log),
		asOf: asOf.toISOString(),
		lamp: lamp(reasons),
		halts: replay.halts,
		factory: { budget, window },
		supervision: supervision(checkout.laws),
		stations: STATIONS,
		lanes,
		waitingOnYou: desk.waitingOnYou.length,
		interruptions: desk.interruptions,
	};
}

/** A lane's screen; throws if no charter in the checkout has the id. */
export function lane(input: ReadModelInput, id: string): LaneProjection {
	const charter = input.checkout.lanes.find(candidate => candidate.id === id);
	if (!charter) throw new ProjectionError(`no lane charter with id ${id}`);
	const front = charter.front ?? {};
	const sections = markdownSections(charter.text);
	return {
		version: PROJECTION_VERSION,
		room: "lane",
		log: position(input.log),
		asOf: input.asOf.toISOString(),
		lane: laneLine(replayLog(input), charter),
		charter: {
			sponsor: text(front.sponsor),
			opened: text(front.opened),
			closed: text(front.closed),
			goal: sections.get("Goal") ?? NOT_RECORDED,
			successCriteria: sections.get("Success criteria") ?? NOT_RECORDED,
			scope: sections.get("Scope") ?? NOT_RECORDED,
		},
	};
}

/** A task's traveler; throws if no event up to `at` names the task. */
export function task(input: ReadModelInput, id: string): TaskProjection {
	const replay = replayLog(input);
	const facts = replay.tasks.get(id);
	if (!facts) throw new ProjectionError(`no event names task ${id}`);
	const view = taskView(replay, facts);
	const recorded = facts.recorded;
	const payload = recorded && isRecord(recorded.payload) ? recorded.payload : {};
	const budget = taskBudget(payload.budget);
	const submissions = controlPlane(facts.events, "change.submitted").filter(event => isRecord(event.payload) && typeof event.payload.pull_request === "string");
	const runEnds = controlPlane(facts.events, "task.run_ended");
	const pullRequest = submissions.at(-1)?.payload;
	const endReason = runEnds.at(-1)?.payload;
	return {
		version: PROJECTION_VERSION,
		room: "task",
		log: position(input.log),
		asOf: input.asOf.toISOString(),
		id,
		lane: facts.lane ?? NOT_RECORDED,
		recorded: recorded
			? {
					by: recorded.actor,
					seq: recorded.seq,
					ts: recorded.ts,
					title: titleOf(payload.instructions),
					repo: text(payload.repo),
					kind: text(payload.kind),
					base: text(payload.base),
					model: text(payload.model),
					deadlineMinutes: typeof payload.deadline_minutes === "number" ? payload.deadline_minutes : NOT_RECORDED,
					deadline: text(payload.deadline),
					instructions: text(payload.instructions),
					acceptance: (Array.isArray(payload.acceptance) ? payload.acceptance : [])
						.filter(criterion => typeof criterion === "string")
						.map((criterion, index) => ({ number: index + 1, text: criterion, shown: NOT_RECORDED })),
				}
			: NOT_RECORDED,
		state: view.state ?? NOT_RECORDED,
		station: view.tag.station,
		lamp: view.tag.lamp,
		stamps: view.stamps,
		sessions: sessions(replay, facts),
		budget: budget ? gauge(budget, replay.ledger.spent({ task: id })) : NOT_RECORDED,
		pullRequest: isRecord(pullRequest) && typeof pullRequest.pull_request === "string" ? pullRequest.pull_request : NOT_RECORDED,
		endReason: isRecord(endReason) ? text(endReason.reason) : NOT_RECORDED,
		events: facts.events.map(event => ({ seq: event.seq, type: event.type, actor: event.actor })),
	};
}

export function desk(input: ReadModelInput): DeskProjection {
	const slips = deskSlips(replayLog(input));
	return { version: PROJECTION_VERSION, room: "desk", log: position(input.log), ...slips };
}

/** The log up to `at`, filtered. */
export function ledger(log: LogSnapshot, filter: LedgerFilter = {}): LedgerProjection {
	const matching = log.events.filter(
		event => (filter.type === undefined || event.type === filter.type) && (filter.task === undefined || event.task === filter.task) && (filter.lane === undefined || event.lane === filter.lane),
	);
	const events = filter.limit === undefined ? matching : matching.slice(Math.max(0, matching.length - filter.limit));
	return { version: PROJECTION_VERSION, room: "ledger", log: position(log), filter, matched: matching.length, events };
}

/** The Stop room. */
export function halt(input: ReadModelInput): HaltProjection {
	const replay = replayLog(input);
	const repos = new Set<string>();
	const running: HaltProjection["sessions"][number][] = [];
	for (const facts of replay.tasks.values()) {
		const repo = repoOf(facts);
		if (repo !== undefined) repos.add(`repo:${repo}`);
		for (const session of sessions(replay, facts)) {
			if (session.stop === NOT_RECORDED) running.push({ task: facts.id, lane: facts.lane ?? NOT_RECORDED, repo: repo ?? NOT_RECORDED, seq: session.seq, started: session.started });
		}
	}
	return {
		version: PROJECTION_VERSION,
		room: "halt",
		log: position(input.log),
		inForce: replay.halts,
		scopes: ["factory", ...input.checkout.lanes.map(charter => `lane:${charter.id}`).sort(), ...[...repos].sort()],
		sessions: running.sort((a, b) => a.seq - b.seq),
	};
}

/** The Rulebook, from the checkout alone. */
export function rules(checkout: Checkout): RulesProjection {
	const laws: LawEntry[] = checkout.laws.map(law => {
		const front = law.front ?? {};
		const id = typeof front.id === "string" ? front.id : (law.file.split("/").pop()?.slice(0, 6) ?? law.file);
		return { id, title: text(front.title), status: text(front.status), enforcement: strings(front.enforcement), supervising: SUPERVISING_LAWS.includes(id), file: law.file };
	});
	const amendments: AmendmentEntry[] = checkout.amendments.map(amendment => {
		const front = amendment.front ?? {};
		return { id: text(front.id), title: text(front.title), kind: text(front.kind), status: text(front.status), proposed: text(front.proposed), approved: text(front.approved), file: amendment.file };
	});
	const decisions: DecisionEntry[] = checkout.decisions.map(decision => ({
		number: decision.file.split("/").pop()?.slice(0, 4) ?? decision.file,
		title: /^# \d{4}: (.+)$/m.exec(decision.text)?.[1]?.trim() ?? NOT_RECORDED,
		status: /^- \*\*Status:\*\* *(.+)$/m.exec(decision.text)?.[1]?.trim() ?? NOT_RECORDED,
		file: decision.file,
	}));
	return { version: PROJECTION_VERSION, room: "rules", laws, supervision: supervision(checkout.laws), amendments, decisions };
}

export class ProjectionError extends Error {
	override readonly name = "ProjectionError";
}

/** What replaying the log once gives every projection. */
interface Replay {
	readonly input: ReadModelInput;
	readonly ledger: Ledger;
	readonly halts: readonly HaltInForce[];
	readonly channel: ChannelState;
	/** Every task an event names, in the order each was first named. */
	readonly tasks: ReadonlyMap<string, TaskFacts>;
}

interface TaskFacts {
	readonly id: string;
	/** Every event naming the task. */
	readonly events: readonly LoggedEvent[];
	/** Its first `task.recorded` by an approver on the roster. */
	readonly recorded: LoggedEvent | undefined;
	/** The lane its recording names, or else the first lane an event of it names. */
	readonly lane: string | null;
}

function replayLog(input: ReadModelInput): Replay {
	const { events } = input.log;
	const { approvers } = input.checkout;
	const log = source(events);
	const active = new HaltState(log, approvers).refresh().scopes;
	const halts = active.map(scope => {
		const raised = events.findLast(event => event.type === "halt.raised" && isRecord(event.payload) && event.payload.scope === scope);
		const payload = raised && isRecord(raised.payload) ? raised.payload : {};
		// HaltState put the scope in force, so a `halt.raised` of it exists.
		return { scope, by: raised?.actor ?? "", reason: typeof payload.reason === "string" ? payload.reason : "", seq: raised?.seq ?? 0, ts: raised?.ts ?? "" };
	});
	const byTask = new Map<string, LoggedEvent[]>();
	for (const event of events) {
		if (event.task === null) continue;
		const list = byTask.get(event.task) ?? [];
		list.push(event);
		byTask.set(event.task, list);
	}
	const tasks = new Map<string, TaskFacts>();
	for (const [id, list] of byTask) {
		const recorded = list.find(event => event.type === "task.recorded" && approvers.has(event.actor));
		tasks.set(id, { id, events: list, recorded, lane: recorded?.lane ?? list.find(event => event.lane !== null)?.lane ?? null });
	}
	return { input, ledger: Ledger.fromLog(log), halts, channel: channelState(log, approvers), tasks };
}

/** The events as a log to replay. */
function source(events: readonly LoggedEvent[]): EventSource {
	return {
		*read(fromSeq = 1) {
			for (const event of events) if (event.seq >= fromSeq) yield event;
		},
	};
}

function position(log: LogSnapshot): LogPosition {
	const last = log.events.at(-1);
	return { at: log.at, head: log.head, atTime: last && last.seq === log.at ? last.ts : NOT_RECORDED, chain: log.chain };
}

function laneLine(replay: Replay, charter: CharterFile): LaneLine {
	const front = charter.front ?? {};
	const { asOf } = replay.input;
	const budget = gauge(charter.charter.budget, replay.ledger.spent({ lane: charter.id }));
	const window = windowGauge(charter.charter.window, asOf);
	const views = [...replay.tasks.values()].filter(facts => facts.lane === charter.id).map(facts => taskView(replay, facts));
	const reasons: LampReason[] = [
		...replay.halts.filter(halt => halt.scope === "factory" || halt.scope === `lane:${charter.id}`).map(halt => ({ color: "red" as const, text: `halt in force: ${halt.scope}`, seq: halt.seq })),
		...budgetReasons("the lane's", budget, window, charter.charter.open),
		// A closed task, or one never recorded, no longer lights its lane, except to ask the approver.
		...views.flatMap(view => view.tag.lamp.reasons.filter(reason => view.open || reason.color === "blue").map(reason => ({ ...reason, text: `${view.tag.id}: ${reason.text}` }))),
	];
	const laneLamp = lamp(reasons);
	return {
		id: charter.id,
		title: text(front.title),
		status: text(front.status),
		priority: typeof front.priority === "number" ? front.priority : NOT_RECORDED,
		lamp: laneLamp,
		quiet: laneLamp.color === "white" || laneLamp.color === "green",
		budget,
		window,
		criteria: criteria(markdownSections(charter.text).get("Success criteria")),
		breaker: NOT_RECORDED,
		recentDefects: NOT_RECORDED,
		openDecisions: openRequests(replay.channel).filter(record => record.lane === charter.id).length,
		tasks: views.map(view => view.tag),
	};
}

interface TaskView {
	readonly tag: TaskTag;
	readonly state: TaskState | undefined;
	readonly stamps: readonly StationStamp[];
	/** Recorded and not closed. */
	readonly open: boolean;
}

function taskView(replay: Replay, facts: TaskFacts): TaskView {
	const { approvers } = replay.input.checkout;
	const stamps: StationStamp[] = [];
	let state: TaskState | undefined;
	let submitted = false;
	// The task's own events give the state `taskState` gives from the whole log: it reads nothing else.
	for (let index = 0; index < facts.events.length; index += 1) {
		const event = facts.events[index] as LoggedEvent;
		if (event.type === "change.submitted" && event.actor === CONTROL_PLANE) submitted = true;
		const next = taskState(source(facts.events.slice(0, index + 1)), approvers, facts.id);
		if (next === undefined || JSON.stringify(next) === JSON.stringify(state)) continue;
		state = next;
		stamps.push({ state, station: stationOf(state, submitted), seq: event.seq, ts: event.ts });
	}
	const open = state !== undefined && state.state !== "closed";
	const payload = facts.recorded && isRecord(facts.recorded.payload) ? facts.recorded.payload : {};
	const repo = repoOf(facts);
	const reasons: LampReason[] = [];
	/** The event that put the task in its present state. */
	const last = stamps.at(-1);
	const entered = last ? { seq: last.seq } : {};
	if (state === undefined) {
		for (const event of controlPlane(facts.events, "task.refused")) reasons.push({ color: "amber", text: `recording refused: ${codeOf(event)}`, seq: event.seq });
	} else if (state.state === "closed" && state.outcome === "not_done") {
		reasons.push({ color: "amber", text: `closed, not done: ${state.reason}`, ...entered });
	} else if (open) {
		for (const halt of replay.halts) {
			if (scopeCovers(halt.scope, { lane: facts.lane ?? "", repo: repo ?? "" })) reasons.push({ color: "red", text: `halt in force: ${halt.scope}`, seq: halt.seq });
		}
		if (state.state === "held") reasons.push({ color: "red", text: `held: ${state.code}`, ...entered });
		const since = facts.recorded?.seq ?? 0;
		for (const event of facts.events) {
			if (event.seq > since && event.actor === CONTROL_PLANE && OFF_NORMAL.includes(event.type)) reasons.push({ color: "amber", text: `${event.type}${isRecord(event.payload) && typeof event.payload.code === "string" ? `: ${event.payload.code}` : ""}`, seq: event.seq });
		}
		if (RUNNING_STATES.includes(state.state)) reasons.push({ color: "green", text: state.state, ...entered });
	}
	for (const record of openRequests(replay.channel).filter(candidate => candidate.task === facts.id)) {
		reasons.push({ color: "blue", text: `approval requested on issue #${record.issue}` });
	}
	for (const session of sessions(replay, facts)) {
		if (session.stop === NOT_RECORDED) reasons.push({ color: "green", text: "session started; no stop recorded", seq: session.seq });
	}
	return {
		tag: {
			id: facts.id,
			title: facts.recorded ? titleOf(payload.instructions) : NOT_RECORDED,
			kind: facts.recorded ? text(payload.kind) : NOT_RECORDED,
			repo: facts.recorded ? text(payload.repo) : NOT_RECORDED,
			state: state ?? NOT_RECORDED,
			station: state ? stationOf(state, submitted) : NOT_RECORDED,
			lamp: lamp(reasons),
		},
		state,
		stamps,
		open,
	};
}

/** Where a task in `state` is along its lane. A held task waits where it was: at its gates once it has submitted. */
function stationOf(state: TaskState, submitted: boolean): TaskStation {
	switch (state.state) {
		case "queued":
			return "Orders";
		case "held":
			return submitted ? "Gates" : "Orders";
		case "working":
			return "Cells";
		case "submitted":
		case "gating":
			return "Gates";
		case "verifying":
			return "Assay";
		case "done":
			return "Dock";
		case "closed":
			return state.outcome === "merged" ? "Main" : OFF_THE_LINE;
	}
}

/** The task's sessions: each control-plane `sandbox.started`, with the first `sandbox.stopped` after it and before the next start. */
function sessions(replay: Replay, facts: TaskFacts): SessionView[] {
	const { asOf } = replay.input;
	const marks = facts.events.filter(event => event.actor === CONTROL_PLANE && (event.type === "sandbox.started" || event.type === "sandbox.stopped"));
	const views: SessionView[] = [];
	marks.forEach((event, index) => {
		if (event.type !== "sandbox.started") return;
		const next = marks[index + 1];
		const stop = next?.type === "sandbox.stopped" ? next : undefined;
		const started = isRecord(event.payload) ? event.payload : {};
		const stopped = stop && isRecord(stop.payload) ? stop.payload : {};
		const end = stop ? Date.parse(stop.ts) : asOf.getTime();
		const last = stop?.seq ?? replay.input.log.at;
		const spend = Ledger.fromLog(source(facts.events.filter(candidate => candidate.seq >= event.seq && candidate.seq <= last)));
		views.push({
			seq: event.seq,
			started: event.ts,
			model: text(started.model),
			deadline: text(started.deadline),
			stop: stop ? { seq: stop.seq, ts: stop.ts, reason: text(stopped.reason), exitCode: typeof stopped.exit_code === "number" ? stopped.exit_code : NOT_RECORDED } : NOT_RECORDED,
			elapsedMs: Math.max(0, end - Date.parse(event.ts)),
			spent: spend.spent({ task: facts.id }),
		});
	});
	return views;
}

/** The Desk's lists and the interruption count. */
function deskSlips(replay: Replay): Pick<DeskProjection, "waitingOnYou" | "waitingQuietly" | "interruptions"> {
	const { events } = replay.input.log;
	const requested = controlPlane(events, "approval.requested");
	const waitingOnYou: DecisionSlip[] = openRequests(replay.channel).map(record => {
		// The request's first record, as `channelState` counts only that one.
		const event = requested.find(candidate => isRecord(candidate.payload) && candidate.payload.request === record.request);
		return {
			kind: "approval",
			request: record.request,
			task: record.task,
			lane: record.lane,
			seq: event?.seq ?? 0,
			ts: event?.ts ?? "",
			issue: record.issue,
			action: describeAction(record.action),
			decision: NOT_RECORDED,
			options: NOT_RECORDED,
			recommendation: NOT_RECORDED,
			evidence: NOT_RECORDED,
			replies: ["/approve until YYYY-MM-DD", "/refuse"],
			expires: NOT_RECORDED,
			cites: record.cites,
		};
	});
	const deliveries = new Map<number, number>();
	for (const event of controlPlane(events, "interruption.delivered")) {
		if (isRecord(event.payload) && typeof event.payload.interruption === "number" && typeof event.payload.issue === "number") deliveries.set(event.payload.interruption, event.payload.issue);
	}
	const pending = controlPlane(events, "interruption.pending");
	for (const event of pending) {
		const payload = isRecord(event.payload) ? event.payload : {};
		const options = Array.isArray(payload.options) ? payload.options.filter(option => typeof option === "string") : [];
		// A payload's fields are JSON: `isRecord` only forgot it.
		const evidence = payload.evidence as JsonValue | undefined;
		waitingOnYou.push({
			kind: "interruption",
			seq: event.seq,
			ts: event.ts,
			category: text(payload.category),
			decision: text(payload.decision),
			options: Array.isArray(payload.options) && options.length === payload.options.length ? options : NOT_RECORDED,
			recommendation: text(payload.recommendation),
			evidence: evidence ?? NOT_RECORDED,
			issue: deliveries.get(event.seq) ?? NOT_RECORDED,
			replies: NOT_RECORDED,
			expires: NOT_RECORDED,
		});
	}
	const waitingQuietly: QuietItem[] = [];
	for (const record of replay.channel.requests.values()) {
		if (record.closed || record.outcome !== undefined || record.decision?.kind !== "granted") continue;
		waitingQuietly.push({ request: record.request, task: record.task, issue: record.issue, approver: record.decision.approver, until: record.decision.until });
	}
	const approvalRequests = requested.length;
	const haltReports = controlPlane(events, "halt.reported").length;
	const interruptions: InterruptionCount = { total: approvalRequests + pending.length + haltReports, approvalRequests, pending: pending.length, haltReports, time: NOT_RECORDED };
	return { waitingOnYou: waitingOnYou.sort((a, b) => a.seq - b.seq), waitingQuietly, interruptions };
}

/** Requests waiting on an approver: no decision, no outcome, issue not closed. */
function openRequests(channel: ChannelState): RequestRecord[] {
	return [...channel.requests.values()].filter(record => !record.closed && record.outcome === undefined && record.decision === undefined);
}

/** Supervision lifts only when each of the five lists enforcement, and every entry is one that is in force. */
function supervision(laws: readonly MarkdownFile[]): Supervision {
	const states = SUPERVISING_LAWS.map(id => ({ id, enforcement: strings(laws.find(law => law.front?.id === id)?.front?.enforcement) }));
	const enforced = (enforcement: Recorded<readonly string[]>): boolean => enforcement !== NOT_RECORDED && enforcement.length > 0 && enforcement.every(entry => ENFORCED.includes(entry));
	return { inForce: !states.every(law => enforced(law.enforcement)), laws: states };
}

/** Red reasons for a budget spent, and for an open scope's window closed or not given, which refuses every task (L-0027). */
function budgetReasons(whose: string, budget: BudgetGauge, window: Recorded<WindowGauge>, open: boolean): LampReason[] {
	const reasons: LampReason[] = [];
	if (budget.remaining.nanoUsd <= 0) reasons.push({ color: "red", text: `${whose} money budget is spent` });
	if (budget.remaining.tokens <= 0) reasons.push({ color: "red", text: `${whose} token budget is spent` });
	if (open && window === NOT_RECORDED) reasons.push({ color: "red", text: `${whose} wall-clock window is not given, so every task is refused` });
	else if (open && window !== NOT_RECORDED && !window.open) reasons.push({ color: "red", text: `${whose} wall-clock window closed on ${window.closes}` });
	return reasons;
}

function lamp(reasons: readonly LampReason[]): Lamp {
	const color = reasons.reduce<LampColor>((worst, reason) => (LAMP_ORDER.indexOf(reason.color) > LAMP_ORDER.indexOf(worst) ? reason.color : worst), "white");
	return { color, reasons };
}

function gauge(total: Amount, spent: Amount): BudgetGauge {
	return { total, spent, remaining: { nanoUsd: total.nanoUsd - spent.nanoUsd, tokens: total.tokens - spent.tokens } };
}

function windowGauge(window: Window | undefined, asOf: Date): Recorded<WindowGauge> {
	if (!window) return NOT_RECORDED;
	const closes = windowEnd(window);
	const left = closes.getTime() - asOf.getTime();
	return {
		start: window.start.toISOString().slice(0, 10),
		weeks: window.weeks,
		closes: closes.toISOString().slice(0, 10),
		daysLeft: left > 0 ? Math.ceil(left / DAY_MS) : 0,
		// As `record` decides whether a task may be recorded: open until it closes.
		open: left > 0,
	};
}

/** A task budget as `task.recorded` writes it, in US dollars and tokens. */
function taskBudget(value: unknown): Amount | undefined {
	if (!isRecord(value) || typeof value.money_usd !== "number" || typeof value.tokens !== "number") return undefined;
	return { nanoUsd: Math.round(value.money_usd * NANO_PER_USD), tokens: value.tokens };
}

/** The repository the task's recording names, in lowercase as halt scopes are. */
function repoOf(facts: TaskFacts): string | undefined {
	const payload = facts.recorded && isRecord(facts.recorded.payload) ? facts.recorded.payload : {};
	return typeof payload.repo === "string" ? payload.repo.toLowerCase() : undefined;
}

/** The first non-blank line of a task's instructions, cut to a tag's width. */
function titleOf(instructions: unknown): string {
	const line = typeof instructions === "string" ? (instructions.split("\n").find(candidate => candidate.trim() !== "")?.trim() ?? "") : "";
	return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

function controlPlane(events: readonly LoggedEvent[], type: string): LoggedEvent[] {
	return events.filter(event => event.type === type && event.actor === CONTROL_PLANE);
}

function codeOf(event: LoggedEvent): string {
	return isRecord(event.payload) && typeof event.payload.code === "string" ? event.payload.code : NOT_RECORDED;
}

function text(value: unknown): Recorded<string> {
	return typeof value === "string" && value !== "" ? value : NOT_RECORDED;
}

function strings(value: unknown): Recorded<readonly string[]> {
	return Array.isArray(value) && value.every(item => typeof item === "string") ? value : NOT_RECORDED;
}

function sortLanes(lanes: readonly CharterFile[]): CharterFile[] {
	const priority = (charter: CharterFile): number => (typeof charter.front?.priority === "number" ? charter.front.priority : Number.POSITIVE_INFINITY);
	return [...lanes].sort((a, b) => priority(a) - priority(b) || a.id.localeCompare(b.id));
}

/** A Markdown file's `## ` sections, by heading, each trimmed. */
function markdownSections(markdown: string): ReadonlyMap<string, string> {
	const sections = new Map<string, string>();
	const parts = markdown.split(/^## +(.+)$/m);
	for (let index = 1; index + 1 < parts.length; index += 2) sections.set((parts[index] as string).trim(), (parts[index + 1] as string).trim());
	return sections;
}

/** The numbered criteria of a charter's Success criteria section. */
function criteria(section: string | undefined): CriterionProgress[] {
	const found: CriterionProgress[] = [];
	for (const match of (section ?? "").matchAll(/^(\d+)\. +(.+)$/gm)) {
		const line = match[2] as string;
		const title = /^\*\*(.+?)\*\*/.exec(line)?.[1] ?? line.split(/(?<=\.) /)[0] ?? line;
		found.push({ number: Number(match[1]), title, progress: NOT_RECORDED });
	}
	return found;
}
