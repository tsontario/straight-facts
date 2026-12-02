import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventInput } from "../event-log/event-log";
import { loadCheckout, type CharterFile, type Checkout } from "./checkout";
import { readLog } from "./log";
import { afterTerm, eventSentence, NOTABLE_TYPES, stationTerm } from "./phrasebook";
import { flow, home, lane, task, type ReadModelInput } from "./projections";
import { APPROVER, AS_OF, eventTime, recordLog, VISION_EVENTS, writeVisionCheckout } from "./test-support";
import { NOT_RECORDED, type NeedsYouItem } from "./types";

/**
 * Home, the briefing (decision 0008 §1), as the read model gives it: each thing that needs the
 * approver appears, and clears on the fact that answers it; nothing in progress needs them.
 */

let dir: string;
let checkout: Checkout;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "sf-home-"));
	writeVisionCheckout(join(dir, "checkout"));
	checkout = await loadCheckout(join(dir, "checkout"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** lane-b's charter gives no window, which needs the approver whatever the log holds: most tests leave it out. */
function input(events: readonly EventInput[] = VISION_EVENTS, options: { readonly at?: number; readonly withLaneB?: boolean; readonly asOf?: Date } = {}): ReadModelInput {
	const path = join(dir, `events-${crypto.randomUUID()}.sqlite`);
	recordLog(path, events);
	const lanes = options.withLaneB ? checkout.lanes : checkout.lanes.filter(charter => charter.id !== "lane-b");
	return { log: readLog(path, options.at), checkout: { ...checkout, lanes }, asOf: options.asOf ?? AS_OF };
}

const kinds = (read: ReadModelInput): string[] => home(read).needsYou.map(item => item.kind);
const cp = (type: string, task: string, payload: EventInput["payload"]): EventInput => ({ type, actor: "control-plane", lane: "lane-v", task, payload });
const factoryEvent = (type: string, payload: EventInput["payload"]): EventInput => ({ type, actor: "control-plane", payload });
const recordTask = (id: string): EventInput => ({
	type: "task.recorded",
	actor: APPROVER,
	lane: "lane-v",
	task: id,
	payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: ["done"], serves: [], instructions: `Do ${id}.` },
});
const flagged = factoryEvent("interruption.pending", { category: "image_flagged", reference: "img-s", flag: "critical", image: "sandbox", decision: "Run on a flagged image?", options: ["Wait", "Repin"], recommendation: "Wait", evidence: { flag: "critical", critical: ["CVE-1"], report_scanned_at: null } });
const budgetHold = factoryEvent("interruption.pending", { category: "budget_hold", reference: "lane:lane-v", decision: "Raise lane-v's budget?", options: ["Raise", "Wait", "Close"], recommendation: "Wait", evidence: { remaining: { money_usd: 0, tokens: 0 }, held: ["t-h1"] } });
const withCharter = (read: ReadModelInput, change: (charter: CharterFile) => CharterFile): ReadModelInput => ({ ...read, checkout: { ...read.checkout, lanes: read.checkout.lanes.map(charter => (charter.id === "lane-v" ? change(charter) : charter)) } });
/** lane-v with only criteria 3 and 6 of its charter, both built. */
const allBuilt = (charter: CharterFile): CharterFile => ({
	...charter,
	text: charter.text.replace(
		/## Success criteria[\s\S]*?(?=\n## Scope)/,
		"## Success criteria\n\n1. **Built.** [Decision 0003](../docs/decisions/0003-three.md) is built.\n2. **Cites a step.** Built by [decision 0004](../docs/decisions/0004-four.md) step 2.\n",
	),
});

describe("Needs you", () => {
	test("a verified task awaiting merge appears, with its title, the criteria met and its recorded spend", () => {
		const review = home(input()).needsYou.filter(item => item.kind === "review");
		expect(review).toEqual([
			{
				kind: "review",
				task: "t-v2",
				lane: "lane-v",
				title: "Do t-v2.",
				pullRequest: "https://github.com/owner/repo/pull/12",
				met: { met: 1, of: 1 },
				budget: { total: { nanoUsd: 3_000_000_000, tokens: 3_000_000 }, spent: { nanoUsd: 0, tokens: 0 }, remaining: { nanoUsd: 3_000_000_000, tokens: 3_000_000 } },
				seq: 34,
				ts: eventTime(34),
			},
		] satisfies NeedsYouItem[]);
	});

	test("a verified task clears when the log records its merge, or main's history holds its squash commit", () => {
		expect(kinds(input([...VISION_EVENTS, cp("change.merged", "t-v2", { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "9".repeat(40) })]))).not.toContain("review");
		expect(kinds(input([...VISION_EVENTS, cp("task.closed", "t-v2", { outcome: "merged" })]))).not.toContain("review");
		const read = input();
		const history = read.checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		const squashed = { ...history, pullRequests: [{ number: 12, title: "Fix the index", commit: "a".repeat(40), date: "2026-12-01T11:00:00.000Z", serves: [], builds: [], malformed: [] }, ...history.pullRequests] };
		expect(kinds({ ...read, checkout: { ...read.checkout, history: squashed } })).not.toContain("review");
		expect(kinds(read)).toContain("review");
	});

	test("a task still in progress never appears: working, at its checks or being verified", () => {
		for (const at of [3, 7, 10, 11, 27, 31]) {
			const items = home(input(VISION_EVENTS, { at })).needsYou;
			expect([at, items]).toEqual([at, []]);
		}
	});

	test("an open approval request appears until an approver decides it", () => {
		const requested = cp("approval.requested", "t-v1", { request: "req-v", issue: 50, action: { kind: "budget_raise", money_usd: 1, tokens: 0 }, cites: [] });
		expect(home(input([...VISION_EVENTS, requested])).needsYou.find(item => item.kind === "approval")).toMatchObject({ kind: "approval", request: "req-v", task: "t-v1", issue: 50, replies: ["/approve until YYYY-MM-DD", "/refuse"] });
		const granted = input([...VISION_EVENTS, requested, { type: "approval.granted", actor: APPROVER, lane: "lane-v", task: "t-v1", payload: { request: "req-v", comment: 1, until: "2026-12-09" } }]);
		expect(kinds(granted)).not.toContain("approval");
		expect(home(granted).waitingQuietly.map(item => item.request)).toEqual(["req-v"]);
	});

	test("an image_flagged interruption, an unreadable rescan's included, appears until the next images.cleared", () => {
		const unreadable = factoryEvent("interruption.pending", { category: "image_flagged", reference: "rescan.yml", flag: "unreadable", decision: "The rescan report can't be read", options: ["Wait", "Fix"], recommendation: "Fix", evidence: { unreadable_minutes: 12 } });
		const raised = input([...VISION_EVENTS, flagged, unreadable]);
		expect(home(raised).needsYou.filter(item => item.kind === "interruption").map(item => item.kind === "interruption" && item.reference)).toEqual(["img-s", "rescan.yml"]);
		const cleared = input([...VISION_EVENTS, flagged, unreadable, factoryEvent("images.cleared", { sandbox: "img-s", gateway: "img-g" })]);
		expect(kinds(cleared)).not.toContain("interruption");
		// A flag raised after the clearing needs you again.
		expect(kinds(input([...VISION_EVENTS, flagged, factoryEvent("images.cleared", { sandbox: "img-s", gateway: "img-g" }), flagged]))).toContain("interruption");
	});

	test("a stale image pin's interruption is only in its fold, and never needs you", () => {
		const stale = factoryEvent("interruption.pending", { category: "image_pin_stale", reference: "img-s", image: "sandbox", decision: "Repin?", options: ["Repin", "Wait"], recommendation: "Repin", evidence: { age_days: 40 } });
		const projection = home(input([...VISION_EVENTS, stale]));
		expect(projection.needsYou.filter(item => item.kind === "interruption")).toEqual([]);
		expect(projection.raisedNoAnswer.map(slip => [slip.category, slip.reference])).toEqual([["image_pin_stale", "img-s"]]);
	});

	test("a halt in force appears with its scope and since when, until it is lifted", () => {
		const raised: EventInput = { type: "halt.raised", actor: APPROVER, payload: { scope: "lane:lane-v", reason: "look first" } };
		const halted = [...VISION_EVENTS, raised];
		expect(home(input(halted)).needsYou.filter(item => item.kind === "halt")).toEqual([{ kind: "halt", scope: "lane:lane-v", by: APPROVER, reason: "look first", seq: 41, ts: eventTime(41) }]);
		expect(kinds(input([...halted, { type: "halt.lifted", actor: APPROVER, payload: { scope: "lane:lane-v" } }]))).not.toContain("halt");
	});

	test("a budget hold is one item per cause, its held tasks listed in it, and clears once none is held", () => {
		const held = [...VISION_EVENTS, recordTask("t-h1"), recordTask("t-h2"), cp("task.held", "t-h1", { code: "lane_budget" }), budgetHold, cp("task.held", "t-h2", { code: "lane_budget" })];
		const items = home(input(held)).needsYou.filter(item => item.kind === "interruption" || item.kind === "held");
		expect(items.map(item => [item.kind, item.kind === "interruption" ? item.held.map(task => [task.task, task.code]) : []])).toEqual([
			[
				"interruption",
				[
					["t-h1", "lane_budget"],
					["t-h2", "lane_budget"],
				],
			],
		]);
		const one = home(input([...held, cp("task.session_started", "t-h1", { role: "doer", session: 1, purpose: "work", minutes: 20 })])).needsYou;
		expect(one.flatMap(item => (item.kind === "interruption" ? item.held.map(task => task.task) : []))).toEqual(["t-h2"]);
		const none = [...held, cp("task.session_started", "t-h1", { role: "doer", session: 1, purpose: "work", minutes: 20 }), cp("task.session_started", "t-h2", { role: "doer", session: 1, purpose: "work", minutes: 20 })];
		expect(kinds(input(none)).filter(kind => kind === "interruption" || kind === "held")).toEqual([]);
	});

	test("a task held for the factory's budget with no budget_hold of its own is an item of its own; one held for a halt is the halt's", () => {
		const held = home(input([...VISION_EVENTS, recordTask("t-h1"), cp("task.held", "t-h1", { code: "factory_budget" })])).needsYou;
		expect(held.filter(item => item.kind === "held")).toEqual([{ kind: "held", task: "t-h1", lane: "lane-v", title: "Do t-h1.", code: "factory_budget", seq: 42, ts: eventTime(42) }]);
		const halted = home(input([...VISION_EVENTS, recordTask("t-h1"), { type: "halt.raised", actor: APPROVER, payload: { scope: "factory", reason: "" } }, cp("task.held", "t-h1", { code: "halted" })])).needsYou;
		expect(halted.map(item => item.kind)).toEqual(["halt", "review"]);
	});

	test("an open lane whose every criterion is built appears once; one criterion not built, or the lane closed, and it doesn't", () => {
		const read = input();
		expect(home(withCharter(read, allBuilt)).needsYou.filter(item => item.kind === "lane_built")).toEqual([{ kind: "lane_built", lane: "lane-v", title: "Vision", criteria: 2 }]);
		expect(kinds(read)).not.toContain("lane_built");
		const closed = withCharter(read, charter => ({ ...allBuilt(charter), front: { ...charter.front, status: "closed" }, charter: { ...charter.charter, open: false } }));
		expect(kinds(closed)).not.toContain("lane_built");
		expect(home(closed).closedLanes.map(lane => lane.id)).toContain("lane-v");
	});

	test("an open lane's or the factory's budget spent, or window closed or not given, appears; a closed lane's doesn't", () => {
		const read = input();
		const spent = withCharter(read, charter => ({ ...charter, charter: { ...charter.charter, budget: { nanoUsd: 1, tokens: 1_000_000 } } }));
		expect(home(spent).needsYou.filter(item => item.kind === "budget_spent").map(item => item.kind === "budget_spent" && item.scope)).toEqual(["lane:lane-v"]);
		const factorySpent = { ...read, checkout: { ...read.checkout, factoryBudget: { nanoUsd: 1_000_000_000_000, tokens: 1 } } };
		expect(home(factorySpent).needsYou.filter(item => item.kind === "budget_spent").map(item => item.kind === "budget_spent" && item.scope)).toEqual(["factory"]);
		const closedSpent = withCharter(spent, charter => ({ ...charter, front: { ...charter.front, status: "closed" }, charter: { ...charter.charter, open: false } }));
		expect(kinds(closedSpent)).not.toContain("budget_spent");
		// Long after every window closed: the factory's and each open lane's.
		const late = input(VISION_EVENTS, { asOf: new Date("2028-01-01T00:00:00Z") });
		expect(home(late).needsYou.filter(item => item.kind === "window").map(item => item.kind === "window" && item.scope)).toEqual(["factory", "lane:lane-a", "lane:lane-v"]);
		expect(home(input(VISION_EVENTS, { withLaneB: true })).needsYou.filter(item => item.kind === "window")).toEqual([{ kind: "window", scope: "lane:lane-b", title: "Beta", window: NOT_RECORDED }]);
	});

	test("a broken hash chain appears", () => {
		const read = input();
		const broken = { ...read, log: { ...read.log, chain: { ok: false, seq: 7, reason: "its hash doesn't match" } as const } };
		expect(home(broken).needsYou[0]).toEqual({ kind: "chain_broken", seq: 7, reason: "its hash doesn't match" });
	});
});

describe("every light agrees with Needs you", () => {
	test("a verified task awaiting review lights itself and its lane blue, as Home's headline counts it, until it merges", () => {
		const waiting = input();
		expect(home(waiting).needsYou.map(item => item.kind)).toEqual(["review"]);
		expect(task(waiting, "t-v2").lamp).toEqual({ color: "blue", reasons: [{ color: "blue", text: "Its pull request awaits your review.", fact: "task.verified", seq: 34 }] });
		expect(lane(waiting, "lane-v").lane.lamp.color).toBe("blue");
		const merged = input([...VISION_EVENTS, cp("change.merged", "t-v2", { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "9".repeat(40) })]);
		expect([home(merged).needsYou.length, task(merged, "t-v2").lamp.color, lane(merged, "lane-v").lane.lamp.color]).toEqual([0, "white", "amber"]);
		// Its squash commit on main clears it the same way, before the log records the merge.
		const history = waiting.checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		const squashed = { ...waiting, checkout: { ...waiting.checkout, history: { ...history, pullRequests: [{ number: 12, title: "Fix the index", commit: "a".repeat(40), date: "2026-12-01T11:00:00.000Z", serves: [], builds: [], malformed: [] }, ...history.pullRequests] } } };
		expect([home(squashed).needsYou.length, task(squashed, "t-v2").lamp.color, task(squashed, "t-v2").station, task(squashed, "t-v2").after]).toEqual([0, "white", "Main", { kind: "merged on main", number: 12, commit: "a".repeat(40) }]);
		// Its merge recorded too: still merged on main, and its definition never says the log lacks the merge.
		const both = input([...VISION_EVENTS, cp("change.merged", "t-v2", { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "a".repeat(40) })]);
		const bothSquashed = task({ ...both, checkout: squashed.checkout }, "t-v2");
		expect(bothSquashed.after).toEqual({ kind: "merged on main", number: 12, commit: "a".repeat(40) });
		expect(afterTerm(bothSquashed.after)).toEqual({ name: "Merged", definition: "Its pull request's squash commit is on main's first-parent history." });
		// A "(#12)" on main is this repository's: a task whose pull request is on another repository is not merged by it.
		const elsewhere = input(VISION_EVENTS.map(event => (event.type === "task.recorded" && event.task === "t-v2" && typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload) ? { ...event, payload: { ...event.payload, repo: "Owner/Elsewhere" } } : event)));
		const elsewhereTask = task({ ...elsewhere, checkout: squashed.checkout }, "t-v2");
		expect([elsewhereTask.after, elsewhereTask.lamp.color, home({ ...elsewhere, checkout: squashed.checkout }).needsYou.map(item => item.kind)]).toEqual([null, "blue", ["review"]]);
	});

	test("an open lane whose every criterion is built lights blue, as Home asks to close it", () => {
		const built = withCharter(input([]), allBuilt);
		expect(home(built).needsYou.map(item => item.kind)).toEqual(["lane_built"]);
		expect(lane(built, "lane-v").lane.lamp).toEqual({ color: "blue", reasons: [{ color: "blue", text: "All its criteria are built; close it once you've checked they're met." }] });
		expect(lane(input([]), "lane-v").lane.lamp.color).toBe("white");
	});
});

