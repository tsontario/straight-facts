import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventInput } from "../event-log/event-log";
import { loadCheckout, type Checkout } from "./checkout";
import { mergedPullRequests, parseCarried } from "./history";
import { readLog } from "./log";
import { flow, halt, home, lane, namedDecisions, ProjectionError, task, type ReadModelInput } from "./projections";
import { APPROVER, AS_OF, eventTime, recordLog, taskAtEachEvent, VISION_EVENTS, writeCheckout, writeVisionCheckout } from "./test-support";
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

const laneV = (read: ReadModelInput): LaneLine | undefined => lane(read, "lane-v").lane;
const criterion = (read: ReadModelInput, number: number): CriterionProgress | undefined => laneV(read)?.criteria.find(entry => entry.number === number);
const cp = (type: string, task: string, payload: EventInput["payload"]): EventInput => ({ type, actor: "control-plane", lane: "lane-v", task, payload });

describe("main's history, as the checkout's git records it", () => {
	test("is main's first-parent line: a squash commit titled (#N) is a merged pull request, with its Serves and Builds lines", () => {
		const history = checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		// Nine commits on the first-parent line: the side branch's own commit, #99, is not on it.
		expect([history.ref, history.commits]).toEqual(["main", 9]);
		expect(history.pullRequests.map(pr => [pr.number, pr.title, pr.date])).toEqual([
			[6, "Claim the last step (decision 0004 step 3; lane-0001, criterion 1)", "2026-11-26T12:00:00.000Z"],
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
		// #6 merged after title_links_before: its title's links are its author's words, and link nothing.
		expect(history.pullRequests.find(pr => pr.number === 6)).toMatchObject({ serves: [], builds: [], malformed: [] });
	});

	test("reads the convention's lines, and the older titles up to title_links_before, and ignores what doesn't parse", () => {
		const commit = (id: string, message: string) => ({ commit: id, date: "2026-11-30T00:00:00.000Z", message });
		const commits = [
			commit("c6", "Agent's title (lane-0002, criterion 2; decision 0007 step 4) (#60)\n\nBuilds: decision 0004 step 2b"),
			commit("c5", "Run one recorded task by hand through the containment (lane-0002, criterion 1) (#28)"),
			commit("c4", "Deliver main (decision 0003, step 2) (#26)\n\nBuilds: decision 0003 step 2\nServes: lane-0002 #4\n  Serves:   lane-0003 #1  "),
			commit("c3", "Gate and verify (decision 0007 step 3) (#56)\n\nServes: lane-0002 #3, #2\nServes: #3\nBuilds: decision 7 step 3\nBuilds: decision 0007\nserves: lane-0002 #9"),
			// A lone carriage return ends a line, as GitHub may read it.
			commit("c2", "Not linked by title (#57)\n\nWhat and why.\rServes: lane-0003 #4\rBuilds: decision 0005 step 6A"),
			commit("c1", "Not a pull request"),
			commit("c0", "Mentions (#12) mid-title, then more"),
			commit("cz", ""),
		];
		const links = (titleLinksBefore: string | undefined) => mergedPullRequests(commits, titleLinksBefore).map(pr => [pr.number, pr.serves, pr.builds, pr.malformed]);
		expect(links("c5")).toEqual([
			// Newer than title_links_before: only its Builds line links it, a step's part included.
			[60, [], [{ decision: "0004", step: "2b" }], []],
			[28, [{ lane: "lane-0002", criterion: 1 }], [], []],
			[26, [{ lane: "lane-0002", criterion: 4 }, { lane: "lane-0003", criterion: 1 }], [{ decision: "0003", step: "2" }], []],
			// Lines that start like a link and don't parse are ignored, and kept to be reported.
			[56, [], [{ decision: "0007", step: "3" }], ["Serves: lane-0002 #3, #2", "Serves: #3", "Builds: decision 7 step 3", "Builds: decision 0007", "serves: lane-0002 #9"]],
			[57, [{ lane: "lane-0003", criterion: 4 }], [{ decision: "0005", step: "6a" }], []],
		]);
		// Without title_links_before, or with one not among the commits, no title links work.
		for (const none of [undefined, "c9"]) {
			expect(links(none).map(([number, serves, builds]) => [number, serves, builds])).toEqual([
				[60, [], [{ decision: "0004", step: "2b" }]],
				[28, [], []],
				[26, [{ lane: "lane-0002", criterion: 4 }, { lane: "lane-0003", criterion: 1 }], [{ decision: "0003", step: "2" }]],
				[56, [], []],
				[57, [{ lane: "lane-0003", criterion: 4 }], [{ decision: "0005", step: "6a" }]],
			]);
		}
	});

	test("takes title_links_before only as a full commit hash on main's first-parent line, and reports any other", async () => {
		for (const value of ['"8b0ddd7"', `"${"A".repeat(40)}"`, "5", `["${"a".repeat(40)}"]`]) {
			expect(parseCarried(`title_links_before = ${value}\n`)).toEqual({ entries: [], titleLinksBefore: undefined, problems: [{ pullRequest: 0, problem: "lanes/carried.toml: title_links_before must be a full commit hash, in lowercase, so no title links work" }] });
		}
		expect(parseCarried(`title_links_before = "${"a".repeat(40)}"\n`)).toEqual({ entries: [], titleLinksBefore: "a".repeat(40), problems: [] });
		// A hash not on main: no title links, and the surfaces say why.
		const root = join(dir, "checkout");
		writeFileSync(join(root, "lanes/carried.toml"), `title_links_before = "${"0".repeat(40)}"\n`);
		const elsewhere = await loadCheckout(root);
		if (elsewhere.history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		expect(elsewhere.history.pullRequests.find(pr => pr.number === 2)?.builds).toEqual([]);
		expect(elsewhere.historyProblems).toEqual([{ pullRequest: 0, problem: `lanes/carried.toml: title_links_before ${"0".repeat(40)} is not on main's first-parent line, so no title links work` }]);
		// Without the record, or without the file, no title links work either, and Home says why.
		writeFileSync(join(root, "lanes/carried.toml"), "");
		const unrecorded = await loadCheckout(root);
		expect(unrecorded.historyProblems).toEqual([{ pullRequest: 0, problem: "lanes/carried.toml records no title_links_before, so no title links work" }]);
		expect(home({ ...input(), checkout: unrecorded }).problems).toContainEqual({ pullRequest: 0, problem: "lanes/carried.toml records no title_links_before, so no title links work" });
		rmSync(join(root, "lanes/carried.toml"));
		const missing = await loadCheckout(root);
		if (missing.history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		expect([missing.history.pullRequests.find(pr => pr.number === 2)?.builds, missing.historyProblems]).toEqual([[], [{ pullRequest: 0, problem: "lanes/carried.toml is missing, so it records no title_links_before, and no title links work" }]]);
	});

	test("ignores link lines inside a fenced code block: a body quoting the convention links nothing", () => {
		const body = ["What and why.", "", "```", "Serves: lane-0003 #2", "Builds: decision 0005 step 3", "```", "", "~~~~ text", "Serves: lane-0003 #5", "~~~", "Serves: lane-0003 #6", "~~~~", "", "Serves: lane-0003 #1", "Builds: decision 0005 step 2"].join("\n");
		const [pr] = mergedPullRequests([{ commit: "c1", date: "2026-11-30T00:00:00.000Z", message: `Quote the convention (#70)\n\n${body}` }], undefined);
		// A fence closes only with its own character, at least as many: `~~~` doesn't close `~~~~`.
		expect([pr?.serves, pr?.builds, pr?.malformed]).toEqual([[{ lane: "lane-0003", criterion: 1 }], [{ decision: "0005", step: "2" }], []]);
		// Indented three spaces, a fence opens and closes; indented four, it is no fence.
		const indented = ["   ```", "Serves: lane-0003 #8", "   ```", "    ```", "Serves: lane-0003 #9", "    ```"].join("\n");
		const [quoted] = mergedPullRequests([{ commit: "c2", date: "2026-11-30T00:00:00.000Z", message: `Indent (#71)\n\n${indented}` }], undefined);
		expect(quoted?.serves).toEqual([{ lane: "lane-0003", criterion: 9 }]);
	});

	test("is not recorded for a checkout that isn't a git checkout, even inside one", async () => {
		const plain = join(dir, "checkout", "nested");
		writeCheckout(plain);
		expect((await loadCheckout(plain)).history).toBe(NOT_RECORDED);
	});

	test("is not recorded when git can't read it, which is reported; the rest of the checkout still loads", async () => {
		const path = process.env.PATH;
		const empty = join(dir, "no-git");
		mkdirSync(empty);
		process.env.PATH = empty;
		let without: Checkout;
		try {
			without = await loadCheckout(join(dir, "checkout"));
		} finally {
			process.env.PATH = path;
		}
		expect(without.history).toBe(NOT_RECORDED);
		expect(without.lanes.map(lane => lane.id)).toEqual(checkout.lanes.map(lane => lane.id));
		expect(without.historyProblems.at(-1)?.problem).toStartWith("main's history can't be read: ");
		const read: ReadModelInput = { ...input(), checkout: without };
		expect(home(read).history).toBe(NOT_RECORDED);
		expect(flow(read).lanes.map(line => line.id)).toContain("lane-v");
	});
});

describe("the decisions a criterion names", () => {
	const link = (decision: string): string => `[decision ${decision}](../docs/decisions/${decision}-x.md)`;
	const named = (text: string) => Object.fromEntries(namedDecisions(text).decisions);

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

	test("report a reversed range, which cites no step, and keep the steps the rest of the list cites", () => {
		expect(namedDecisions(`Built by ${link("0007")} steps 4–2.`)).toEqual({ decisions: new Map([["0007", []]]), problems: ["decision 0007 steps 4–2: a reversed range cites no step"] });
		expect(namedDecisions(`Built by ${link("0007")} steps 1 and 5-3.`)).toEqual({ decisions: new Map([["0007", [1]]]), problems: ["decision 0007 steps 5-3: a reversed range cites no step"] });
		expect(namedDecisions(`Built by ${link("0007")} steps 1–2.`).problems).toEqual([]);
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
		expect(laneV(read)?.progress).toEqual({ notStarted: 1, inProgress: 4, built: 2, notRecorded: 0, laneClosed: 0, met: NOT_RECORDED });
		// Nothing anywhere in the projection says met.
		expect(JSON.stringify([home(read), lane(read, "lane-v")])).not.toMatch(/"(status|met)":"met"/);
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
		expect(laneV(read)?.servesNotRecorded).toEqual([]);
	});

	test("shows tasks recorded before serves apart, as not recorded, never as upkeep", () => {
		const old: EventInput = { type: "task.recorded", actor: APPROVER, lane: "lane-v", task: "t-old", payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: ["done"], instructions: "Do t-old." } };
		const read = input([...VISION_EVENTS, old]);
		expect([laneV(read)?.upkeep, laneV(read)?.servesNotRecorded]).toEqual([["t-v3"], ["t-old"]]);
		const recorded = task(read, "t-old").recorded;
		expect(recorded === NOT_RECORDED ? undefined : recorded.serves).toBe(NOT_RECORDED);
	});

	test("lists merged pull requests linked to no criterion, and reports links that name nothing, without failing", () => {
		const read = input();
		const projection = home(read);
		expect(projection.unlinked).toEqual([
			{ number: 6, title: "Claim the last step (decision 0004 step 3; lane-0001, criterion 1)", date: "2026-11-26T12:00:00.000Z" },
			{ number: 1, title: "Open lane-v", date: "2026-11-21T12:00:00.000Z" },
		]);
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
		expect(projection.history).toMatchObject({ ref: "main", commits: 9, pullRequests: 6 });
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

	test("is built only when every decision it names is, never by a decision without a build order, and never by a citation of no step", () => {
		const read = input();
		const withCriterion7 = (text: string): ReadModelInput => ({
			...read,
			checkout: { ...checkout, lanes: checkout.lanes.map(charter => (charter.id === "lane-v" ? { ...charter, text: charter.text.replace(/^7\. [\s\S]*?(?=\n\n## Scope)/m, `7. ${text}`) } : charter)) },
		});
		// Decision 0003 is built, 0004's step 3 isn't: in progress.
		const two = withCriterion7("**Two decisions.** Built by [decision 0003](../docs/decisions/0003-three.md) and [decision 0004](../docs/decisions/0004-four.md) step 3.");
		expect([criterion(two, 7)?.status, criterion(two, 7)?.decisions.map(entry => [entry.decision, entry.built])]).toEqual(["in progress", [["0003", true], ["0004", false]]]);
		// Decision 0002 has no numbered build order: #3's Builds line links it, and it is never built.
		const orderless = withCriterion7("**No build order.** Built by [decision 0002](../docs/decisions/0002-two.md).");
		expect([criterion(orderless, 7)?.status, criterion(orderless, 7)?.decisions]).toEqual(["in progress", [{ decision: "0002", title: "The second decision", cited: "every step", steps: NOT_RECORDED, built: false }]]);
		// A reversed range cites no step of decision 0003, which is built: that builds nothing, and is reported.
		const reversed = withCriterion7("**Reversed.** Built by [decision 0003](../docs/decisions/0003-three.md) steps 2–1.");
		expect([criterion(reversed, 7)?.status, criterion(reversed, 7)?.decisions[0]]).toEqual(["not started", { decision: "0003", title: "The third decision", cited: [], steps: [], built: false }]);
		expect(home(reversed).problems).toContainEqual({ pullRequest: 0, problem: "lane-v criterion 7: decision 0003 steps 2–1: a reversed range cites no step" });
	});

	test("is lane closed, with no status derived, when its lane's charter is closed", () => {
		const read = input();
		const closing = (closed: string | undefined): ReadModelInput => ({
			...read,
			checkout: { ...checkout, lanes: checkout.lanes.map(charter => (charter.id === "lane-v" ? { ...charter, front: { ...charter.front, status: "closed", closed } } : charter)) },
		});
		const closed = closing("2026-11-29");
		expect(laneV(closed)?.closed).toBe("2026-11-29");
		expect(laneV(closed)?.criteria.map(entry => entry.status)).toEqual(Array(7).fill("lane closed"));
		expect(laneV(closed)?.progress).toEqual({ notStarted: 0, inProgress: 0, built: 0, notRecorded: 0, laneClosed: 7, met: NOT_RECORDED });
		// The evidence stays: only the status isn't derived.
		expect(criterion(closed, 2)?.pullRequests.map(pr => pr.number)).toEqual([3]);
		expect(laneV(closing(undefined))?.closed).toBe(NOT_RECORDED);
		expect(laneV(read)?.closed).toBeNull();
	});

	test("without main's history, is not recorded unless a task serves it, and never built", () => {
		const read: ReadModelInput = { ...input(), checkout: { ...checkout, history: NOT_RECORDED } };
		expect(laneV(read)?.criteria.map(entry => entry.status)).toEqual([NOT_RECORDED, "in progress", NOT_RECORDED, NOT_RECORDED, "in progress", NOT_RECORDED, NOT_RECORDED]);
		expect(home(read)).toMatchObject({ history: NOT_RECORDED, unlinked: [], problems: checkout.historyProblems });
	});

	test("is the same on the Lane page as on the Flow", () => {
		const read = input();
		expect(flow(read).lanes.find(line => line.id === "lane-v")).toEqual(laneV(read) as LaneLine);
	});
});

describe("a verifier's session and runs", () => {
	test("are the task's verification, not tasks of their own", () => {
		const read = input();
		const ids = flow(read).lanes.flatMap(line => line.tasks.map(tag => tag.id));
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
		expect(task(running, "t-v1").lamp.reasons).toContainEqual({ color: "green", text: "Its verifier's sandbox is running: no stop is recorded.", fact: "t-v1--v1 sandbox.started; no sandbox.stopped", seq: 12 });
	});
});

describe("a task's stations, at each event", () => {
	test("leave done and the Dock once a gate or a verdict on the verified head fails", () => {
		const h2 = "2".repeat(40);
		for (const failing of [
			cp("gate.result", "t-v2", { head: h2, gate: "ci", result: "failed", conclusion: "failure" }),
			cp("verification.verdict", "t-v2", { verification: 2, session: "t-v2--v2", head: h2, criteria: ["not_met"], gates: [], outcome: "fail", reasons_sha256: "j", comment: "https://github.com/owner/repo/pull/12#issuecomment-5", comment_id: 5, earlier: [] }),
		]) {
			input([...VISION_EVENTS, failing]);
			const steps = taskAtEachEvent(logPath, checkout, "t-v2");
			// Done at the Dock once verified (event 34), and not after the failure (event 41).
			expect(steps.filter(step => step.seq === 34 || step.seq === 41).map(step => [step.seq, step.state, step.station])).toEqual([
				[34, "done", "Dock"],
				[41, failing.type === "gate.result" ? "gating" : "submitted", "Gates"],
			]);
		}
		// A gate that passed again on the head leaves it done.
		input([...VISION_EVENTS, cp("gate.result", "t-v2", { head: h2, gate: "ci", result: "passed", conclusion: "success" })]);
		expect(taskAtEachEvent(logPath, checkout, "t-v2").at(-1)).toEqual({ seq: 41, state: "done", station: "Dock" });
	});

	test("reach Main on the pull request's merge, change.merged alone, and the Main column is recorded", () => {
		const read = input([...VISION_EVENTS, cp("change.merged", "t-v2", { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "9".repeat(40) })]);
		expect([task(read, "t-v2").state, task(read, "t-v2").station]).toEqual([{ state: "closed", outcome: "merged" }, "Main"]);
		expect(flow(read).stations.find(column => column.station === "Main")).toEqual({ station: "Main", recorded: "yes" });
		expect(flow(read).lanes.find(line => line.id === "lane-v")?.tasks.find(tag => tag.id === "t-v2")?.station).toBe("Main");
	});

	test("keep submitted work at its gates while a conflict queues a session, and say so", () => {
		const conflicted = cp("change.conflicted", "t-v2", { branch: "sf/t-v2", head: "2".repeat(40), main: "8".repeat(40) });
		const read = input([...VISION_EVENTS, conflicted]);
		expect([task(read, "t-v2").state, task(read, "t-v2").station]).toEqual([{ state: "queued" }, "Gates"]);
		expect(task(read, "t-v2").lamp.reasons).toContainEqual({ color: "green", text: "Queued for a session to resolve its conflict with main.", fact: "conflict session queued", seq: 41 });
		// A conflict on a head the branch has moved past queues nothing, and says nothing.
		const moved = input([...VISION_EVENTS, cp("change.pushed", "t-v2", { branch: "sf/t-v2", commit: "7".repeat(40) }), conflicted]);
		expect(task(moved, "t-v2").lamp.reasons.map(reason => reason.fact)).not.toContain("conflict session queued");
		// Queued after a session that submitted nothing, it still waits at its gates; a conflict on another head is no conflict session.
		const requeued = input([
			...VISION_EVENTS,
			cp("task.session_started", "t-v2", { role: "doer", session: 2, purpose: "retry", minutes: 20 }),
			cp("task.session_ended", "t-v2", { role: "doer", session: 2, reason: "no_submission", pull_request: null, minutes: 1, follow_ups: 1 }),
			cp("change.conflicted", "t-v2", { branch: "sf/t-v2", head: "6".repeat(40), main: "8".repeat(40) }),
		]);
		expect([task(requeued, "t-v2").state, task(requeued, "t-v2").station]).toEqual([{ state: "queued" }, "Gates"]);
		expect(task(requeued, "t-v2").lamp.reasons.map(reason => reason.fact)).not.toContain("conflict session queued");
		// Work never submitted waits at Orders: t-v4's refused launch queued it.
		expect([task(read, "t-v4").state, task(read, "t-v4").station]).toEqual([{ state: "queued" }, "Orders"]);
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
		// A second verification's verdict is the newest: its values are shown, not the first's.
		const again = input([
			...VISION_EVENTS,
			cp("verification.started", "t-v1", { verification: 2, session: "t-v1--v2", head: "1".repeat(40), model: "model-y", runtime: "omp", auth: "api_key", minutes: 20, run_minutes: 30, budget: { money_usd: 1, tokens: 100_000 } }),
			cp("verification.verdict", "t-v1", { verification: 2, session: "t-v1--v2", head: "1".repeat(40), criteria: ["not_checkable", "met"], gates: [], outcome: "criteria", reasons_sha256: "h", comment: "https://github.com/owner/repo/pull/11#issuecomment-3", comment_id: 3, earlier: [] }),
		]);
		const newest = task(again, "t-v1").recorded;
		expect(newest === NOT_RECORDED ? [] : newest.acceptance.map(entry => (entry.verdict === NOT_RECORDED ? entry.verdict : [entry.verdict.value, entry.verdict.verification, entry.verdict.seq]))).toEqual([
			["not_checkable", 2, 42],
			["met", 2, 42],
		]);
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
		// t-v2's refused submission is past: it submitted since; verified, it lights only to ask for your review. t-v1's refused run is past: a verdict came.
		expect(task(read, "t-v2").lamp).toEqual({ color: "blue", reasons: [{ color: "blue", text: "Its pull request awaits your review.", fact: "task.verified", seq: 34 }] });
		expect(task(read, "t-v1").lamp.reasons.map(reason => reason.fact)).not.toContain("verification.run_refused: busy");
		expect(task({ ...read, log: readLog(logPath, 18) }, "t-v1").lamp.reasons).toContainEqual({
			color: "amber",
			text: "A command its verifier asked to run was refused: another run of this verification was under way. This clears once the verifier gives a verdict.",
			fact: "verification.run_refused: busy",
			seq: 18,
		});
		expect(task({ ...read, log: readLog(logPath, 26) }, "t-v2").lamp.reasons).toContainEqual({
			color: "amber",
			text: "Its work was not submitted: the sandbox had no new commits. This clears once it submits work, asks for approval or gets a verdict.",
			fact: "change.refused: empty",
			seq: 25,
		});
		// History stays on the task page.
		expect(task(read, "t-v2").events.map(event => event.type)).toContain("change.refused");
	});

	test("stays lit for a refusal that blocks the task, a failed verdict, and a task closed not done", () => {
		const read = input();
		const facts = (id: string, read2 = read): (string | number | undefined)[][] => task(read2, id).lamp.reasons.map(reason => [reason.color, reason.fact, reason.seq]);
		expect(task(read, "t-v4").lamp.color).toBe("amber");
		expect(facts("t-v4")).toEqual([["amber", "launch.refused: image_flagged", 39]]);
		expect(task(read, "t-v4").lamp.reasons[0]?.text).toBe("A session was not launched: the latest security rescan doesn't clear the sandbox images, or couldn't be read. This clears once a session starts.");
		expect(task(read, "t-v1").lamp.color).toBe("amber");
		expect(facts("t-v1")).toEqual([
			["amber", "verification.verdict: fail", 19],
			["green", "verifying", 11],
		]);
		expect(task(read, "t-v3").lamp).toEqual({ color: "amber", reasons: [{ color: "amber", text: "Closed without being done: its lane's wall-clock window closed.", fact: "task.closed: not_done, lane_window", seq: 36 }] });
	});

	test("clears a launch refusal once a sandbox of the task starts, and a failed gate or verdict once the head moves", () => {
		// A sandbox of another session, its verifier's, doesn't get the doer past its refused launch.
		const verifierOnly = input([...VISION_EVENTS, cp("sandbox.started", "t-v4--v1", { model: "model-y" })]);
		expect(task(verifierOnly, "t-v4").lamp.reasons.map(reason => reason.fact)).toContain("launch.refused: image_flagged");
		const extra = [
			cp("task.session_started", "t-v4", { role: "doer", session: 2, purpose: "retry", minutes: 20 }),
			cp("sandbox.started", "t-v4", { model: "model-x" }),
			cp("gate.result", "t-v2", { head: "2".repeat(40), gate: "ci", result: "failed", conclusion: "failure" }),
		];
		const read = input([...VISION_EVENTS, ...extra]);
		expect(task(read, "t-v4").lamp.reasons.map(reason => reason.color)).toEqual(["green", "green"]);
		expect(task(read, "t-v2").lamp.reasons).toContainEqual({ color: "amber", text: "Its ci check failed on its newest commit.", fact: "gate.result ci: failed", seq: 43 });
		const moved = input([...VISION_EVENTS, ...extra, cp("change.pushed", "t-v1", { branch: "sf/t-v1", commit: "3".repeat(40) }), cp("change.pushed", "t-v2", { branch: "sf/t-v2", commit: "4".repeat(40) })]);
		expect(task(moved, "t-v1").lamp.reasons.map(reason => reason.fact)).not.toContain("verification.verdict: fail");
		expect(task(moved, "t-v2").lamp.reasons.map(reason => reason.fact)).not.toContain("gate.result ci: failed");
	});

	test("lights for a verdict or gate that didn't pass, whatever the outcome, and for refusals under a verifier's id; a conflict clears only once synced, a failed kill never", () => {
		const head = "5".repeat(40);
		const open: EventInput[] = [
			{ type: "task.recorded", actor: APPROVER, lane: "lane-v", task: "t-v5", payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: ["done"], serves: [1], instructions: "Do t-v5." } },
			cp("task.session_started", "t-v5", { role: "doer", session: 1, purpose: "work", minutes: 20 }),
			cp("change.pushed", "t-v5", { branch: "sf/t-v5", commit: head }),
			cp("gate.result", "t-v5", { head, gate: "ci", result: "timed_out", conclusion: null }),
			cp("verification.verdict", "t-v5", { verification: 1, session: "t-v5--v1", head, criteria: ["not_checkable"], gates: [], outcome: "criteria", reasons_sha256: "i", comment: "https://github.com/owner/repo/pull/13#issuecomment-4", comment_id: 4, earlier: [] }),
			cp("model.refused", "t-v5--v1", { code: "over_budget", count: 1 }),
			cp("change.conflicted", "t-v5", { branch: "sf/t-v5", head, main: "6".repeat(40), reason: "conflict" }),
			cp("sandbox.kill_failed", "t-v5", { reason: "deadline" }),
		];
		const facts = (events: readonly EventInput[]): (string | undefined)[] => task(input([...VISION_EVENTS, ...events]), "t-v5").lamp.reasons.filter(reason => reason.color === "amber").map(reason => reason.fact);
		expect(facts(open).sort()).toEqual(["change.conflicted: conflict", "gate.result ci: timed_out", "model.refused: over_budget", "sandbox.kill_failed: deadline", "verification.verdict: criteria"]);
		// Synced, the conflict is past; the verifier's refusal and the failed kill are not.
		expect(facts([...open, cp("change.synced", "t-v5", { commit: head })]).sort()).toEqual(["gate.result ci: timed_out", "model.refused: over_budget", "sandbox.kill_failed: deadline", "verification.verdict: criteria"]);
		// Submitted again, every refusal is past, but a failed kill stays lit while the task is open.
		expect(facts([...open, cp("change.submitted", "t-v5", { branch: "sf/t-v5", commit: head, pull_request: "https://github.com/owner/repo/pull/13" })]).sort()).toEqual(["gate.result ci: timed_out", "sandbox.kill_failed: deadline", "verification.verdict: criteria"]);
		// Each says in words what happened: the verifier's refused model call, under the task.
		expect(task(input([...VISION_EVENTS, ...open]), "t-v5").lamp.reasons.map(reason => reason.text)).toContain(
			"A model call was refused: the task's, its lane's or the factory's budget can't cover the call. This clears once it submits work, asks for approval or gets a verdict.",
		);
	});
});
