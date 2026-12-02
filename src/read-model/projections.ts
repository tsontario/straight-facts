import { channelState, type ChannelState, type RequestRecord } from "../approvals/channel";
import { describeAction } from "../approvals/requests";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventSource, LoggedEvent } from "../event-log/event-log";
import { scopeCovers } from "../gateway/halt";
import { HaltState } from "../halt/halt";
import { windowEnd, type Window } from "../model-proxy/budgets";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import { charterCriteria, charterSections } from "../orchestrator/charter";
import { HEAD_MOVES, taskState, type TaskState } from "../orchestrator/state";
import { isRecord } from "../util/guards";
import type { CharterFile, Checkout, MarkdownFile } from "./checkout";
import type { LogSnapshot } from "./log";
import { codeWords, eventSentence, gateWords, headline, LAMP_TERMS, NOTABLE_TYPES, PROBLEM_WORDS, scopeWords, sentenceCase, stateWords, VERIFIER_ID } from "./phrasebook";
import {
	LAMP_ORDER,
	NOT_RECORDED,
	OFF_THE_LINE,
	PROJECTION_VERSION,
	type AmendmentEntry,
	type ApprovalSlip,
	type BudgetGauge,
	type CriteriaCount,
	type CriterionProgress,
	type DecisionEntry,
	type DecisionProgress,
	type FlowProjection,
	type GateView,
	type HaltInForce,
	type HaltProjection,
	type HandRunTask,
	type HeldTask,
	type HomeProjection,
	type InterruptionCount,
	type InterruptionSlip,
	type Lamp,
	type LampColor,
	type LampReason,
	type LaneLine,
	type LaneRow,
	type LaneProjection,
	type LawEntry,
	type LedgerFilter,
	type LedgerProjection,
	type LogPosition,
	type MergedPullRequest,
	type MovingTask,
	type NeedsYouItem,
	type QuietItem,
	type Recorded,
	type RulesProjection,
	type SessionView,
	type StationColumn,
	type StationStamp,
	type StepProgress,
	type Supervision,
	type TaskProjection,
	type TaskStation,
	type TaskAfter,
	type TaskTag,
	type VerificationView,
	type WaitingTask,
	type WindowGauge,
} from "./types";

/**
 * The read model (decision 0005 §1): pure functions from the log up to an event and the
 * checkout to the projections in `types.ts`. They keep no state and read nothing else:
 * no file, no clock, no network. The caller reads the log (`log.ts`) and the checkout
 * (`checkout.ts`, with `main`'s history), and says what time it is.
 *
 * Every figure is replayed from the log by the code that enforces it: spend by `Ledger`,
 * halts by `HaltState`, a task's state by `taskState`, approval requests by
 * `channelState`. Only the control plane's events count, besides a task's recording by an
 * approver and the halt events `HaltState` honours.
 *
 * A verifier session's events are under its own id, `<task>--v<n>`, and its runs' under
 * `<task>--v<n>--r<m>` (decision 0007 §4): they are the task's verification, not tasks.
 */

export interface ReadModelInput {
	readonly log: LogSnapshot;
	readonly checkout: Checkout;
	/** The time figures such as days left are computed for. */
	readonly asOf: Date;
}

/** The laws L-0037 §1 waits on: while any is advisory, every merge needs an approver. */
export const SUPERVISING_LAWS: readonly string[] = ["L-0001", "L-0005", "L-0006", "L-0024", "L-0027"];

/** Every station is recorded: Main since decision 0007 step 4, by `change.merged`, then `task.closed` with `outcome: "merged"`. */
export const STATIONS: readonly StationColumn[] = [
	{ station: "Orders", recorded: "yes" },
	{ station: "Cells", recorded: "yes" },
	{ station: "Gates", recorded: "yes" },
	{ station: "Assay", recorded: "yes" },
	{ station: "Dock", recorded: "yes" },
	{ station: "Main", recorded: "yes" },
];

/** Progress past a refusal: work submitted, an approval asked for, a verdict given. */
const PROGRESS: readonly string[] = ["change.submitted", "approval.requested", "verification.verdict"];
/**
 * Events by the control plane that mark a task's work as off normal, each with the later
 * events that show the task got past it. A kill that failed stays off normal while the task is open.
 */
const OFF_NORMAL: Readonly<Record<string, readonly string[]>> = {
	"launch.refused": [...PROGRESS, "sandbox.started"],
	"change.refused": PROGRESS,
	"model.refused": PROGRESS,
	"approval.request_refused": PROGRESS,
	"verification.run_refused": PROGRESS,
	"verification.verdict_refused": PROGRESS,
	"change.conflicted": [...PROGRESS, "change.synced"],
	"image.pin_stale": [...PROGRESS, "sandbox.started"],
	"sandbox.kill_failed": [],
};
/** States in which a task's work is under way. */
const RUNNING_STATES: readonly string[] = ["working", "gating", "verifying"];
/** States Home's Moving now lists: working, at its checks, or being verified. */
const MOVING_STATES: readonly string[] = ["working", "submitted", "gating", "verifying"];
/** What follows a submission once a task's pull request is followed: a check result, a verdict, a merge or a close. */
const AFTER_SUBMISSION: readonly string[] = ["gate.result", "verification.started", "verification.verdict", "task.verified", "change.merged", "change.closed", "task.closed"];
/** Enforcement states that count as in force for L-0037 (laws/README.md); anything else, misspellings included, does not. */
const ENFORCED: readonly string[] = ["runtime", "ci", "review"];
/**
 * A criterion names a decision by linking its record. A link to one of its sections, with
 * `§` in its text or just after it, cites a part of the decision rather than naming it. A
 * link followed by `step N` or `steps …` (`1 and 2`, `1, 2 and 4`, `1–2`, `1-2`; `6b` is
 * step 6) cites only those steps; without them, every step of its build order.
 */
const DECISION_LINK = /\[([^\]]*)\]\([^)\s]*docs\/decisions\/(\d{4})-[\w.-]*\.md\)(\s*§)?(?:\s*steps?\s+(\d+[a-z]?(?:\s*(?:,\s*and|,|and|–|-)\s*\d+[a-z]?)*))?/g;
const DAY_MS = 86_400_000;
const NANO_PER_USD = 1_000_000_000;
const TITLE_LIMIT = 80;
const CONTROL_PLANE = "control-plane";

/** How many of the newest notable events Home's Recently lists. */
const RECENT = 10;