describe("the blue lamp", () => {
	test("is lit exactly when Needs you isn't empty", () => {
		const waiting = input();
		expect([home(waiting).needsYou.length, flow(waiting).needsYou, flow(waiting).lamp.color]).toEqual([1, 1, "blue"]);
		// Merged, t-v2 needs nothing; t-v4's refused launch leaves the factory with a problem, never blue.
		const merged = input([...VISION_EVENTS, cp("change.merged", "t-v2", { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "9".repeat(40) })]);
		expect([home(merged).needsYou.length, flow(merged).needsYou, flow(merged).lamp.color]).toEqual([0, 0, "amber"]);
		expect(flow(merged).lamp.reasons.filter(reason => reason.color === "blue")).toEqual([]);
		// An approval request lights its task's lamp, and the factory's blue only through Needs you.
		const asked = input([...VISION_EVENTS.slice(0, 3), cp("approval.requested", "t-v1", { request: "req-v", issue: 50, action: { kind: "budget_raise", money_usd: 1, tokens: 0 }, cites: [] })]);
		expect([flow(asked).needsYou, flow(asked).lamp.color, flow(asked).lamp.reasons.filter(reason => reason.color === "blue").map(reason => reason.text)]).toEqual([1, "blue", ["1 thing needs you: see Home."]]);
	});
});

