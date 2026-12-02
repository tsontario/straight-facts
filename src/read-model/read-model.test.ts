import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type EventInput } from "../event-log/event-log";
import { CHECKOUT_ROOT, loadCheckout, type Checkout } from "./checkout";
import { readLog, ReplayError } from "./log";
import { flow, halt, home, lane, ledger, ProjectionError, rules, STATIONS, SUPERVISING_LAWS, task, type ReadModelInput } from "./projections";
import { APPROVER, AS_OF, EVENTS, eventTime, PULL_REQUEST, recordLog, writeCheckout } from "./test-support";
import { NOT_RECORDED, type LaneLine, type TaskTag } from "./types";

let dir: string;
let logPath: string;
let checkout: Checkout;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "sf-read-model-"));
	logPath = join(dir, "events.sqlite");
	writeCheckout(join(dir, "checkout"));
	checkout = await loadCheckout(join(dir, "checkout"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** The read model's input: the log, recorded with `events` the first time a test asks, up to `at`; the checkout; the test's time. */
function input(at?: number, events: readonly EventInput[] = EVENTS): ReadModelInput {
	if (!existsSync(logPath)) recordLog(logPath, events);
	return { log: readLog(logPath, at), checkout, asOf: AS_OF };
}

const usd = (dollars: number): number => Math.round(dollars * 1_000_000_000);
const chain21 = { ok: true, count: 21 } as const;

const t1: TaskTag = {
	id: "t-1",
	title: "Write the alpha docs.",
	kind: "docs",
	repo: "Owner/Repo",
	state: { state: "submitted" },
	station: "Gates",
	// Its refused submission (event 6) no longer lights it: it submitted since (event 8).
	lamp: { color: "blue", reasons: [{ color: "blue", text: "It asks for your approval on approvals issue #41.", fact: "approval.requested: req-1" }] },
	serves: NOT_RECORDED,
	verdicts: [],
	pullRequest: PULL_REQUEST,
	// Run by hand, and nothing recorded of its pull request after it submitted.
	after: { kind: "run by hand", seq: 8, ts: eventTime(8) },
};

const t2: TaskTag = {
	id: "t-2",
	title: "Fix the alpha index.",
	kind: "docs",
	repo: "Owner/Repo",
	state: { state: "working" },
	station: "Cells",
	lamp: {
		color: "green",
		reasons: [
			{ color: "green", text: "A session is working on it.", fact: "working", seq: 13 },
			{ color: "green", text: "Its session's sandbox is running: no stop is recorded.", fact: "t-2 sandbox.started; no sandbox.stopped", seq: 13 },
		],
	},
	serves: NOT_RECORDED,
	verdicts: [],
	pullRequest: NOT_RECORDED,
	after: null,
};

/** A criterion from a checkout with no git history: no pull request is known, and no task serves it. */
const unknown = (number: number, title: string, text: string): LaneLine["criteria"][number] => ({ number, title, text, status: NOT_RECORDED, met: NOT_RECORDED, decisions: [], pullRequests: [], tasks: [], problems: [] });
const noProgress = { notStarted: 0, inProgress: 0, built: 0, notRecorded: 0, laneClosed: 0, met: NOT_RECORDED } as const;

const laneA: LaneLine = {
	id: "lane-a",
	title: "Alpha",
	status: "open",
	closed: null,
	priority: 1,
	lamp: {
		color: "blue",
		reasons: [
			{ color: "blue", text: "t-1: It asks for your approval on approvals issue #41.", fact: "approval.requested: req-1" },
			{ color: "green", text: "t-2: A session is working on it.", fact: "working", seq: 13 },
			{ color: "green", text: "t-2: Its session's sandbox is running: no stop is recorded.", fact: "t-2 sandbox.started; no sandbox.stopped", seq: 13 },
		],
	},
	quiet: false,
	// r1 settled at $0.12 and 600 tokens; r2 never settled, so it counts in full.
	budget: { total: { nanoUsd: usd(10), tokens: 1_000_000 }, spent: { nanoUsd: usd(0.15), tokens: 700 }, remaining: { nanoUsd: usd(9.85), tokens: 999_300 } },
	window: { start: "2026-11-01", weeks: 6, closes: "2026-12-13", daysLeft: 12, open: true },
	criteria: [unknown(1, "Alpha works.", "**Alpha works.** It is shown by a test.\n   - A detail that is not a criterion."), unknown(2, "Alpha is documented.", "Alpha is documented. In the docs.")],
	progress: { ...noProgress, notRecorded: 2 },
	breaker: NOT_RECORDED,
	recentDefects: NOT_RECORDED,
	openDecisions: 1,
	tasks: [t1, t2],
	// Recorded before `serves`: what they serve is not recorded, and they aren't upkeep.
	upkeep: [],
	servesNotRecorded: ["t-1", "t-2"],
};

const laneB: LaneLine = {
	id: "lane-b",
	title: "Beta",
	status: "open",
	closed: null,
	priority: 2,
	lamp: {
		color: "red",
		reasons: [
			{ color: "red", text: "A halt of lane lane-b is in force.", fact: "halt in force: lane:lane-b", seq: 17 },
			{ color: "red", text: "The lane's wall-clock window is not given, so every task is refused." },
		],
	},
	quiet: false,
	budget: { total: { nanoUsd: usd(5), tokens: 500_000 }, spent: { nanoUsd: 0, tokens: 0 }, remaining: { nanoUsd: usd(5), tokens: 500_000 } },
	window: NOT_RECORDED,
	criteria: [],
	progress: noProgress,
	breaker: NOT_RECORDED,
	recentDefects: NOT_RECORDED,
	openDecisions: 0,
	tasks: [
		{
			id: "t-3",
			title: NOT_RECORDED,
			kind: NOT_RECORDED,
			repo: NOT_RECORDED,
			state: NOT_RECORDED,
			station: NOT_RECORDED,
			lamp: { color: "amber", reasons: [{ color: "amber", text: "It was refused, so never recorded: the task file gives no acceptance criteria.", fact: "task.refused: no_criteria", seq: 14 }] },
			serves: NOT_RECORDED,
			verdicts: [],
			pullRequest: NOT_RECORDED,
			after: null,
		},
	],
	upkeep: [],
	servesNotRecorded: ["t-3"],
};

const laneC: LaneLine = {
	id: "lane-c",
	title: "Gamma",
	status: "closed",
	// Closed, its charter gives no closed date.
	closed: NOT_RECORDED,
	priority: 3,
	lamp: { color: "white", reasons: [] },
	quiet: true,
	budget: { total: { nanoUsd: usd(1), tokens: 1000 }, spent: { nanoUsd: 0, tokens: 0 }, remaining: { nanoUsd: usd(1), tokens: 1000 } },
	window: { start: "2026-10-01", weeks: 1, closes: "2026-10-08", daysLeft: 0, open: false },
	criteria: [],
	progress: noProgress,
	breaker: NOT_RECORDED,
	recentDefects: NOT_RECORDED,
	openDecisions: 0,
	tasks: [],
	upkeep: [],
	servesNotRecorded: [],
};

describe("the read model, rebuilt from a recorded log", () => {
	test("the Flow: every lane's line, the factory's halt, budget, supervision and lamp", () => {
		expect(flow(input())).toEqual({
			version: 5,
			room: "flow",
			log: { at: 21, head: 21, atTime: eventTime(21), chain: chain21 },
			asOf: AS_OF.toISOString(),
			lamp: {
				color: "red",
				reasons: [
					{ color: "red", text: "A halt of lane lane-b is in force.", fact: "halt in force: lane:lane-b", seq: 17 },
					// Blue for Home's Needs you, and only for it: the halt, lane-b's missing window and t-1's approval request.
					{ color: "blue", text: "3 things need you: see Home.", fact: "needs you: 3" },
					{ color: "green", text: "lane-a: t-2: A session is working on it.", fact: "working", seq: 13 },
					{ color: "red", text: "lane-b: A halt of lane lane-b is in force.", fact: "halt in force: lane:lane-b", seq: 17 },
				],
			},
			// The factory halt was lifted by an approver; the lift by someone off the roster lifts nothing.
			halts: [{ scope: "lane:lane-b", by: APPROVER, reason: "beta misbehaves", seq: 17, ts: eventTime(17) }],
			factory: {
				budget: { total: { nanoUsd: usd(100), tokens: 10_000_000 }, spent: { nanoUsd: usd(0.15), tokens: 700 }, remaining: { nanoUsd: usd(99.85), tokens: 9_999_300 } },
				window: { start: "2026-11-01", weeks: 12, closes: "2027-01-24", daysLeft: 54, open: true },
			},
			supervision: {
				inForce: true,
				laws: [
					{ id: "L-0001", enforcement: ["review"] },
					{ id: "L-0005", enforcement: ["ci"] },
					{ id: "L-0006", enforcement: ["advisory"] },
					{ id: "L-0024", enforcement: ["review", "ci"] },
					{ id: "L-0027", enforcement: NOT_RECORDED },
				],
			},
			stations: STATIONS,
			lanes: [laneA, laneB, laneC],
			needsYou: 3,
			interruptions: { total: 3, approvalRequests: 1, pending: 1, haltReports: 1, time: NOT_RECORDED },
		});
	});

	test("a replay shows the factory as of the event asked for, with the checkout as it is", () => {
		const projection = flow({ ...input(8), asOf: new Date(eventTime(8)) });
		expect(projection.log).toEqual({ at: 8, head: 21, atTime: eventTime(8), chain: chain21 });
		expect(projection.halts).toEqual([]);
		// lane-b's charter gives no window: it needs the approver from the start.
		expect(projection.needsYou).toBe(1);
		expect(projection.interruptions.total).toBe(0);
		expect(projection.lanes[0]?.tasks).toEqual([
			{
				...t1,
				state: { state: "working" },
				station: "Cells",
				after: null,
				lamp: {
					color: "green",
					reasons: [
						{ color: "green", text: "A session is working on it.", fact: "working", seq: 2 },
						{ color: "green", text: "Its session's sandbox is running: no stop is recorded.", fact: "t-1 sandbox.started; no sandbox.stopped", seq: 2 },
					],
				},
			},
		]);
		expect(projection.lanes[0]?.budget.spent).toEqual({ nanoUsd: usd(0.15), tokens: 700 });
		expect(projection.lanes[0]?.window).toEqual({ start: "2026-11-01", weeks: 6, closes: "2026-12-13", daysLeft: 12, open: true });
		expect(projection.lanes[1]?.lamp.reasons).toEqual([{ color: "red", text: "The lane's wall-clock window is not given, so every task is refused." }]);
		expect(flow({ ...input(0), asOf: AS_OF }).lanes.flatMap(line => line.tasks)).toEqual([]);
	});

	test("a lane's screen: its line and its charter as written", () => {
		const projection = lane(input(), "lane-a");
		expect(projection).toEqual({
			version: 5,
			room: "lane",
			log: { at: 21, head: 21, atTime: eventTime(21), chain: chain21 },
			asOf: AS_OF.toISOString(),
			lane: laneA,
			charter: {
				sponsor: APPROVER,
				opened: "2026-11-01",
				closed: NOT_RECORDED,
				goal: "Make alpha.",
				successCriteria: "1. **Alpha works.** It is shown by a test.\n   - A detail that is not a criterion.\n2. Alpha is documented. In the docs.",
				scope: "Alpha only.",
			},
		});
		expect(lane(input(), "lane-b").charter).toEqual({ sponsor: NOT_RECORDED, opened: "YYYY-MM-DD", closed: NOT_RECORDED, goal: "Make beta.", successCriteria: NOT_RECORDED, scope: NOT_RECORDED });
		expect(() => lane(input(), "lane-z")).toThrow(new ProjectionError("no lane charter with id lane-z"));
	});

	test("a task's traveler: what was recorded, each state with its event, sessions, spend and pull request", () => {
		expect(task(input(), "t-1")).toEqual({
			version: 5,
			room: "task",
			log: { at: 21, head: 21, atTime: eventTime(21), chain: chain21 },
			asOf: AS_OF.toISOString(),
			id: "t-1",
			lane: "lane-a",
			recorded: {
				by: APPROVER,
				seq: 1,
				ts: eventTime(1),
				title: "Write the alpha docs.",
				repo: "Owner/Repo",
				kind: "docs",
				base: "c0ffee",
				model: "model-x",
				deadlineMinutes: 10,
				deadline: NOT_RECORDED,
				instructions: "\n  Write the alpha docs.  \nThen link them.",
				serves: NOT_RECORDED,
				acceptance: [
					{ number: 1, text: "docs exist", verdict: NOT_RECORDED },
					{ number: 2, text: "docs are linked", verdict: NOT_RECORDED },
				],
			},
			state: { state: "submitted" },
			station: "Gates",
			lamp: t1.lamp,
			stamps: [
				{ state: { state: "queued" }, station: "Orders", seq: 1, ts: eventTime(1) },
				{ state: { state: "working" }, station: "Cells", seq: 2, ts: eventTime(2) },
				{ state: { state: "submitted" }, station: "Gates", seq: 11, ts: eventTime(11) },
			],
			// A hand run recorded no session events: its sandbox is its session.
			sessions: [
				{
					seq: 2,
					started: eventTime(2),
					number: NOT_RECORDED,
					purpose: NOT_RECORDED,
					minutes: NOT_RECORDED,
					model: "model-x",
					deadline: "2026-12-01T10:11:00.000Z",
					sandbox: { seq: 2, ts: eventTime(2) },
					stop: { seq: 10, ts: eventTime(10), reason: "exited", exitCode: 0 },
					ended: NOT_RECORDED,
					elapsedMs: 480_000,
					spent: { nanoUsd: usd(0.15), tokens: 700 },
				},
			],
			budget: { total: { nanoUsd: usd(2), tokens: 2_000_000 }, spent: { nanoUsd: usd(0.15), tokens: 700 }, remaining: { nanoUsd: usd(1.85), tokens: 1_999_300 } },
			gates: [],
			verifications: [],
			verified: NOT_RECORDED,
			closed: NOT_RECORDED,
			pullRequest: PULL_REQUEST,
			after: { kind: "run by hand", seq: 8, ts: eventTime(8) },
			endReason: "submitted",
			events: EVENTS.slice(0, 11).map((event, index) => ({ seq: index + 1, type: event.type, actor: event.actor, task: "t-1" })),
		});
	});

	test("what the log lacks is not recorded: a stop, a pull request, an end, and everything of a task never recorded", () => {
		const running = task(input(), "t-2");
		expect(running.sessions).toEqual([
			{
				seq: 13,
				started: eventTime(13),
				number: NOT_RECORDED,
				purpose: NOT_RECORDED,
				minutes: NOT_RECORDED,
				model: "model-x",
				deadline: "2026-12-01T10:22:00.000Z",
				sandbox: { seq: 13, ts: eventTime(13) },
				stop: NOT_RECORDED,
				ended: NOT_RECORDED,
				elapsedMs: AS_OF.getTime() - Date.parse(eventTime(13)),
				spent: { nanoUsd: 0, tokens: 0 },
			},
		]);
		expect([running.pullRequest, running.endReason]).toEqual([NOT_RECORDED, NOT_RECORDED]);
		const refused = task(input(), "t-3");
		expect([refused.recorded, refused.state, refused.station, refused.budget, refused.pullRequest, refused.endReason]).toEqual([NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOT_RECORDED]);
		expect(refused.lane).toBe("lane-b");
		expect(() => task(input(), "t-9")).toThrow(new ProjectionError("no event names task t-9"));
	});

	test("Home: what needs you, what moves, what waits quietly, what is raised with no answer, and the count", () => {
		const granted: EventInput[] = [
			...EVENTS,
			{ type: "approval.requested", actor: "control-plane", lane: "lane-a", task: "t-2", payload: { request: "req-2", issue: 44, action: { kind: "budget_raise", money_usd: 2, tokens: 0 }, cites: [] } },
			{ type: "approval.granted", actor: APPROVER, lane: "lane-a", task: "t-2", payload: { request: "req-2", comment: 900, until: "2026-12-05" } },
		];
		const projection = home(input(undefined, granted));
		expect([projection.version, projection.room, projection.log, projection.asOf]).toEqual([5, "home", { at: 23, head: 23, atTime: eventTime(23), chain: { ok: true, count: 23 } }, AS_OF.toISOString()]);
		expect(projection.needsYou).toEqual([
			{ kind: "halt", scope: "lane:lane-b", by: APPROVER, reason: "beta misbehaves", seq: 17, ts: eventTime(17) },
			{ kind: "window", scope: "lane:lane-b", title: "Beta", window: NOT_RECORDED },
			{
				kind: "approval",
				request: "req-1",
				task: "t-1",
				lane: "lane-a",
				seq: 9,
				ts: eventTime(9),
				issue: 41,
				action: "raise the task's budget by $1 and 1000 tokens",
				decision: NOT_RECORDED,
				options: NOT_RECORDED,
				recommendation: NOT_RECORDED,
				evidence: NOT_RECORDED,
				replies: ["/approve until YYYY-MM-DD", "/refuse"],
				expires: NOT_RECORDED,
				cites: [],
			},
		]);
		// Nothing answers a stale image pin's interruption: it is raised with no answer, and needs you for nothing.
		expect(projection.raisedNoAnswer).toEqual([
			{
				kind: "interruption",
				seq: 15,
				ts: eventTime(15),
				category: "image_pin_stale",
				reference: "img-s",
				decision: "Repin the sandbox image?",
				options: ["Repin now", "Wait"],
				recommendation: "Repin now",
				evidence: { age_days: 40 },
				issue: 42,
				replies: NOT_RECORDED,
				expires: NOT_RECORDED,
				held: [],
			},
		]);
		expect(projection.waitingQuietly).toEqual([{ request: "req-2", task: "t-2", issue: 44, approver: APPROVER, until: "2026-12-05" }]);
		expect(projection.interruptions).toEqual({ total: 4, approvalRequests: 2, pending: 1, haltReports: 1, time: NOT_RECORDED });
		expect(projection.lanes.map(row => [row.id, row.criteria, row.built, row.open.map(criterion => criterion.number)])).toEqual([
			["lane-a", 2, 0, [1, 2]],
			["lane-b", 0, 0, []],
		]);
		expect(projection.closedLanes).toEqual([{ id: "lane-c", title: "Gamma", closed: NOT_RECORDED }]);
		// Before its delivery, an interruption has no issue.
		expect(home(input(15)).raisedNoAnswer.at(-1)).toMatchObject({ kind: "interruption", issue: NOT_RECORDED });
	});

	test("the Stop room: the halts in force, the scopes, and the sessions a halt would stop", () => {
		expect(halt(input())).toEqual({
			version: 5,
			room: "halt",
			log: { at: 21, head: 21, atTime: eventTime(21), chain: chain21 },
			inForce: [{ scope: "lane:lane-b", by: APPROVER, reason: "beta misbehaves", seq: 17, ts: eventTime(17) }],
			scopes: ["factory", "lane:lane-a", "lane:lane-b", "lane:lane-c", "repo:owner/repo"],
			sessions: [{ task: "t-2", session: "t-2", lane: "lane-a", repo: "owner/repo", seq: 13, started: eventTime(13) }],
		});
		expect(halt(input(18)).inForce.map(entry => entry.scope)).toEqual(["factory", "lane:lane-b"]);
	});

	test("a halt in force shows its scope's newest raise", () => {
		const read = input(undefined, [...EVENTS, { type: "halt.raised", actor: APPROVER, payload: { scope: "lane:lane-b", reason: "again" } }]);
		expect(halt(read).inForce).toEqual([{ scope: "lane:lane-b", by: APPROVER, reason: "again", seq: 22, ts: eventTime(22) }]);
	});

	test("each session's spend is the spend recorded between its start and its stop", () => {
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const reserve = (reservation: string, tokens: number): EventInput => ({ ...cp, type: "model.reserved", payload: { reservation, model: "model-x", counted_input: 1, max_tokens: 1, reserved_nano_usd: tokens, reserved_tokens: tokens } });
		const read = input(undefined, [
			EVENTS[0] as EventInput,
			reserve("before", 1),
			{ ...cp, type: "sandbox.started", payload: {} },
			reserve("first", 10),
			{ ...cp, type: "sandbox.stopped", payload: { reason: "exited", exit_code: 1 } },
			reserve("between", 100),
			{ ...cp, type: "sandbox.started", payload: {} },
			reserve("second", 1000),
		]);
		const sessions = task(read, "t-1").sessions;
		expect(sessions.map(session => [session.seq, session.spent.tokens, session.stop === NOT_RECORDED ? NOT_RECORDED : session.stop.exitCode])).toEqual([
			[3, 10, 1],
			[7, 1000, NOT_RECORDED],
		]);
		expect(task(read, "t-1").budget).toMatchObject({ spent: { nanoUsd: 1111, tokens: 1111 } });
	});

	test("the Ledger: the log up to the event, filtered by type, task and lane, newest last", () => {
		const snapshot = input().log;
		const all = ledger(snapshot);
		const writer = EventLog.open(logPath);
		expect(all.events).toEqual([...writer.read()]);
		writer.close();
		expect(ledger(snapshot, { type: "halt.raised" }).events.map(event => event.seq)).toEqual([17, 18]);
		expect(ledger(snapshot, { task: "t-1", type: "model.reserved" }).events.map(event => event.seq)).toEqual([3, 5]);
		expect(ledger(snapshot, { lane: "lane-b" }).events.map(event => event.seq)).toEqual([14]);
		const newest = ledger(snapshot, { task: "t-1", limit: 2 });
		expect([newest.matched, newest.events.map(event => event.seq)]).toEqual([11, [10, 11]]);
		expect(ledger(readLog(logPath, 4)).events.map(event => event.seq)).toEqual([1, 2, 3, 4]);
		expect(ledger(snapshot).log).toEqual({ at: 21, head: 21, atTime: eventTime(21), chain: chain21 });
	});

	test("the Rulebook: laws with their enforcement, L-0037's five, amendments and decisions, from the checkout", () => {
		const projection = rules(checkout);
		expect(projection.laws).toEqual([
			{ id: "L-0001", title: "Core", status: "active", enforcement: ["review"], supervising: true, file: "laws/L-0001-core.md" },
			{ id: "L-0005", title: "Halt", status: "active", enforcement: ["ci"], supervising: true, file: "laws/L-0005-halt.md" },
			{ id: "L-0006", title: "Reserved", status: "active", enforcement: ["advisory"], supervising: true, file: "laws/L-0006-reserved.md" },
			{ id: "L-0024", title: "Sandbox", status: "active", enforcement: ["review", "ci"], supervising: true, file: "laws/L-0024-sandbox.md" },
			{ id: "L-0037", title: "Supervision", status: "active", enforcement: ["advisory"], supervising: false, file: "laws/L-0037-supervision.md" },
		]);
		expect(projection.supervision.inForce).toBe(true);
		expect(projection.amendments).toEqual([
			{ id: "A-0001", title: "First", kind: "law", status: "approved", proposed: "2026-11-01", approved: "2026-11-02", file: "amendments/0001-first.md" },
			{ id: "A-0002", title: "Second", kind: "constitution", status: "proposed", proposed: "2026-11-30", approved: NOT_RECORDED, file: "amendments/0002-second.md" },
		]);
		expect(projection.decisions).toEqual([
			{ number: "0001", title: "The first decision", status: "accepted 2026-11-27", file: "docs/decisions/0001-one.md" },
			{ number: "0002", title: "The second decision", status: NOT_RECORDED, file: "docs/decisions/0002-two.md" },
		]);
	});

	test("supervision lifts only when each of the five lists its enforcement, all of it in force", () => {
		const law = (id: string, enforcement: unknown): Checkout["laws"][number] => ({ file: `laws/${id}.md`, front: { id, enforcement }, text: "" });
		const enforced = SUPERVISING_LAWS.map(id => law(id, ["ci"]));
		expect(rules({ ...checkout, laws: enforced }).supervision.inForce).toBe(false);
		expect(rules({ ...checkout, laws: [...enforced.slice(0, 4), law("L-0027", ["runtime", "review"])] }).supervision.inForce).toBe(false);
		for (const enforcement of [["advisory"], [], ["planned"], ["adivsory"], ["ci", "advisory"], "ci", undefined]) {
			expect([enforcement, rules({ ...checkout, laws: [...enforced.slice(0, 4), law("L-0027", enforcement)] }).supervision.inForce]).toEqual([enforcement, true]);
		}
		expect(rules({ ...checkout, laws: enforced.slice(0, 4) }).supervision.inForce).toBe(true);
	});

	test("L-0037 §1 names exactly the five laws the read model waits on", () => {
		const text = readFileSync(join(CHECKOUT_ROOT, "laws/L-0037-bootstrap-supervision.md"), "utf8");
		const clause = /^1\. While any of (.*?) has `enforcement: \[advisory\]`/m.exec(text)?.[1] ?? "";
		expect([...clause.matchAll(/\[(L-\d{4})\]/g)].map(match => match[1])).toEqual([...SUPERVISING_LAWS]);
	});

	test("the real checkout gives every law its enforcement and every decision its title and status", async () => {
		const projection = rules(await loadCheckout());
		expect(projection.laws.length).toBeGreaterThan(30);
		expect(projection.laws.filter(entry => entry.enforcement === NOT_RECORDED || entry.title === NOT_RECORDED)).toEqual([]);
		expect(projection.decisions.filter(entry => entry.title === NOT_RECORDED || entry.status === NOT_RECORDED)).toEqual([]);
		expect(projection.supervision.laws.map(entry => entry.id)).toEqual([...SUPERVISING_LAWS]);
	});

	test("every projection is plain JSON: what --json prints is the projection itself", () => {
		const read = input();
		for (const projection of [home(read), flow(read), lane(read, "lane-a"), task(read, "t-1"), ledger(read.log), halt(read), rules(checkout)]) {
			expect(JSON.parse(JSON.stringify(projection))).toEqual(projection);
		}
	});
});

describe("lamps and stations", () => {
	const base = EVENTS.slice(0, 1);

	test("a task closed not done is off the line and amber, and no longer lights its lane", () => {
		const read = input(undefined, [...base, { type: "task.run_ended", actor: "control-plane", lane: "lane-a", task: "t-1", payload: { reason: "deadline", pull_request: null, follow_ups: 0 } }]);
		const tag = flow(read).lanes[0]?.tasks[0];
		expect([tag?.station, tag?.state, tag?.lamp]).toEqual([
			"off the line",
			{ state: "closed", outcome: "not_done", reason: "deadline" },
			{ color: "amber", reasons: [{ color: "amber", text: "Closed without being done: its sessions used all the minutes it was given.", fact: "task.closed: not_done, deadline", seq: 2 }] },
		]);
		expect(flow(read).lanes[0]?.lamp).toEqual({ color: "white", reasons: [] });
		expect(flow(read).lanes[0]?.quiet).toBe(true);
	});

	test("a halt of a task's repository stops the task, and a queued task waits at Orders", () => {
		const read = input(undefined, [...base, { type: "halt.raised", actor: APPROVER, payload: { scope: "repo:owner/repo", reason: "" } }]);
		const line = flow(read).lanes[0];
		expect(line?.tasks[0]?.station).toBe("Orders");
		expect(line?.tasks[0]?.lamp).toEqual({ color: "red", reasons: [{ color: "red", text: "A halt of repository owner/repo is in force.", fact: "halt in force: repo:owner/repo", seq: 2 }] });
		expect(line?.lamp.color).toBe("red");
		expect(line?.quiet).toBe(false);
	});

	test("a spent budget stops its open lane and the factory; a closed lane's needs nothing, and lights nothing", () => {
		const reserve = (lane: string, task: string, nanoUsd: number, tokens: number): EventInput => ({
			type: "model.reserved",
			actor: "control-plane",
			lane,
			task,
			payload: { reservation: `r-${lane}`, model: "model-x", counted_input: 1, max_tokens: 1, reserved_nano_usd: nanoUsd, reserved_tokens: tokens },
		});
		const read = input(undefined, [reserve("lane-c", "t-9", 0, 1000), reserve("lane-a", "t-8", usd(100), 0)]);
		const projection = flow(read);
		expect(projection.lanes[2]?.lamp).toEqual({ color: "white", reasons: [] });
		expect(projection.lanes[0]?.lamp.reasons).toEqual([{ color: "red", text: "The lane's money budget is spent." }]);
		expect(projection.lamp.reasons.slice(0, 1)).toEqual([{ color: "red", text: "The factory's money budget is spent." }]);
		expect(projection.factory.budget.remaining).toEqual({ nanoUsd: 0, tokens: 10_000_000 - 1000 });
	});

	test("a window is open until it closes, as record decides, and a closed one stops an open lane", () => {
		const read = input(0);
		const early = flow({ ...read, asOf: new Date("2026-10-15T00:00:00Z") }).lanes[0];
		expect(early?.window).toEqual({ start: "2026-11-01", weeks: 6, closes: "2026-12-13", daysLeft: 59, open: true });
		expect(early?.lamp).toEqual({ color: "white", reasons: [] });
		const later = flow({ ...read, asOf: new Date("2026-12-12T00:00:01Z") }).lanes[0];
		expect(later?.window).toEqual({ start: "2026-11-01", weeks: 6, closes: "2026-12-13", daysLeft: 1, open: true });
		const closed = flow({ ...read, asOf: new Date("2026-12-13T00:00:00Z") }).lanes[0];
		expect(closed?.window).toEqual({ start: "2026-11-01", weeks: 6, closes: "2026-12-13", daysLeft: 0, open: false });
		expect(closed?.lamp).toEqual({ color: "red", reasons: [{ color: "red", text: "The lane's wall-clock window closed on 2026-12-13, so every task is refused." }] });
	});

	test("a task passes Gates, Assay and Dock to Main as its events record it, lit green while it is worked on and blue while it awaits review", () => {
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const read = input(undefined, [
			...base,
			{ ...cp, type: "task.session_started", payload: { role: "doer" } },
			{ ...cp, type: "change.submitted", payload: { commit: "c1", pull_request: PULL_REQUEST } },
			{ ...cp, type: "task.session_ended", payload: {} },
			{ ...cp, type: "gate.result", payload: { gate: "tests", ok: true } },
			{ ...cp, type: "verification.started", payload: {} },
			{ ...cp, type: "task.verified", payload: { head: "c1" } },
			{ ...cp, type: "task.closed", payload: { outcome: "merged" } },
		]);
		expect(task(read, "t-1").stamps.map(stamp => [stamp.station, stamp.state.state, stamp.seq])).toEqual([
			["Orders", "queued", 1],
			["Cells", "working", 2],
			["Gates", "submitted", 4],
			["Gates", "gating", 5],
			["Assay", "verifying", 6],
			["Dock", "done", 7],
			["Main", "closed", 8],
		]);
		expect(task(read, "t-1").lamp).toEqual({ color: "white", reasons: [] });
		for (const [at, station, color] of [[5, "Gates", "green"], [6, "Assay", "green"], [7, "Dock", "blue"]] as const) {
			const tag = flow({ ...read, log: readLog(logPath, at) }).lanes[0]?.tasks[0];
			expect([at, tag?.station, tag?.lamp.color]).toEqual([at, station, color]);
		}
	});

	test("a lane whose only light is a task running is quiet", () => {
		const line = flow(input(undefined, [...base, { actor: "control-plane", lane: "lane-a", task: "t-1", type: "sandbox.started", payload: {} }])).lanes[0];
		expect([line?.lamp.color, line?.quiet]).toEqual(["green", true]);
	});

	test("a held task is stopped, and waits at its gates once it has submitted", () => {
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const read = input(undefined, [
			...base,
			{ ...cp, type: "task.session_started", payload: { role: "doer" } },
			{ ...cp, type: "change.submitted", payload: { commit: "c1", pull_request: PULL_REQUEST } },
			{ ...cp, type: "task.session_ended", payload: {} },
			{ ...cp, type: "task.held", payload: { code: "lane_budget" } },
		]);
		const projection = task(read, "t-1");
		expect(projection.stamps.map(stamp => [stamp.station, stamp.state.state, stamp.seq])).toEqual([
			["Orders", "queued", 1],
			["Cells", "working", 2],
			["Gates", "submitted", 4],
			["Gates", "held", 5],
		]);
		expect(projection.lamp).toEqual({ color: "red", reasons: [{ color: "red", text: "Held: what its next session may spend doesn't fit in what remains of its lane's budget.", fact: "task.held: lane_budget", seq: 5 }] });
	});

	test("events from anyone but the control plane move nothing, and only an approver records a task", () => {
		const read = input(undefined, [
			...base,
			{ type: "sandbox.started", actor: "@someone-else", lane: "lane-a", task: "t-1", payload: {} },
			{ type: "change.refused", actor: "@someone-else", lane: "lane-a", task: "t-1", payload: { code: "empty" } },
			{ ...(EVENTS[11] as EventInput), actor: "@someone-else" },
		]);
		expect(task(read, "t-1")).toMatchObject({ state: { state: "queued" }, station: "Orders", lamp: { color: "white", reasons: [] }, sessions: [] });
		expect(task(read, "t-2")).toMatchObject({ recorded: NOT_RECORDED, state: NOT_RECORDED, station: NOT_RECORDED });
		expect(flow(read).lanes[0]?.tasks.find(tag => tag.id === "t-2")).toMatchObject({ title: NOT_RECORDED, kind: NOT_RECORDED, repo: NOT_RECORDED });
	});
});

describe("what the log lacks is not recorded, never a default", () => {
	const first = EVENTS[0] as EventInput;
	const payload = first.payload as Record<string, never>;

	test("a recording from before deadline_minutes, an empty field, and a stop without its exit code", () => {
		const { deadline_minutes: _, ...older } = payload;
		const read = input(undefined, [
			{ ...first, payload: { ...older, deadline: "2026-12-01T10:10:00.000Z", kind: "" } },
			{ actor: "control-plane", lane: "lane-a", task: "t-1", type: "sandbox.started", payload: {} },
			{ actor: "control-plane", lane: "lane-a", task: "t-1", type: "sandbox.stopped", payload: {} },
		]);
		const projection = task(read, "t-1");
		expect(projection.recorded).toMatchObject({ deadlineMinutes: NOT_RECORDED, deadline: "2026-12-01T10:10:00.000Z", kind: NOT_RECORDED });
		expect(projection.sessions[0]?.stop).toEqual({ seq: 3, ts: eventTime(3), reason: NOT_RECORDED, exitCode: NOT_RECORDED });
		expect(projection.sessions[0]?.model).toBe(NOT_RECORDED);
		expect(flow(read).lanes[0]?.tasks[0]?.kind).toBe(NOT_RECORDED);
	});

	test("the time of event 0, which isn't an event", () => {
		expect(flow(input(0)).log).toEqual({ at: 0, head: 21, atTime: NOT_RECORDED, chain: chain21 });
	});
});

describe("reading the log", () => {
	test("refuses an event the log doesn't hold yet, and anything that isn't an event number", () => {
		recordLog(logPath);
		expect(() => readLog(logPath, 22)).toThrow(new ReplayError("the log holds 21 events, so there is no event 22"));
		expect(() => readLog(logPath, -1)).toThrow(ReplayError);
		expect(readLog(logPath, 21).at).toBe(21);
	});

	/** Edits the log from a second connection with its triggers dropped, as the event-log tests do. */
	function tamper(...statements: string[]): void {
		const db = new Database(logPath);
		for (const statement of statements) db.run(statement);
		db.close();
	}

	test("the head is the newest event the log holds, even past a break, and a position past the readable events has no time", () => {
		recordLog(logPath);
		tamper("DROP TRIGGER events_no_update", "UPDATE events SET payload = 'not json' WHERE seq = 6");
		const replay = flow({ ...input(12) });
		expect(replay.log).toEqual({ at: 12, head: 21, atTime: NOT_RECORDED, chain: { ok: false, seq: 6, reason: "payload is not JSON the log accepts" } });
		expect(input(12).log.events.map(event => event.seq)).toEqual([1, 2, 3, 4, 5]);
		tamper("DROP TRIGGER events_append_only", "INSERT INTO events (seq, id, ts, type, actor, payload, prev_hash, hash) VALUES (30, 'x', 't', 'a.b', 'someone', '{}', 'p', 'h')");
		expect(readLog(logPath).head).toBe(30);
	});
});