/** Home, the briefing (decision 0008 §1): what needs the approver, what is moving and waiting, what just happened, and the lanes. */
export function home(input: ReadModelInput): HomeProjection {
	const replay = replayLog(input);
	const { checkout, asOf } = input;
	const charters = sortLanes(checkout.lanes);
	const lanes = charters.map(charter => ({ charter, line: laneLine(replay, charter) }));
	const views = taskViews(replay);
	const brief = briefing(replay, views, lanes);
	const history = checkout.history;
	const pullRequests = history === NOT_RECORDED ? [] : history.pullRequests;
	const linked = new Set(lanes.flatMap(({ line }) => line.criteria.flatMap(criterion => criterion.pullRequests.map(pr => pr.number))));
	const movingNow: MovingTask[] = [];
	const waitingToStart: WaitingTask[] = [];
	const handRuns: HandRunTask[] = [];
	for (const { facts, view } of views) {
		const state = view.state;
		const last = view.stamps.at(-1);
		const after = view.tag.after;
		// A task whose squash commit is on main is merged, though the log doesn't record it yet: it is neither moving nor waiting.
		if (state === undefined || last === undefined || after?.kind === "merged on main") continue;
		// A hand run nothing followed after it submitted isn't moving.
		if (after?.kind === "run by hand") {
			handRuns.push({ ...taskItem(facts, view), pullRequest: view.tag.pullRequest, seq: after.seq, ts: after.ts });
		} else if (MOVING_STATES.includes(state.state)) {
			// Since it reached its station: submitted and gating are both at its checks.
			const arrived = view.stamps.findLast((stamp, index) => stamp.station === last.station && view.stamps[index - 1]?.station !== last.station) ?? last;
			movingNow.push({ ...taskItem(facts, view), state, station: last.station, seq: arrived.seq, since: arrived.ts, elapsedMs: Math.max(0, asOf.getTime() - Date.parse(arrived.ts)) });
		} else if (state.state === "queued" || state.state === "held") {
			waitingToStart.push({ ...taskItem(facts, view), state, seq: last.seq, since: last.ts });
		}
	}
	return {
		version: PROJECTION_VERSION,
		room: "home",
		log: position(input.log),
		asOf: asOf.toISOString(),
		needsYou: brief.needsYou,
		movingNow: movingNow.sort((a, b) => a.seq - b.seq),
		waitingToStart: waitingToStart.sort((a, b) => a.seq - b.seq),
		handRuns,
		recently: recentEvents(input.log.events),
		lanes: lanes.filter(({ charter }) => charter.charter.open).map(({ line }) => laneRow(line)),
		closedLanes: lanes.filter(({ charter }) => !charter.charter.open).map(({ line }) => ({ id: line.id, title: line.title, closed: line.closed ?? NOT_RECORDED })),
		history: history === NOT_RECORDED ? NOT_RECORDED : { ref: history.ref, head: history.head, commits: history.commits, pullRequests: pullRequests.length },
		unlinked: pullRequests.filter(pr => !linked.has(pr.number)).map(pr => ({ number: pr.number, title: pr.title, date: pr.date })),
		problems: [
			...pullRequests.flatMap(pr => linkProblems(checkout, pr).map(problem => ({ pullRequest: pr.number, problem }))),
			...lanes.flatMap(({ line }) => line.criteria.flatMap(criterion => criterion.problems.map(problem => ({ pullRequest: 0, problem: `${line.id} criterion ${criterion.number}: ${problem}` })))),
			...checkout.historyProblems,
		],
		raisedNoAnswer: brief.raisedNoAnswer,
		waitingQuietly: brief.waitingQuietly,
		interruptions: brief.interruptions,
	};
}

export function flow(input: ReadModelInput): FlowProjection {
	const replay = replayLog(input);
	const { checkout, asOf } = input;
	const charters = sortLanes(checkout.lanes);
	const lanes = charters.map(charter => ({ charter, line: laneLine(replay, charter) }));
	const budget = gauge(checkout.factoryBudget, replay.ledger.spent("factory"));
	const window = windowGauge(checkout.factoryWindow, asOf);
	const brief = briefing(replay, taskViews(replay), lanes);
	const needsYou = brief.needsYou.length;
	const reasons: LampReason[] = [
		...replay.halts.map(haltReason),
		...budgetReasons("The factory's", budget, window, true),
		// Blue is lit exactly when Home's Needs you list isn't empty (decision 0008 §2), so no other reason is blue here.
		...(needsYou === 0 ? [] : [{ color: "blue" as const, text: `${headline(needsYou)}: see Home.`, fact: `needs you: ${needsYou}` }]),
		// Each lit lane by the first of its own reasons, but blue, that gives its colour, with that reason's event.
		...lanes.flatMap(({ line }) => {
			const own = lamp(line.lamp.reasons.filter(reason => reason.color !== "blue"));
			if (own.color === "white") return [];
			const first = own.reasons.find(reason => reason.color === own.color);
			return [{ ...first, color: own.color, text: `${line.id}: ${first?.text ?? LAMP_TERMS[own.color].name}` }];
		}),
	];
	return {
		version: PROJECTION_VERSION,
		room: "flow",
		log: position(input.log),
		asOf: asOf.toISOString(),
		lamp: lamp(reasons),
		halts: replay.halts,
		factory: { budget, window },
		supervision: supervision(checkout.laws),
		stations: STATIONS,
		lanes: lanes.map(({ line }) => line),
		needsYou,
		interruptions: brief.interruptions,
	};
}