describe("Moving now and Waiting to start", () => {
	test("Moving now lists only tasks working, at their checks or being verified, each with how long it has been there", () => {
		const read = input();
		// t-v1's verifier gave a failing verdict and is still being verified. t-v2 is verified, t-v3 closed, t-v4 queued.
		const moving = home(read).movingNow;
		expect(moving.map(task => [task.task, task.station, task.state.state])).toEqual([["t-v1", "Assay", "verifying"]]);
		for (const task of moving) expect(task.elapsedMs).toBe(AS_OF.getTime() - Date.parse(task.since));
		const working = home(input(VISION_EVENTS, { at: 3 })).movingNow;
		expect(working.map(task => [task.task, task.station, task.since, task.elapsedMs])).toEqual([["t-v1", "Cells", eventTime(2), AS_OF.getTime() - Date.parse(eventTime(2))]]);
		const verifying = home(input(VISION_EVENTS, { at: 31 })).movingNow;
		expect(verifying.map(task => [task.task, task.station])).toEqual([
			["t-v1", "Assay"],
			["t-v2", "Assay"],
		]);
		expect(home(input(VISION_EVENTS, { at: 30 })).movingNow.map(task => [task.task, task.station, task.state.state])).toEqual([
			["t-v1", "Assay", "verifying"],
			["t-v2", "Gates", "gating"],
		]);
		// Submitted, then its checks running: both at its checks, since it submitted.
		expect(home(input(VISION_EVENTS, { at: 9 })).movingNow.map(task => [task.task, task.station, task.state.state, task.since])).toEqual([["t-v1", "Gates", "submitted", eventTime(9)]]);
		expect(home(input(VISION_EVENTS, { at: 10 })).movingNow.map(task => [task.task, task.station, task.state.state, task.since])).toEqual([["t-v1", "Gates", "gating", eventTime(9)]]);
	});

	test("a task run by hand that submitted, with nothing recorded after, is folded apart, never moving; an orchestrator's task at its checks moves", () => {
		const hand = (id: string): EventInput[] => [
			recordTask(id),
			cp("sandbox.started", id, { model: "model-x", sandbox: "img-s", gateway: "img-g", deadline: "2026-12-01T10:30:00.000Z" }),
			cp("change.submitted", id, { branch: `sf/${id}`, commit: "c1", commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: "https://github.com/owner/repo/pull/70" }),
			cp("sandbox.stopped", id, { reason: "exited", exit_code: 0, wall_ms: 1000 }),
			cp("task.run_ended", id, { reason: "submitted", pull_request: "https://github.com/owner/repo/pull/70", follow_ups: 0 }),
		];
		const projection = home(input([...VISION_EVENTS.slice(0, 10), ...hand("t-hand")]));
		expect(projection.handRuns).toEqual([{ task: "t-hand", lane: "lane-v", title: "Do t-hand.", pullRequest: "https://github.com/owner/repo/pull/70", seq: 13, ts: eventTime(13) }]);
		// t-v1, run by the orchestrator, is at its checks.
		expect(projection.movingNow.map(task => [task.task, task.station])).toEqual([["t-v1", "Gates"]]);
		// A check result after its submission: the hand run is followed again, and moves.
		const checked = home(input([...VISION_EVENTS.slice(0, 10), ...hand("t-hand"), cp("gate.result", "t-hand", { head: "c1", gate: "checks", result: "passed", conclusion: "success" })]));
		expect([checked.handRuns, checked.movingNow.map(task => task.task)]).toEqual([[], ["t-v1", "t-hand"]]);
		// A hand run that submitted and then ended out of time is closed, not done: not run by hand.
		const late = input([...VISION_EVENTS.slice(0, 10), ...hand("t-hand").slice(0, 4), cp("task.run_ended", "t-hand", { reason: "deadline", pull_request: "https://github.com/owner/repo/pull/70", follow_ups: 0 })]);
		const lateTask = task(late, "t-hand");
		expect([lateTask.after, lateTask.state, stationTerm(lateTask.station, lateTask.state, lateTask.after)?.name, home(late).handRuns]).toEqual([null, { state: "closed", outcome: "not_done", reason: "deadline" }, "Closed, not done", []]);
	});

	test("names each required check in plain words", () => {
		const recently = home(input([...VISION_EVENTS.slice(0, 9), cp("gate.result", "t-v1", { head: "1".repeat(40), gate: "checks", result: "passed" }), cp("gate.result", "t-v1", { head: "1".repeat(40), gate: "secret-scan", result: "failed" }), cp("gate.result", "t-v1", { head: "1".repeat(40), gate: "lint", result: "timed_out" })])).recently;
		expect(recently.slice(0, 3).map(event => eventSentence(event))).toEqual(["t-v1: its lint check didn't finish within the hour it is given.", "t-v1: its secret scan failed.", "t-v1: its CI checks passed."]);
	});

	test("Waiting to start holds queued and held tasks, and nothing else", () => {
		const read = input([...VISION_EVENTS, recordTask("t-h1"), cp("task.held", "t-h1", { code: "factory_budget" })]);
		expect(home(read).waitingToStart.map(task => [task.task, task.state])).toEqual([
			["t-v4", { state: "queued" }],
			["t-h1", { state: "held", code: "factory_budget" }],
		]);
	});

	test("a task whose squash commit is on main is neither moving nor waiting, though the log doesn't record the merge", () => {
		const read = input();
		const history = read.checkout.history;
		if (history === NOT_RECORDED) throw new Error("the vision checkout is a git checkout");
		const squashed = { ...history, pullRequests: [{ number: 11, title: "t-v1's work", commit: "a".repeat(40), date: "2026-12-01T11:00:00.000Z", serves: [], builds: [], malformed: [] }, ...history.pullRequests] };
		expect(home({ ...read, checkout: { ...read.checkout, history: squashed } }).movingNow).toEqual([]);
	});
});

