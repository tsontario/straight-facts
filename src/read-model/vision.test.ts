import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventInput } from "../event-log/event-log";
import { loadCheckout, type Checkout } from "./checkout";
import { mergedPullRequests } from "./history";
import { readLog } from "./log";
import { flow, halt, lane, namedDecisions, ProjectionError, task, vision, type ReadModelInput } from "./projections";
import { AS_OF, eventTime, recordLog, VISION_EVENTS, writeCheckout, writeVisionCheckout } from "./test-support";
import { NOT_RECORDED, type CriterionProgress, type LaneLine, type MergedPullRequest } from "./types";

let dir: string;
let logPath: string;
let checkout: Checkout;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "sf-vision-"));
	logPath = join(dir, "events.sqlite");
	writeVisionCheckout(join(dir, "checkout"));
	checkout = await loadCheckout(join(dir, "checkout"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A log recorded with `events` at a path of its own, so a test can record several, read up to `at`. */
function input(events: readonly EventInput[] = VISION_EVENTS, at?: number): ReadModelInput {
	logPath = join(dir, `events-${crypto.randomUUID()}.sqlite`);
	recordLog(logPath, events);
	return { log: readLog(logPath, at), checkout, asOf: AS_OF };
}

const laneV = (read: ReadModelInput): LaneLine | undefined => vision(read).lanes.find(line => line.id === "lane-v");
const criterion = (read: ReadModelInput, number: number): CriterionProgress | undefined => laneV(read)?.criteria.find(entry => entry.number === number);
const cp = (type: string, task: string, payload: EventInput["payload"]): EventInput => ({ type, actor: "control-plane", lane: "lane-v", task, payload });

describe("main's history, as the checkout's git records it", () => {
	test("is main's first-parent line: a squash commit titled (#N) is a merged pull request, with its Serves and Builds lines", () => {
		const history = checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		// Eight commits on the first-parent line: the side branch's own commit, #99, is not on it.
		expect([history.ref, history.commits]).toEqual(["main", 8]);
		expect(history.pullRequests.map(pr => [pr.number, pr.title, pr.date])).toEqual([
			[5, "Part of step two (decision 0004, step 2a)", "2026-11-25T12:00:00.000Z"],
			[4, "Second step", "2026-11-24T12:00:00.000Z"],
			[3, "Write the vision docs", "2026-11-23T12:00:00.000Z"],
			[2, "Build the first step (decision 0003 step 1)", "2026-11-22T12:00:00.000Z"],
			[1, "Open lane-v", "2026-11-21T12:00:00.000Z"],
		]);
		expect(history.pullRequests.find(pr => pr.number === 3)).toMatchObject({
			serves: [
				{ lane: "lane-v", criterion: 2 },
				{ lane: "lane-zz", criterion: 1 },
				{ lane: "lane-v", criterion: 9 },
			],
			builds: [
				{ decision: "0009", step: "1" },
				{ decision: "0002", step: "1" },
			],
			malformed: ["Serves: lane-v two"],
		});
		// A body's line ending in CRLF still parses; an old title's step names what it builds.
		// #4 also carried a closed #90's step, as lanes/carried.toml records it.
		expect(history.pullRequests.find(pr => pr.number === 4)?.builds).toEqual([
			{ decision: "0003", step: "2" },
			{ decision: "0003", step: "9" },
			{ decision: "0004", step: "1", carries: 90 },
		]);
		expect(history.pullRequests.find(pr => pr.number === 5)?.builds).toEqual([{ decision: "0004", step: "2a" }]);
	});

	test("reads the convention's lines and the older titles, and ignores what doesn't parse", () => {
		const commit = (message: string) => ({ commit: "c", date: "2026-11-30T00:00:00.000Z", message });
		const prs = mergedPullRequests([
			commit("Run one recorded task by hand through the containment (lane-0002, criterion 1) (#28)"),
			commit("Deliver main (decision 0003, step 2) (#26)\n\nBuilds: decision 0003 step 2\nServes: lane-0002 #4\n  Serves:   lane-0003 #1  "),
			commit("Gate and verify (decision 0007 step 3) (#56)\n\nServes: lane-0002 #3, #2\nServes: #3\nBuilds: decision 7 step 3\nBuilds: decision 0007\nserves: lane-0002 #9"),
			commit("Not a pull request"),
			commit("Mentions (#12) mid-title, then more"),
			commit(""),
		]);
		expect(prs.map(pr => [pr.number, pr.serves, pr.builds, pr.malformed])).toEqual([
			[28, [{ lane: "lane-0002", criterion: 1 }], [], []],
			[26, [{ lane: "lane-0002", criterion: 4 }, { lane: "lane-0003", criterion: 1 }], [{ decision: "0003", step: "2" }], []],
			// Lines that start like a link and don't parse are ignored, and kept to be reported.
			[56, [], [{ decision: "0007", step: "3" }], ["Serves: lane-0002 #3, #2", "Serves: #3", "Builds: decision 7 step 3", "Builds: decision 0007", "serves: lane-0002 #9"]],
		]);
	});

	test("is not recorded for a checkout that isn't a git checkout, even inside one", async () => {
		const plain = join(dir, "checkout", "nested");
		writeCheckout(plain);
		expect((await loadCheckout(plain)).history).toBe(NOT_RECORDED);
	});
});

describe("the decisions a criterion names", () => {
	const link = (decision: string): string => `[decision ${decision}](../docs/decisions/${decision}-x.md)`;
	const named = (text: string) => Object.fromEntries(namedDecisions(text));

	test("are its linked decisions, whole, without a Built by sentence; a section citation names none", () => {
		expect(named(`Uses ${link("0002")} §5 and ${link("0003")}, and [decision 0004 §1](../docs/decisions/0004-x.md).`)).toEqual({ "0003": "every step" });
	});

	test("cite the steps written after a link: lists, ranges with a dash or a hyphen, and a step's part", () => {
		expect(named(`Built by ${link("0007")} steps 1 and 2.`)).toEqual({ "0007": [1, 2] });
		expect(named(`Built by ${link("0007")} step 3.`)).toEqual({ "0007": [3] });
		expect(named(`Built by ${link("0007")} steps 1–2.`)).toEqual({ "0007": [1, 2] });
		expect(named(`Built by ${link("0007")} steps 2-4.`)).toEqual({ "0007": [2, 3, 4] });
		expect(named(`Built by ${link("0007")} steps 1, 2 and 4.`)).toEqual({ "0007": [1, 2, 4] });
		expect(named(`Built by ${link("0002")} step 6b, and ${link("0003")}.`)).toEqual({ "0002": [6], "0003": "every step" });
		// Two citations of one decision cite what either cites; a whole link cites every step.
		expect(named(`Built by ${link("0007")} step 3 and ${link("0007")} step 1.`)).toEqual({ "0007": [1, 3] });
		expect(named(`Built by ${link("0007")} step 3 and ${link("0007")}.`)).toEqual({ "0007": "every step" });
	});

	test("read the charters' Built by sentences as #59 writes them", () => {
		const d7 = "[decision 0007](../docs/decisions/0007-orchestrator.md)";
		expect(named(`**An orchestrator runs tasks.** It takes a task recorded with its lane, and records each step as an event. Built by ${d7} steps 1 and 2.`)).toEqual({ "0007": [1, 2] });
		expect(named(`**A task is done only when it is verified.** Built by ${d7} step 3.`)).toEqual({ "0007": [3] });
		expect(
			named(
				"**Pull requests stay mergeable.** [Decision 0003](../docs/decisions/0003-branch-sync.md) is built: a task pull request that falls behind `main` is caught up. The tests listed in its build order are required CI checks. Built by [decision 0003](../docs/decisions/0003-branch-sync.md) steps 1–4.",
			),
		).toEqual({ "0003": [1, 2, 3, 4] });
		expect(
			named(
				[
					"**Agents run on omp or Claude Code, behind one interface.** Built by [decision 0006](../docs/decisions/0006-agent-runtimes.md) steps 1, 2, 3 and 5, as follows:",
					"   - omp runs behind one runtime interface.",
					"   - Agents on either runtime share memory and messages only through [decision 0001](../docs/decisions/0001-memory-and-messaging.md)'s tools.",
				].join("\n"),
			),
		).toEqual({ "0006": [1, 2, 3, 5] });
		expect(
			named(
				"**The approver can stop the factory from either surface, and neither surface does anything else.** Neither surface lifts a halt. Those stay on the approval channel ([decision 0002](../docs/decisions/0002-containment-runtime.md) §5). Built by [decision 0005](../docs/decisions/0005-console.md) steps 1 and 2.",
			),
		).toEqual({ "0005": [1, 2] });
	});

	test("are only those of its Built by sentences when it has one: other links are context", () => {
		// As lane-0002's criterion 6: decisions 0006 and 0001 linked as context, built by four steps of 0006.
		const text = [
			`**Agents run on omp or Claude Code, behind one interface.** ${link("0006")} is built:`,
			`   - Agents share memory only through ${link("0001")}'s tools. Built by ${link("0006")} steps 1, 2, 3 and 5.`,
			"   - Plan mode is not built, and this criterion doesn't wait for it.",
		].join("\n");
		expect(named(text)).toEqual({ "0006": [1, 2, 3, 5] });
		expect(named(`**Lead.** Built by ${link("0007")} steps 1 and 2. Built by ${link("0003")} step 4. See ${link("0001")}.`)).toEqual({ "0007": [1, 2], "0003": [4] });
	});
});

describe("each lane criterion, by the work linked to it", () => {
	test("is not started, in progress or built, and never met", () => {
		const read = input();
		const statuses = laneV(read)?.criteria.map(entry => [entry.number, entry.status, entry.met]);
		expect(statuses).toEqual([
			[1, "not started", NOT_RECORDED],
			[2, "in progress", NOT_RECORDED],
			[3, "built", NOT_RECORDED],
			[4, "in progress", NOT_RECORDED],
			[5, "in progress", NOT_RECORDED],
			// Built by the one step it cites, whatever its context links.
			[6, "built", NOT_RECORDED],
			// A cited step the build order lacks is never built.
			[7, "in progress", NOT_RECORDED],
		]);
		expect(laneV(read)?.progress).toEqual({ notStarted: 1, inProgress: 4, built: 2, notRecorded: 0, met: NOT_RECORDED });
		// Nothing anywhere in the projection says met.
		expect(JSON.stringify(vision(read))).not.toMatch(/"(status|met)":"met"/);
	});

	test("shows its evidence: merged pull requests and how they link, tasks with their verdicts, and each decision's steps", () => {
		const read = input();
		expect(criterion(read, 1)).toMatchObject({ decisions: [], pullRequests: [], tasks: [] });
		expect(criterion(read, 2)?.pullRequests).toEqual([{ number: 3, title: "Write the vision docs", date: "2026-11-23T12:00:00.000Z", via: ["Serves"] }]);
		expect(criterion(read, 2)?.tasks.map(tag => tag.id)).toEqual(["t-v2", "t-v4"]);
		expect(criterion(read, 3)?.decisions).toEqual([
			{
				decision: "0003",
				title: "The third decision",
				cited: "every step",
				steps: [
					{ step: 1, title: "First", builtBy: [{ number: 2, step: "1" }], built: true },
					{ step: 2, title: "Second", builtBy: [{ number: 4, step: "2" }], built: true },
				],
				built: true,
			},
		]);
		expect(criterion(read, 6)?.decisions).toEqual([{ decision: "0004", title: "The fourth decision", cited: [2], steps: [{ step: 2, title: "Two", builtBy: [{ number: 5, step: "2a" }], built: true }], built: true }]);
		expect(criterion(read, 6)?.pullRequests.map(pr => [pr.number, pr.via])).toEqual([[5, ["decision 0004 step 2a"]]]);
		// A pull request naming step 9 doesn't build a step the build order lacks.
		expect(criterion(read, 7)?.decisions[0]).toMatchObject({ cited: [2, 9], built: false, steps: [{ step: 2, built: true }, { step: 9, title: NOT_RECORDED, builtBy: [{ number: 4, step: "9" }], built: false }] });
		// A pull request building a step the criterion doesn't cite is not its work.
		expect(criterion(read, 7)?.pullRequests.map(pr => pr.number)).toEqual([4]);
		expect(criterion(read, 3)?.pullRequests.map(pr => [pr.number, pr.via])).toEqual([
			[4, ["decision 0003 step 2", "decision 0003 step 9"]],
			[2, ["decision 0003 step 1"]],
		]);
		// A step built in part, as 2a, counts for its step; the decision isn't built until every step is.
		expect(criterion(read, 4)?.decisions[0]).toMatchObject({ built: false, steps: [{ step: 1, builtBy: [{ number: 4, step: "1", carries: 90 }], built: true }, { step: 2, builtBy: [{ number: 5, step: "2a" }], built: true }, { step: 3, built: false }] });
		expect(criterion(read, 4)?.pullRequests.map(pr => [pr.number, pr.via])).toEqual([
			[5, ["decision 0004 step 2a"]],
			[4, ["decision 0004 step 1, carrying #90"]],
		]);
		expect(criterion(read, 5)?.tasks.map(tag => [tag.id, tag.station, tag.verdicts])).toEqual([
			["t-v1", "Assay", [{ verification: 1, outcome: "fail", seq: 19 }]],
			["t-v2", "Dock", [{ verification: 1, outcome: "pass", seq: 32 }]],
		]);
		expect(laneV(read)?.upkeep).toEqual(["t-v3"]);
	});

	test("lists merged pull requests linked to no criterion, and reports links that name nothing, without failing", () => {
		const read = input();
		const projection = vision(read);
		expect(projection.unlinked).toEqual([{ number: 1, title: "Open lane-v", date: "2026-11-21T12:00:00.000Z" }]);
		expect(projection.problems).toEqual([
			{ pullRequest: 4, problem: "decision 0003 step 9: decision 0003 has no step 9" },
			{ pullRequest: 3, problem: "Serves: lane-zz #1: no lane charter has the id lane-zz" },
			{ pullRequest: 3, problem: "Serves: lane-v #9: lane-v has no criterion 9" },
			{ pullRequest: 3, problem: "decision 0009 step 1: no decision 0009 in docs/decisions" },
			{ pullRequest: 3, problem: "decision 0002 step 1: decision 0002 has no numbered build order" },
			{ pullRequest: 3, problem: "ignored, as it doesn't parse: Serves: lane-v two" },
			// lanes/carried.toml: malformed entries refused, and an unmerged pull request not credited.
			{ pullRequest: 0, problem: "lanes/carried.toml entry 3 is refused: pr and carries must be pull request numbers" },
			{ pullRequest: 5, problem: 'lanes/carried.toml entry 4 is refused: builds must list steps written "decision NNNN step N"' },
			{ pullRequest: 77, problem: "lanes/carried.toml: #77 is not a pull request merged on main, so the steps it carries for #76 are not credited" },
		]);
		expect(projection.history).toMatchObject({ ref: "main", commits: 8, pullRequests: 5 });
	});

	test("is built only when it names decisions: a pull request serving it, however many, leaves it in progress", async () => {
		const read = input();
		const history = checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		const withPullRequests = (pullRequests: readonly MergedPullRequest[]): ReadModelInput => ({ ...read, checkout: { ...checkout, history: { ...history, pullRequests } } });
		const served = withPullRequests(history.pullRequests.map(pr => ({ ...pr, serves: [{ lane: "lane-v", criterion: 1 }] })));
		expect(criterion(served, 1)?.status).toBe("in progress");
		// Built stands on the decision's steps alone: with step 2 unmerged, criterion 3 is in progress again.
		const unbuilt = withPullRequests(history.pullRequests.filter(pr => pr.number !== 4));
		expect([criterion(unbuilt, 3)?.status, criterion(unbuilt, 3)?.decisions[0]?.steps]).toEqual(["in progress", [{ step: 1, title: "First", builtBy: [{ number: 2, step: "1" }], built: true }, { step: 2, title: "Second", builtBy: [], built: false }]]);
	});

	test("without main's history, is not recorded unless a task serves it, and never built", () => {
		const read: ReadModelInput = { ...input(), checkout: { ...checkout, history: NOT_RECORDED } };
		expect(laneV(read)?.criteria.map(entry => entry.status)).toEqual([NOT_RECORDED, "in progress", NOT_RECORDED, NOT_RECORDED, "in progress", NOT_RECORDED, NOT_RECORDED]);
		expect(vision(read)).toMatchObject({ history: NOT_RECORDED, unlinked: [], problems: checkout.carriedProblems });
	});

	test("is the same on the Lane page and the Flow as on the Vision", () => {
		const read = input();
		expect(lane(read, "lane-v").lane).toEqual(laneV(read) as LaneLine);
		expect(flow(read).lanes.find(line => line.id === "lane-v")).toEqual(laneV(read) as LaneLine);
	});
});

describe("a verifier's session and runs", () => {
	test("are the task's verification, not tasks of their own", () => {
		const read = input();
		const ids = vision(read).lanes.flatMap(line => line.tasks.map(tag => tag.id));
		expect(ids).toEqual(["t-v1", "t-v2", "t-v3", "t-v4"]);
		expect(() => task(read, "t-v1--v1")).toThrow(new ProjectionError("no event names task t-v1--v1: t-v1--v1 is a verifier session or run, whose events are its task's"));
		const traveler = task(read, "t-v1");
		expect(traveler.events.filter(event => event.task !== "t-v1").map(event => [event.seq, event.task])).toEqual([
			[12, "t-v1--v1"],
			[13, "t-v1--v1"],
			[14, "t-v1--v1"],
			[15, "t-v1--v1--r1"],
			[16, "t-v1--v1--r1"],
			[20, "t-v1--v1"],
		]);
		// The doer's budget counts the doer's spend; the verification's cap, the verifier's.
		expect(traveler.budget).toMatchObject({ spent: { nanoUsd: 200_000_000, tokens: 800 } });
		expect(traveler.verifications).toEqual([
			{
				number: 1,
				seq: 11,
				ts: eventTime(11),
				session: "t-v1--v1",
				head: "1".repeat(40),
				model: "model-y",
				budget: { total: { nanoUsd: 1_000_000_000, tokens: 100_000 }, spent: { nanoUsd: 50_000_000, tokens: 300 }, remaining: { nanoUsd: 950_000_000, tokens: 99_700 } },
				minutes: 20,
				runMinutes: 30,
				runs: [{ run: 1, seq: 17, exitCode: 1, timedOut: false, wallMs: 4000 }],
				refusals: [{ seq: 18, type: "verification.run_refused", code: "busy" }],
				verdict: { seq: 19, ts: eventTime(19), outcome: "fail", criteria: ["met", "not_met"], gates: [], comment: true },
				ended: { seq: 21, ts: eventTime(21), reason: "verdict", minutes: 4, runs: 1 },
			},
		]);
	});

	test("show in the Stop room as what a halt would stop, under the task", () => {
		const running = input(VISION_EVENTS.slice(0, 15));
		expect(halt(running).sessions.map(session => [session.task, session.session, session.seq])).toEqual([
			["t-v1", "t-v1--v1", 12],
			["t-v1", "t-v1--v1--r1", 15],
		]);
		expect(task(running, "t-v1").lamp.reasons).toContainEqual({ color: "green", text: "t-v1--v1 session started; no stop recorded", seq: 12 });
	});
});

describe("the traveler", () => {
	test("shows each acceptance criterion's value in the newest verdict, with its verification, event and comment", () => {
		const read = input();
		const recorded = task(read, "t-v1").recorded;
		if (recorded === NOT_RECORDED) throw new Error("t-v1 is recorded");
		expect([recorded.serves, recorded.acceptance]).toEqual([
			[5],
			[
				{ number: 1, text: "the docs say how", verdict: { value: "met", verification: 1, seq: 19, comment: true } },
				{ number: 2, text: "the docs are linked", verdict: { value: "not_met", verification: 1, seq: 19, comment: true } },
			],
		]);
		const before = task({ ...read, log: readLog(logPath, 18) }, "t-v1").recorded;
		expect(before === NOT_RECORDED ? [] : before.acceptance.map(entry => entry.verdict)).toEqual([NOT_RECORDED, NOT_RECORDED]);
	});

	test("shows each doer session with its purpose, minutes, sandbox, end and spend; the gates; the verification; and the close", () => {
		const read = input();
		expect(task(read, "t-v1").sessions).toEqual([
			{
				seq: 2,
				started: eventTime(2),
				number: 1,
				purpose: "work",
				minutes: 20,
				model: "model-x",
				deadline: "2026-12-01T10:22:00.000Z",
				sandbox: { seq: 3, ts: eventTime(3) },
				stop: { seq: 8, ts: eventTime(8), reason: "exited", exitCode: 0 },
				ended: { seq: 9, ts: eventTime(9), reason: "submitted", minutes: 5 },
				elapsedMs: 5 * 60_000,
				spent: { nanoUsd: 200_000_000, tokens: 800 },
			},
		]);
		expect(task(read, "t-v1").gates).toEqual([{ seq: 10, ts: eventTime(10), gate: "ci", head: "1".repeat(40), result: "passed" }]);
		// A session whose launch was refused has no sandbox.
		expect(task(read, "t-v4").sessions[0]).toMatchObject({ number: 1, sandbox: NOT_RECORDED, stop: NOT_RECORDED, ended: { reason: "image_flagged", minutes: 0 }, elapsedMs: 0 });
		expect(task(read, "t-v2")).toMatchObject({ state: { state: "done" }, station: "Dock", verified: { seq: 34, head: "2".repeat(40), verification: 1 }, closed: NOT_RECORDED });
		expect(task(read, "t-v3").closed).toEqual({ seq: 36, ts: eventTime(36), outcome: "not_done", reason: "lane_window" });
	});
});

describe("amber", () => {
	test("lights for a refusal only until the task gets past it", () => {
		const read = input();
		// t-v2's refused submission is past: it submitted since. t-v1's refused run is past: a verdict came.
		expect(task(read, "t-v2").lamp).toEqual({ color: "white", reasons: [] });
		expect(task(read, "t-v1").lamp.reasons.map(reason => reason.text)).not.toContain("verification.run_refused: busy");
		expect(task({ ...read, log: readLog(logPath, 18) }, "t-v1").lamp.reasons).toContainEqual({ color: "amber", text: "verification.run_refused: busy", seq: 18 });
		expect(task({ ...read, log: readLog(logPath, 26) }, "t-v2").lamp.reasons).toContainEqual({ color: "amber", text: "change.refused: empty", seq: 25 });
		// History stays on the task page.
		expect(task(read, "t-v2").events.map(event => event.type)).toContain("change.refused");
	});

	test("stays lit for a refusal that blocks the task, a failed verdict, and a task closed not done", () => {
		const read = input();
		expect(task(read, "t-v4").lamp).toEqual({ color: "amber", reasons: [{ color: "amber", text: "launch.refused: image_flagged", seq: 39 }] });
		expect(task(read, "t-v1").lamp).toEqual({
			color: "amber",
			reasons: [
				{ color: "amber", text: "verdict: fail", seq: 19 },
				{ color: "green", text: "verifying", seq: 11 },
			],
		});
		expect(task(read, "t-v3").lamp).toEqual({ color: "amber", reasons: [{ color: "amber", text: "closed, not done: lane_window", seq: 36 }] });
	});

	test("clears a launch refusal once a sandbox of the task starts, and a failed gate or verdict once the head moves", () => {
		// A sandbox of another session, its verifier's, doesn't get the doer past its refused launch.
		const verifierOnly = input([...VISION_EVENTS, cp("sandbox.started", "t-v4--v1", { model: "model-y" })]);
		expect(task(verifierOnly, "t-v4").lamp.reasons).toContainEqual({ color: "amber", text: "launch.refused: image_flagged", seq: 39 });
		const extra = [
			cp("task.session_started", "t-v4", { role: "doer", session: 2, purpose: "retry", minutes: 20 }),
			cp("sandbox.started", "t-v4", { model: "model-x" }),
			cp("gate.result", "t-v2", { head: "2".repeat(40), gate: "ci", result: "failed", conclusion: "failure" }),
		];
		const read = input([...VISION_EVENTS, ...extra]);
		expect(task(read, "t-v4").lamp.reasons.map(reason => reason.color)).toEqual(["green", "green"]);
		expect(task(read, "t-v2").lamp.reasons).toContainEqual({ color: "amber", text: "gate ci: failed", seq: 43 });
		const moved = input([...VISION_EVENTS, ...extra, cp("change.pushed", "t-v1", { branch: "sf/t-v1", commit: "3".repeat(40) }), cp("change.pushed", "t-v2", { branch: "sf/t-v2", commit: "4".repeat(40) })]);
		expect(task(moved, "t-v1").lamp.reasons.map(reason => reason.text)).not.toContain("verdict: fail");
		expect(task(moved, "t-v2").lamp.reasons.map(reason => reason.text)).not.toContain("gate ci: failed");
	});
});