/** A lane's screen; throws if no charter in the checkout has the id. */
export function lane(input: ReadModelInput, id: string): LaneProjection {
	const charter = input.checkout.lanes.find(candidate => candidate.id === id);
	if (!charter) throw new ProjectionError(`no lane charter with id ${id}`);
	const front = charter.front ?? {};
	const sections = charterSections(charter.text);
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

/** A task's traveler; throws if no event up to `at` names the task, or for a verifier session's id, which names no task. */
export function task(input: ReadModelInput, id: string): TaskProjection {
	const replay = replayLog(input);
	const facts = replay.tasks.get(id);
	if (!facts) throw new ProjectionError(`no event names task ${id}${VERIFIER_ID.test(id) ? `: ${id} is a verifier session or run, whose events are its task's` : ""}`);
	const view = taskView(replay, facts);
	const recorded = facts.recorded;
	const payload = recorded && isRecord(recorded.payload) ? recorded.payload : {};
	const budget = taskBudget(payload.budget);
	const own = controlPlaneEvents(facts.events);
	const runEnds = own.filter(event => event.type === "task.run_ended");
	const endReason = runEnds.at(-1)?.payload;
	const verifications = verificationViews(replay, facts);
	const verifiedBy = verifications.findLast(verification => verification.verdict !== NOT_RECORDED);
	const newestVerdict = verifiedBy === undefined || verifiedBy.verdict === NOT_RECORDED ? undefined : { ...verifiedBy.verdict, verification: verifiedBy.number };
	const verified = own.findLast(event => event.type === "task.verified");
	const verifiedPayload = verified && isRecord(verified.payload) ? verified.payload : {};
	const closed = own.find(event => event.type === "task.closed");
	const closedPayload = closed && isRecord(closed.payload) ? closed.payload : {};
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
					serves: view.tag.serves,
					acceptance: (Array.isArray(payload.acceptance) ? payload.acceptance : [])
						.filter(criterion => typeof criterion === "string")
						.map((criterion, index) => {
							const value = newestVerdict?.criteria[index];
							return {
								number: index + 1,
								text: criterion,
								verdict:
									newestVerdict === undefined || value === undefined
										? NOT_RECORDED
										: { value, verification: newestVerdict.verification, seq: newestVerdict.seq, comment: newestVerdict.comment },
							};
						}),
				}
			: NOT_RECORDED,
		state: view.state ?? NOT_RECORDED,
		station: view.tag.station,
		lamp: view.tag.lamp,
		stamps: view.stamps,
		sessions: doerSessions(replay, facts),
		budget: budget ? gauge(budget, replay.ledger.spent({ task: id })) : NOT_RECORDED,
		gates: own
			.filter(event => event.type === "gate.result")
			.map((event): GateView => {
				const result = isRecord(event.payload) ? event.payload : {};
				return { seq: event.seq, ts: event.ts, gate: text(result.gate), head: text(result.head), result: text(result.result) };
			}),
		verifications,
		verified: verified ? { seq: verified.seq, ts: verified.ts, head: text(verifiedPayload.head), verification: numberOf(verifiedPayload.verification) } : NOT_RECORDED,
		closed: closed ? { seq: closed.seq, ts: closed.ts, outcome: text(closedPayload.outcome), reason: text(closedPayload.reason) } : NOT_RECORDED,
		pullRequest: view.tag.pullRequest,
		after: view.tag.after,
		endReason: isRecord(endReason) ? text(endReason.reason) : NOT_RECORDED,
		events: [...facts.events, ...facts.verifier].sort((a, b) => a.seq - b.seq).map(event => ({ seq: event.seq, type: event.type, actor: event.actor, task: event.task ?? id })),
	};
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
		for (const { start, stop } of sandboxes([...facts.events, ...facts.verifier])) {
			if (stop === undefined) running.push({ task: facts.id, session: start.task ?? facts.id, lane: facts.lane ?? NOT_RECORDED, repo: repo ?? NOT_RECORDED, seq: start.seq, started: start.ts });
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
		number: decisionNumber(decision),
		title: decisionTitle(decision),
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
	/** Every event naming one of its verifier sessions or their runs. */
	readonly verifier: readonly LoggedEvent[];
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
	const byTask = new Map<string, { own: LoggedEvent[]; verifier: LoggedEvent[] }>();
	for (const event of events) {
		if (event.task === null) continue;
		const verifierOf = VERIFIER_ID.exec(event.task)?.[1];
		const id = verifierOf ?? event.task;
		const lists = byTask.get(id) ?? { own: [], verifier: [] };
		(verifierOf === undefined ? lists.own : lists.verifier).push(event);
		byTask.set(id, lists);
	}
	const tasks = new Map<string, TaskFacts>();
	for (const [id, { own, verifier }] of byTask) {
		const recorded = own.find(event => event.type === "task.recorded" && approvers.has(event.actor));
		const lane = recorded?.lane ?? own.find(event => event.lane !== null)?.lane ?? verifier.find(event => event.lane !== null)?.lane ?? null;
		tasks.set(id, { id, events: own, verifier, recorded, lane });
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
		...replay.halts.filter(halt => halt.scope === "factory" || halt.scope === `lane:${charter.id}`).map(haltReason),
		...budgetReasons("The lane's", budget, window, charter.charter.open),
		// A closed task, or one never recorded, no longer lights its lane, except to ask the approver.
		...views.flatMap(view => view.tag.lamp.reasons.filter(reason => view.open || reason.color === "blue").map(reason => ({ ...reason, text: `${view.tag.id}: ${reason.text}` }))),
	];
	const tags = views.map(view => view.tag);
	const closed = front.status === "closed";
	const criteria = laneCriteria(replay.input.checkout, charter, tags, closed);
	// Every criterion built: the approver checks they're met and closes the lane, as Home's Needs you says.
	if (charter.charter.open && criteria.length > 0 && criteria.every(criterion => criterion.status === "built")) {
		reasons.push({ color: "blue", text: "All its criteria are built; close it once you've checked they're met." });
	}
	const laneLamp = lamp(reasons);
	return {
		id: charter.id,
		title: text(front.title),
		status: text(front.status),
		closed: closed ? text(front.closed) : null,
		priority: typeof front.priority === "number" ? front.priority : NOT_RECORDED,
		lamp: laneLamp,
		quiet: laneLamp.color === "white" || laneLamp.color === "green",
		budget,
		window,
		criteria,
		progress: criteriaCount(criteria),
		breaker: NOT_RECORDED,
		recentDefects: NOT_RECORDED,
		openDecisions: openRequests(replay.channel).filter(record => record.lane === charter.id).length,
		tasks: tags,
		upkeep: tags.filter(tag => tag.serves !== NOT_RECORDED && tag.serves.length === 0).map(tag => tag.id),
		servesNotRecorded: tags.filter(tag => tag.serves === NOT_RECORDED).map(tag => tag.id),
	};
}

/**
 * Each of the charter's criteria with the work linked to it: the merged pull requests whose
 * `Serves` lines name it or that build a step of a decision it names, and the tasks whose
 * records name it. Never `met`: only the approver attests that (L-0008 §4). A closed lane's
 * criteria are `lane closed`: work linked or not, a status derived from it would say what
 * the charter's closing doesn't.
 */
function laneCriteria(checkout: Checkout, charter: CharterFile, tags: readonly TaskTag[], closed: boolean): CriterionProgress[] {
	const history = checkout.history;
	const pullRequests = history === NOT_RECORDED ? [] : history.pullRequests;
	return charterCriteria(charter.text).map(criterion => {
		const { decisions: named, problems } = namedDecisions(criterion.text);
		const decisions = [...named].map(([decision, cited]) => decisionProgress(checkout, decision, cited));
		const cites = (decision: string, step: string): boolean => {
			const cited = named.get(decision);
			return cited !== undefined && (cited === EVERY_STEP || cited.includes(Number.parseInt(step, 10)));
		};
		const linked = pullRequests.flatMap(pr => {
			const via = [
				...(pr.serves.some(link => link.lane === charter.id && link.criterion === criterion.number) ? ["Serves"] : []),
				...pr.builds.filter(link => cites(link.decision, link.step)).map(link => `decision ${link.decision} step ${link.step}${link.carries === undefined ? "" : `, carrying #${link.carries}`}`),
			];
			return via.length === 0 ? [] : [{ number: pr.number, title: pr.title, date: pr.date, via }];
		});
		const tasks = tags.filter(tag => tag.serves !== NOT_RECORDED && tag.serves.includes(criterion.number));
		const built = decisions.length > 0 && decisions.every(decision => decision.built);
		const derived = built ? "built" : linked.length > 0 || tasks.length > 0 ? "in progress" : history === NOT_RECORDED ? NOT_RECORDED : "not started";
		return {
			number: criterion.number,
			title: criterion.title,
			text: criterion.text,
			status: closed ? "lane closed" : derived,
			met: NOT_RECORDED,
			decisions,
			pullRequests: linked,
			tasks,
			problems,
		};
	});
}

function criteriaCount(criteria: readonly CriterionProgress[]): CriteriaCount {
	const count = (status: CriterionProgress["status"]): number => criteria.filter(criterion => criterion.status === status).length;
	return { notStarted: count("not started"), inProgress: count("in progress"), built: count("built"), notRecorded: count(NOT_RECORDED), laneClosed: count("lane closed"), met: NOT_RECORDED };
}

export const EVERY_STEP = "every step";

/**
 * The decisions a criterion's text names, each with the steps it cites, or `every step`.
 * When a sentence of the criterion starts `Built by`, only the links in such sentences name
 * what builds it, and its other links are context. Two links to one decision cite what
 * either cites; a section citation names nothing. A reversed range, `steps 4–2`, cites no
 * step, and is a problem to report: a decision cited with no step is never built.
 */
export function namedDecisions(text: string): { readonly decisions: ReadonlyMap<string, typeof EVERY_STEP | readonly number[]>; readonly problems: readonly string[] } {
	const named = new Map<string, typeof EVERY_STEP | number[]>();
	const problems: string[] = [];
	const builtBy = text
		.split(/(?<=[.!?](?:\*\*)?)\s+|\n/)
		.map(sentence => sentence.trim().replace(/^[-*+]\s+/, ""))
		.filter(sentence => sentence.startsWith("Built by"));
	for (const match of (builtBy.length > 0 ? builtBy.join("\n") : text).matchAll(DECISION_LINK)) {
		if (match[3] !== undefined || (match[1] ?? "").includes("§")) continue;
		const decision = match[2] as string;
		const list = match[4];
		const before = named.get(decision);
		if (list === undefined || before === EVERY_STEP) {
			named.set(decision, EVERY_STEP);
			continue;
		}
		const steps = new Set(before ?? []);
		for (const part of list.split(/\s*(?:,\s*and|,|\band\b)\s*/)) {
			const [from, to] = part.split(/\s*[-–]\s*/).map(step => Number.parseInt(step, 10));
			if (from === undefined || Number.isNaN(from)) continue;
			const last = to === undefined || Number.isNaN(to) ? from : to;
			if (last < from) problems.push(`decision ${decision} steps ${part}: a reversed range cites no step`);
			for (let step = from; step <= last; step += 1) steps.add(step);
		}
		named.set(decision, [...steps].sort((a, b) => a - b));
	}
	return { decisions: named, problems };
}

/**
 * A decision's build order, or the steps of it a criterion cites, each with the merged pull
 * requests that build it: `6a` and `6b` build step 6. A cited step the build order lacks is
 * never built.
 */
function decisionProgress(checkout: Checkout, decision: string, cited: typeof EVERY_STEP | readonly number[]): DecisionProgress {
	const file = checkout.decisions.find(candidate => decisionNumber(candidate) === decision);
	const order = file === undefined ? [] : buildSteps(file);
	if (file === undefined || order.length === 0) return { decision, title: file === undefined ? NOT_RECORDED : decisionTitle(file), cited, steps: NOT_RECORDED, built: false };
	const steps: { readonly step: number; readonly title: Recorded<string> }[] = cited === EVERY_STEP ? order : cited.map(step => order.find(entry => entry.step === step) ?? { step, title: NOT_RECORDED });
	const history = checkout.history;
	const pullRequests = history === NOT_RECORDED ? [] : history.pullRequests;
	const progress: StepProgress[] = steps.map(step => {
		const builtBy = pullRequests.flatMap(pr =>
			pr.builds.filter(link => link.decision === decision && Number.parseInt(link.step, 10) === step.step).map(link => ({ number: pr.number, step: link.step, ...(link.carries === undefined ? {} : { carries: link.carries }) })),
		);
		return { step: step.step, title: step.title, builtBy, built: step.title !== NOT_RECORDED && builtBy.length > 0 };
	});
	return { decision, title: decisionTitle(file), cited, steps: progress, built: progress.length > 0 && progress.every(step => step.built) };
}

/** The numbered items at the start of a line in a decision's `## Build order` section. */
function buildSteps(file: MarkdownFile): { readonly step: number; readonly title: string }[] {
	const section = charterSections(file.text).get("Build order") ?? "";
	return [...section.matchAll(/^(\d+)\. +(.+)$/gm)].map(match => {
		const line = match[2] as string;
		const lead = /^\*\*(.+?)\*\*/.exec(line)?.[1] ?? line;
		return { step: Number(match[1]), title: lead.replace(/[.,:]+$/, "") };
	});
}

/** What a merged pull request's links name that the checkout doesn't have, and the link lines it ignored. */
function linkProblems(checkout: Checkout, pr: MergedPullRequest): string[] {
	const problems: string[] = [];
	for (const link of pr.serves) {
		const charter = checkout.lanes.find(candidate => candidate.id === link.lane);
		if (charter === undefined) problems.push(`Serves: ${link.lane} #${link.criterion}: no lane charter has the id ${link.lane}`);
		else if (!charterCriteria(charter.text).some(criterion => criterion.number === link.criterion)) problems.push(`Serves: ${link.lane} #${link.criterion}: ${link.lane} has no criterion ${link.criterion}`);
	}
	for (const link of pr.builds) {
		const file = checkout.decisions.find(candidate => decisionNumber(candidate) === link.decision);
		const steps = file === undefined ? [] : buildSteps(file);
		if (file === undefined) problems.push(`decision ${link.decision} step ${link.step}: no decision ${link.decision} in docs/decisions`);
		else if (steps.length === 0) problems.push(`decision ${link.decision} step ${link.step}: decision ${link.decision} has no numbered build order`);
		else if (!steps.some(step => step.step === Number.parseInt(link.step, 10))) problems.push(`decision ${link.decision} step ${link.step}: decision ${link.decision} has no step ${Number.parseInt(link.step, 10)}`);
	}
	for (const line of pr.malformed) problems.push(`ignored, as it doesn't parse: ${line}`);
	return problems;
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
	const own = controlPlaneEvents(facts.events);
	const reasons: LampReason[] = [];
	/** The event that put the task in its present state. */
	const last = stamps.at(-1);
	const entered = last ? { seq: last.seq } : {};
	const submission = own.findLast(event => event.type === "change.submitted" && isRecord(event.payload) && typeof event.payload.pull_request === "string");
	const pullRequest = submission && isRecord(submission.payload) ? text(submission.payload.pull_request) : NOT_RECORDED;
	const merged = mergedOnMain(replay.input.checkout, pullRequest, repo);
	const submittedLast = own.findLast(event => event.type === "change.submitted");
	const handRun =
		state !== undefined &&
		MOVING_STATES.includes(state.state) &&
		submittedLast !== undefined &&
		own.some(event => event.type === "task.run_ended") &&
		!own.some(event => event.type === "task.session_started") &&
		!own.some(event => event.seq > submittedLast.seq && AFTER_SUBMISSION.includes(event.type));
	const after: TaskAfter = merged ? { kind: "merged on main", number: merged.number, commit: merged.commit } : handRun ? { kind: "run by hand", seq: submittedLast.seq, ts: submittedLast.ts } : null;
	if (state === undefined) {
		for (const event of own.filter(candidate => candidate.type === "task.refused")) reasons.push({ color: "amber", text: `It was refused, so never recorded: ${codeWords("task.refused", codeOf(event))}.`, fact: `task.refused: ${codeOf(event)}`, seq: event.seq });
	} else if (state.state === "closed" && state.outcome === "not_done") {
		reasons.push({ color: "amber", text: `Closed without being done: ${codeWords("task.closed", state.reason)}.`, fact: `task.closed: not_done, ${state.reason}`, ...entered });
	} else if (open && merged === undefined) {
		// Verified and not merged: it needs the approver, as Home's Needs you says.
		if (state.state === "done") reasons.push({ color: "blue", text: "Its pull request awaits your review.", fact: "task.verified", ...entered });
		for (const halt of replay.halts) {
			if (scopeCovers(halt.scope, { lane: facts.lane ?? "", repo: repo ?? "" })) reasons.push(haltReason(halt));
		}
		if (state.state === "held") reasons.push({ color: "red", text: `Held: ${codeWords("task.held", state.code)}.`, fact: `task.held: ${state.code}`, ...entered });
		reasons.push(...offNormal(facts), ...failedChecks(own));
		if (RUNNING_STATES.includes(state.state)) reasons.push({ color: "green", text: `${sentenceCase(stateWords(state))}.`, fact: state.state, ...entered });
		// A catch-up's conflict on the head sends submitted work back to the queue for a `conflict` session: it waits at its gates.
		if (state.state === "queued" && submitted && conflictOnHead(own)) reasons.push({ color: "green", text: "Queued for a session to resolve its conflict with main.", fact: "conflict session queued", ...entered });
	}
	for (const record of openRequests(replay.channel).filter(candidate => candidate.task === facts.id)) {
		reasons.push({ color: "blue", text: `It asks for your approval on approvals issue #${record.issue}.`, fact: `approval.requested: ${record.request}` });
	}
	for (const { start, stop } of sandboxes([...facts.events, ...facts.verifier])) {
		if (stop === undefined) {
			const whose = start.task === facts.id ? "Its session's sandbox" : VERIFIER_ID.exec(start.task ?? "")?.[3] === undefined ? "Its verifier's sandbox" : "A sandbox its verifier ran a command in";
			reasons.push({ color: "green", text: `${whose} is running: no stop is recorded.`, fact: `${start.task ?? ""} sandbox.started; no sandbox.stopped`, seq: start.seq });
		}
	}
	const station = state === undefined ? NOT_RECORDED : merged === undefined ? stationOf(state, submitted) : "Main";
	return {
		tag: {
			id: facts.id,
			title: facts.recorded ? titleOf(payload.instructions) : NOT_RECORDED,
			kind: facts.recorded ? text(payload.kind) : NOT_RECORDED,
			repo: facts.recorded ? text(payload.repo) : NOT_RECORDED,
			state: state ?? NOT_RECORDED,
			station,
			lamp: lamp(reasons),
			serves: Array.isArray(payload.serves) && payload.serves.every(number => typeof number === "number") ? (payload.serves as number[]) : NOT_RECORDED,
			verdicts: own
				.filter(event => event.type === "verification.verdict")
				.map(event => {
					const verdict = isRecord(event.payload) ? event.payload : {};
					return { verification: typeof verdict.verification === "number" ? verdict.verification : 0, outcome: text(verdict.outcome), seq: event.seq };
				}),
			pullRequest,
			after,
		},
		state,
		stamps,
		open,
	};
}

/**
 * Amber reasons for an open task's off-normal events after its recording, its verifier
 * sessions' included: each until a later event shows the task got past it. A launch
 * refused is past once a sandbox of the same session starts; anything else once work is
 * submitted, an approval asked for, or a verdict given.
 */
function offNormal(facts: TaskFacts): LampReason[] {
	const since = facts.recorded?.seq ?? 0;
	const events = controlPlaneEvents([...facts.events, ...facts.verifier]).sort((a, b) => a.seq - b.seq);
	const reasons: LampReason[] = [];
	for (const event of events) {
		const clearedBy = OFF_NORMAL[event.type];
		if (event.seq <= since || clearedBy === undefined) continue;
		const past = events.some(later => later.seq > event.seq && clearedBy.includes(later.type) && (later.type !== "sandbox.started" || later.task === event.task));
		if (!past) reasons.push({ color: "amber", text: PROBLEM_WORDS[event.type]?.(event) ?? eventSentence(event), fact: factOf(event), seq: event.seq });
	}
	return reasons;
}

/** An event's raw fact: its type, and its refusal code or, for events that record one instead, its reason. */
function factOf(event: LoggedEvent): string {
	const payload = isRecord(event.payload) ? event.payload : {};
	const code = typeof payload.code === "string" ? payload.code : typeof payload.reason === "string" ? payload.reason : undefined;
	return code === undefined ? event.type : `${event.type}: ${code}`;
}

/**
 * Amber reasons for gates and a verdict that failed on the branch's current head: the newest
 * result of each gate, and the newest verdict. A push that moves the head leaves them behind,
 * the new head awaiting its gates.
 */
function failedChecks(own: readonly LoggedEvent[]): LampReason[] {
	const move = own.findLast(event => HEAD_MOVES.includes(event.type) && isRecord(event.payload) && typeof event.payload.commit === "string");
	const head = move && isRecord(move.payload) ? move.payload.commit : undefined;
	const onHead = (event: LoggedEvent): boolean => isRecord(event.payload) && event.payload.head === head;
	const reasons: LampReason[] = [];
	const newestByGate = new Map<string, LoggedEvent>();
	for (const event of own) {
		if (event.type === "gate.result" && onHead(event) && isRecord(event.payload)) newestByGate.set(String(event.payload.gate), event);
	}
	for (const [gate, event] of newestByGate) {
		const result = isRecord(event.payload) ? event.payload.result : undefined;
		if (result !== "passed") {
			const value = typeof result === "string" ? result : NOT_RECORDED;
			reasons.push({ color: "amber", text: value === NOT_RECORDED ? `No result is recorded for ${gateWords(gate)} on its newest commit.` : `${sentenceCase(gateWords(gate))} ${codeWords("gate.result", value)} on its newest commit.`, fact: `gate.result ${gate}: ${value}`, seq: event.seq });
		}
	}
	const verdict = own.findLast(event => event.type === "verification.verdict" && onHead(event));
	const outcome = verdict && isRecord(verdict.payload) ? verdict.payload.outcome : undefined;
	if (verdict && outcome !== "pass") {
		const value = typeof outcome === "string" ? outcome : NOT_RECORDED;
		reasons.push({ color: "amber", text: `The verifier's verdict on its newest commit: ${codeWords("verification.verdict", value)}.`, fact: `verification.verdict: ${value}`, seq: verdict.seq });
	}
	return reasons;
}

/**
 * Where a task in `state` is along its lane. A held or queued task waits where it was: at
 * its gates once it has submitted, its pull request open, as when a conflict queues a
 * `conflict` session (decision 0007 §5).
 */
function stationOf(state: TaskState, submitted: boolean): TaskStation {
	switch (state.state) {
		case "queued":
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

/** Whether a control-plane `change.conflicted` names the branch's current head: the newest commit the control plane pushed. */
function conflictOnHead(own: readonly LoggedEvent[]): boolean {
	const move = own.findLastIndex(event => HEAD_MOVES.includes(event.type) && isRecord(event.payload) && typeof event.payload.commit === "string");
	const head = own[move]?.payload;
	return move !== -1 && isRecord(head) && own.slice(move + 1).some(event => event.type === "change.conflicted" && isRecord(event.payload) && event.payload.head === head.commit);
}

/** Each control-plane `sandbox.started` among `events`, with the first `sandbox.stopped` of the same id after it and before that id's next start. */
function sandboxes(events: readonly LoggedEvent[]): { readonly start: LoggedEvent; readonly stop: LoggedEvent | undefined }[] {
	const marks = controlPlaneEvents(events)
		.filter(event => event.type === "sandbox.started" || event.type === "sandbox.stopped")
		.sort((a, b) => a.seq - b.seq);
	return marks.flatMap((event, index) => {
		if (event.type !== "sandbox.started") return [];
		const next = marks.slice(index + 1).find(candidate => candidate.task === event.task);
		return [{ start: event, stop: next?.type === "sandbox.stopped" ? next : undefined }];
	});
}

/**
 * The task's doer sessions: each `task.session_started`, with the sandbox, stop and
 * `task.session_ended` recorded before the next session started. A hand run recorded none:
 * each of its sandboxes is a session.
 */
function doerSessions(replay: Replay, facts: TaskFacts): SessionView[] {
	const { asOf, log } = replay.input;
	const own = controlPlaneEvents(facts.events);
	const spentBetween = (from: number, to: number): Amount => Ledger.fromLog(source(facts.events.filter(event => event.seq >= from && event.seq <= to))).spent({ task: facts.id });
	const elapsed = (start: LoggedEvent, stop: LoggedEvent | undefined): number => Math.max(0, (stop ? Date.parse(stop.ts) : asOf.getTime()) - Date.parse(start.ts));
	const stopOf = (stop: LoggedEvent | undefined): SessionView["stop"] => {
		if (stop === undefined) return NOT_RECORDED;
		const stopped = isRecord(stop.payload) ? stop.payload : {};
		return { seq: stop.seq, ts: stop.ts, reason: text(stopped.reason), exitCode: typeof stopped.exit_code === "number" ? stopped.exit_code : NOT_RECORDED };
	};
	const starts = own.filter(event => event.type === "task.session_started");
	if (starts.length === 0) {
		return sandboxes(facts.events).map(({ start, stop }) => {
			const started = isRecord(start.payload) ? start.payload : {};
			return {
				seq: start.seq,
				started: start.ts,
				number: NOT_RECORDED,
				purpose: NOT_RECORDED,
				minutes: NOT_RECORDED,
				model: text(started.model),
				deadline: text(started.deadline),
				sandbox: { seq: start.seq, ts: start.ts },
				stop: stopOf(stop),
				ended: NOT_RECORDED,
				elapsedMs: elapsed(start, stop),
				spent: spentBetween(start.seq, stop?.seq ?? log.at),
			};
		});
	}
	return starts.map((start, index) => {
		const opened = isRecord(start.payload) ? start.payload : {};
		const until = starts[index + 1]?.seq ?? Number.POSITIVE_INFINITY;
		const within = own.filter(event => event.seq > start.seq && event.seq < until);
		const sandbox = within.find(event => event.type === "sandbox.started");
		const stop = sandbox === undefined ? undefined : within.find(event => event.type === "sandbox.stopped" && event.seq > sandbox.seq);
		const ended = within.find(event => event.type === "task.session_ended");
		const endedPayload = ended && isRecord(ended.payload) ? ended.payload : {};
		const sandboxPayload = sandbox && isRecord(sandbox.payload) ? sandbox.payload : {};
		return {
			seq: start.seq,
			started: start.ts,
			number: numberOf(opened.session),
			purpose: text(opened.purpose),
			minutes: numberOf(opened.minutes),
			model: text(sandboxPayload.model),
			deadline: text(sandboxPayload.deadline),
			sandbox: sandbox ? { seq: sandbox.seq, ts: sandbox.ts } : NOT_RECORDED,
			stop: stopOf(stop),
			ended: ended ? { seq: ended.seq, ts: ended.ts, reason: text(endedPayload.reason), minutes: numberOf(endedPayload.minutes) } : NOT_RECORDED,
			elapsedMs: sandbox ? elapsed(sandbox, stop) : 0,
			spent: spentBetween(start.seq, ended?.seq ?? log.at),
		};
	});
}

/** The task's verifications: each `verification.started`, with the events of the same number, and its session's spend. */
function verificationViews(replay: Replay, facts: TaskFacts): VerificationView[] {
	const own = controlPlaneEvents(facts.events);
	return own
		.filter(event => event.type === "verification.started")
		.map(start => {
			const started = isRecord(start.payload) ? start.payload : {};
			const number = typeof started.verification === "number" ? started.verification : 0;
			const of = (type: string): LoggedEvent[] => own.filter(event => event.type === type && isRecord(event.payload) && event.payload.verification === number);
			const session = text(started.session);
			const cap = taskBudget(started.budget);
			const verdict = of("verification.verdict")[0];
			const verdictPayload = verdict && isRecord(verdict.payload) ? verdict.payload : {};
			const ended = of("verification.ended")[0];
			const endedPayload = ended && isRecord(ended.payload) ? ended.payload : {};
			return {
				number,
				seq: start.seq,
				ts: start.ts,
				session,
				head: text(started.head),
				model: text(started.model),
				budget: cap === undefined || session === NOT_RECORDED ? NOT_RECORDED : gauge(cap, replay.ledger.spent({ task: session })),
				minutes: numberOf(started.minutes),
				runMinutes: numberOf(started.run_minutes),
				runs: of("verification.run").map(event => {
					const run = isRecord(event.payload) ? event.payload : {};
					const exit = run.exit_code;
					return { run: numberOf(run.run), seq: event.seq, exitCode: typeof exit === "number" || exit === null ? exit : NOT_RECORDED, timedOut: run.timed_out === true, wallMs: numberOf(run.wall_ms) };
				}),
				refusals: [...of("verification.run_refused"), ...of("verification.verdict_refused")].sort((a, b) => a.seq - b.seq).map(event => ({ seq: event.seq, type: event.type, code: codeOf(event) })),
				verdict: verdict
					? {
							seq: verdict.seq,
							ts: verdict.ts,
							outcome: text(verdictPayload.outcome),
							criteria: Array.isArray(verdictPayload.criteria) ? verdictPayload.criteria.map(value => String(value)) : [],
							gates: (Array.isArray(verdictPayload.gates) ? verdictPayload.gates : []).flatMap(gate => (isRecord(gate) ? [{ gate: String(gate.gate), value: String(gate.value) }] : [])),
							comment: typeof verdictPayload.comment === "string" && verdictPayload.comment !== "",
						}
					: NOT_RECORDED,
				ended: ended ? { seq: ended.seq, ts: ended.ts, reason: text(endedPayload.reason), minutes: numberOf(endedPayload.minutes), runs: numberOf(endedPayload.runs) } : NOT_RECORDED,
			};
		});
}

/** Every task an event names, with its view, in the order each was first named. */
interface TaskEntry {
	readonly facts: TaskFacts;
	readonly view: TaskView;
}

function taskViews(replay: Replay): TaskEntry[] {
	return [...replay.tasks.values()].map(facts => ({ facts, view: taskView(replay, facts) }));
}

function taskItem(facts: TaskFacts, view: TaskView): { readonly task: string; readonly lane: Recorded<string>; readonly title: Recorded<string> } {
	return { task: facts.id, lane: facts.lane ?? NOT_RECORDED, title: view.tag.title };
}

/** An open lane as one row of Home. */
function laneRow(line: LaneLine): LaneRow {
	return {
		id: line.id,
		title: line.title,
		lamp: line.lamp,
		criteria: line.criteria.length,
		built: line.progress.built,
		open: line.criteria.filter(criterion => criterion.status !== "built").map(criterion => ({ number: criterion.number, title: criterion.title, status: criterion.status })),
		budget: line.budget,
		window: line.window,
	};
}

/** What Home and the Flow both need: the Needs you list, and the interruptions apart from it. */
interface Briefing {
	readonly needsYou: readonly NeedsYouItem[];
	readonly raisedNoAnswer: readonly InterruptionSlip[];
	readonly waitingQuietly: readonly QuietItem[];
	readonly interruptions: InterruptionCount;
}

/**
 * Exactly what decision 0008 §1 says needs the approver, from the log and the checkout, and nothing in progress.
 * An interruption is listed only while a recorded fact shows it unanswered: an `image_flagged` one until the next
 * `images.cleared`, a `budget_hold` one while a task of its reference is held with its code, those tasks listed in
 * it. An `image_pin_stale` one, which nothing answers, and any other, is raised with no answer recorded.
 */
function briefing(replay: Replay, views: readonly TaskEntry[], lanes: readonly { readonly charter: CharterFile; readonly line: LaneLine }[]): Briefing {
	const { log, checkout, asOf } = replay.input;
	const { events } = log;
	const slips = decisionSlips(replay);
	const held: HeldTask[] = views.flatMap(({ facts, view }) => {
		const state = view.state;
		if (state?.state !== "held" || state.code === "halted") return [];
		const hold = controlPlaneEvents(facts.events).findLast(event => event.type === "task.held");
		return [{ ...taskItem(facts, view), code: state.code, seq: hold?.seq ?? 0, ts: hold?.ts ?? "" }];
	});
	const referenceOf = (task: HeldTask): string => (task.code === "factory_budget" ? "factory" : `lane:${task.lane}`);
	const cleared = (seq: number): boolean => events.some(event => event.type === "images.cleared" && event.actor === CONTROL_PLANE && event.seq > seq);
	const listed = new Set<string>();
	const holds: InterruptionSlip[] = [];
	const images: InterruptionSlip[] = [];
	const raisedNoAnswer: InterruptionSlip[] = [];
	for (const slip of slips.pending) {
		if (slip.category === "image_flagged") {
			if (!cleared(slip.seq)) images.push(slip);
		} else if (slip.category === "budget_hold") {
			const reference = slip.reference;
			const tasks = held.filter(task => referenceOf(task) === reference);
			if (reference === NOT_RECORDED || listed.has(reference) || tasks.length === 0) continue;
			listed.add(reference);
			holds.push({ ...slip, held: tasks });
		} else {
			raisedNoAnswer.push(slip);
		}
	}
	const factory = { scope: "factory", title: NOT_RECORDED, budget: gauge(checkout.factoryBudget, replay.ledger.spent("factory")), window: windowGauge(checkout.factoryWindow, asOf) };
	const scopes = [factory, ...lanes.filter(({ charter }) => charter.charter.open).map(({ line }) => ({ scope: `lane:${line.id}`, title: line.title, budget: line.budget, window: line.window }))];
	const reviews: NeedsYouItem[] = views.flatMap(({ facts, view }) => {
		// Its squash commit on main's first-parent history clears it before the log records the merge.
		if (view.state?.state !== "done" || view.tag.after?.kind === "merged on main") return [];
		const own = controlPlaneEvents(facts.events);
		const verified = own.findLast(event => event.type === "task.verified");
		const verdict = own.findLast(event => event.type === "verification.verdict");
		const criteria = verdict && isRecord(verdict.payload) && Array.isArray(verdict.payload.criteria) ? verdict.payload.criteria : undefined;
		const payload = facts.recorded && isRecord(facts.recorded.payload) ? facts.recorded.payload : {};
		const budget = taskBudget(payload.budget);
		return [
			{
				kind: "review" as const,
				...taskItem(facts, view),
				pullRequest: view.tag.pullRequest,
				met: criteria === undefined ? NOT_RECORDED : { met: criteria.filter(value => value === "met").length, of: criteria.length },
				budget: budget ? gauge(budget, replay.ledger.spent({ task: facts.id })) : NOT_RECORDED,
				seq: verified?.seq ?? 0,
				ts: verified?.ts ?? "",
			},
		];
	});
	const needsYou: NeedsYouItem[] = [
		...(log.chain.ok ? [] : [{ kind: "chain_broken" as const, seq: log.chain.seq, reason: log.chain.reason }]),
		...replay.halts.map(halt => ({ kind: "halt" as const, ...halt })),
		...scopes.filter(scope => scope.window === NOT_RECORDED || !scope.window.open).map(scope => ({ kind: "window" as const, scope: scope.scope, title: scope.title, window: scope.window })),
		...scopes.filter(scope => scope.budget.remaining.nanoUsd <= 0 || scope.budget.remaining.tokens <= 0).map(scope => ({ kind: "budget_spent" as const, scope: scope.scope, title: scope.title, budget: scope.budget })),
		...holds,
		...held.filter(task => !listed.has(referenceOf(task))).map(task => ({ kind: "held" as const, ...task })),
		...images,
		...slips.approvals,
		...reviews,
		...lanes
			.filter(({ charter, line }) => charter.charter.open && line.criteria.length > 0 && line.criteria.every(criterion => criterion.status === "built"))
			.map(({ line }) => ({ kind: "lane_built" as const, lane: line.id, title: line.title, criteria: line.criteria.length })),
	];
	return { needsYou, raisedNoAnswer, waitingQuietly: slips.waitingQuietly, interruptions: slips.interruptions };
}

/** Open approval requests and every interruption as slips, granted requests waiting quietly, and the interruption count. */
function decisionSlips(replay: Replay): { readonly approvals: readonly ApprovalSlip[]; readonly pending: readonly InterruptionSlip[]; readonly waitingQuietly: readonly QuietItem[]; readonly interruptions: InterruptionCount } {
	const { events } = replay.input.log;
	const requested = controlPlane(events, "approval.requested");
	const approvals: ApprovalSlip[] = openRequests(replay.channel).map(record => {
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
	const pending = controlPlane(events, "interruption.pending").map((event): InterruptionSlip => {
		const payload = isRecord(event.payload) ? event.payload : {};
		const options = Array.isArray(payload.options) ? payload.options.filter(option => typeof option === "string") : [];
		// A payload's fields are JSON: `isRecord` only forgot it.
		const evidence = payload.evidence as JsonValue | undefined;
		return {
			kind: "interruption",
			seq: event.seq,
			ts: event.ts,
			category: text(payload.category),
			reference: text(payload.reference),
			decision: text(payload.decision),
			options: Array.isArray(payload.options) && options.length === payload.options.length ? options : NOT_RECORDED,
			recommendation: text(payload.recommendation),
			evidence: evidence ?? NOT_RECORDED,
			issue: deliveries.get(event.seq) ?? NOT_RECORDED,
			replies: NOT_RECORDED,
			expires: NOT_RECORDED,
			held: [],
		};
	});
	const waitingQuietly: QuietItem[] = [];
	for (const record of replay.channel.requests.values()) {
		if (record.closed || record.outcome !== undefined || record.decision?.kind !== "granted") continue;
		waitingQuietly.push({ request: record.request, task: record.task, issue: record.issue, approver: record.decision.approver, until: record.decision.until });
	}
	const approvalRequests = requested.length;
	const haltReports = controlPlane(events, "halt.reported").length;
	const interruptions: InterruptionCount = { total: approvalRequests + pending.length + haltReports, approvalRequests, pending: pending.length, haltReports, time: NOT_RECORDED };
	return { approvals: approvals.sort((a, b) => a.seq - b.seq), pending, waitingQuietly, interruptions };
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

/** Red reasons for an open scope's budget spent, or its window closed or not given, which refuses every task (L-0027). A closed lane runs nothing, and needs nothing. */
function budgetReasons(whose: string, budget: BudgetGauge, window: Recorded<WindowGauge>, open: boolean): LampReason[] {
	if (!open) return [];
	const reasons: LampReason[] = [];
	if (budget.remaining.nanoUsd <= 0) reasons.push({ color: "red", text: `${whose} money budget is spent.` });
	if (budget.remaining.tokens <= 0) reasons.push({ color: "red", text: `${whose} token budget is spent.` });
	if (open && window === NOT_RECORDED) reasons.push({ color: "red", text: `${whose} wall-clock window is not given, so every task is refused.` });
	else if (open && window !== NOT_RECORDED && !window.open) reasons.push({ color: "red", text: `${whose} wall-clock window closed on ${window.closes}, so every task is refused.` });
	return reasons;
}

/** A halt in force, as a red reason with the `halt.raised` that put it in force. */
function haltReason(halt: HaltInForce): LampReason {
	return { color: "red", text: `A halt of ${scopeWords(halt.scope)} is in force.`, fact: `halt in force: ${halt.scope}`, seq: halt.seq };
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

/** A budget as `task.recorded` and `verification.started` write it, in US dollars and tokens. */
function taskBudget(value: unknown): Amount | undefined {
	if (!isRecord(value) || typeof value.money_usd !== "number" || typeof value.tokens !== "number") return undefined;
	return { nanoUsd: Math.round(value.money_usd * NANO_PER_USD), tokens: value.tokens };
}

/**
 * The newest notable events, newest first, at most ten. A session or hand run that ended because it submitted
 * says what its `change.submitted` already says, so it is left out when that submission is listed too.
 */
function recentEvents(events: readonly LoggedEvent[]): LoggedEvent[] {
	const notable = events.filter(event => NOTABLE_TYPES.includes(event.type)).reverse();
	const listed: LoggedEvent[] = [];
	for (let index = 0; index < notable.length && listed.length < RECENT; index += 1) {
		const event = notable[index] as LoggedEvent;
		const endedSubmitting = (event.type === "task.session_ended" || event.type === "task.run_ended") && isRecord(event.payload) && event.payload.reason === "submitted";
		const submission = endedSubmitting ? notable.findIndex((candidate, at) => at > index && candidate.type === "change.submitted" && candidate.task === event.task) : -1;
		// Its submission is listed when the slots left reach it, counting every event between as listed.
		if (submission !== -1 && listed.length + (submission - index - 1) < RECENT) continue;
		listed.push(event);
	}
	return listed;
}

/**
 * The merged pull request whose squash commit, ending "(#N)", main's first-parent history holds: it is merged, whether
 * or not the log records it yet. Only a pull request on the task's own repository counts: "(#N)" names no repository.
 */
function mergedOnMain(checkout: Checkout, pullRequest: Recorded<string>, repo: string | undefined): MergedPullRequest | undefined {
	const match = pullRequest === NOT_RECORDED ? null : /\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(pullRequest);
	if (match === null || repo === undefined || match[1]?.toLowerCase() !== repo || checkout.history === NOT_RECORDED) return undefined;
	return checkout.history.pullRequests.find(pr => pr.number === Number(match[2]));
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

/** A decision record's number, from its file name. */
function decisionNumber(decision: MarkdownFile): string {
	return decision.file.split("/").pop()?.slice(0, 4) ?? decision.file;
}

function decisionTitle(decision: MarkdownFile): Recorded<string> {
	return /^# \d{4}: (.+)$/m.exec(decision.text)?.[1]?.trim() ?? NOT_RECORDED;
}

function controlPlane(events: readonly LoggedEvent[], type: string): LoggedEvent[] {
	return events.filter(event => event.type === type && event.actor === CONTROL_PLANE);
}

function controlPlaneEvents(events: readonly LoggedEvent[]): LoggedEvent[] {
	return events.filter(event => event.actor === CONTROL_PLANE);
}

function codeOf(event: LoggedEvent): string {
	return isRecord(event.payload) && typeof event.payload.code === "string" ? event.payload.code : NOT_RECORDED;
}

function text(value: unknown): Recorded<string> {
	return typeof value === "string" && value !== "" ? value : NOT_RECORDED;
}

function numberOf(value: unknown): Recorded<number> {
	return typeof value === "number" && Number.isFinite(value) ? value : NOT_RECORDED;
}

function strings(value: unknown): Recorded<readonly string[]> {
	return Array.isArray(value) && value.every(item => typeof item === "string") ? value : NOT_RECORDED;
}

function sortLanes(lanes: readonly CharterFile[]): CharterFile[] {
	const priority = (charter: CharterFile): number => (typeof charter.front?.priority === "number" ? charter.front.priority : Number.POSITIVE_INFINITY);
	return [...lanes].sort((a, b) => priority(a) - priority(b) || a.id.localeCompare(b.id));
}