describe("Recently", () => {
	test("lists only notable events, newest first, at most ten", () => {
		const recently = home(input()).recently;
		// t-v2's session ended (29) because it submitted (27), which is listed: the end is left out.
		expect(recently.map(event => event.seq)).toEqual([40, 38, 37, 36, 35, 34, 32, 30, 27, 23]);
		for (const event of recently) expect(NOTABLE_TYPES).toContain(event.type);
		expect(home(input(VISION_EVENTS, { at: 3 })).recently.map(event => [event.seq, event.type])).toEqual([
			[2, "task.session_started"],
			[1, "task.recorded"],
		]);
	});

	test("never lists model calls, sandboxes, reserved actions, pushes or a verifier's commands", () => {
		for (const type of ["model.reserved", "model.call", "model.refused", "sandbox.started", "sandbox.stopped", "reserved.taken", "reserved.failed", "change.pushed", "verification.run", "approvals.closed"]) expect(NOTABLE_TYPES).not.toContain(type);
		// An approvals issue closing is the channel's bookkeeping: Recently leaves it out.
		const closed = home(input([...VISION_EVENTS, factoryEvent("approvals.closed", { issue: 50 }), factoryEvent("images.cleared", { scanned_at: "2026-12-01T11:00:00.000Z" })])).recently;
		expect([closed[0]?.type, closed.some(event => event.type === "approvals.closed")]).toEqual(["images.cleared", false]);
	});
});

describe("Lanes", () => {
	test("one row per open lane: built of total, the criteria still open, spend, window; closed lanes on a line each", () => {
		const projection = home(input());
		expect(projection.lanes.map(row => [row.id, row.built, row.criteria, row.open.map(criterion => criterion.number)])).toEqual([
			["lane-a", 0, 2, [1, 2]],
			["lane-v", 2, 7, [1, 2, 4, 5, 7]],
		]);
		expect(projection.lanes[1]?.open[0]).toEqual({ number: 1, title: "Nothing yet.", status: "not started" });
		expect(projection.closedLanes).toEqual([{ id: "lane-c", title: "Gamma", closed: NOT_RECORDED }]);
	});
});
