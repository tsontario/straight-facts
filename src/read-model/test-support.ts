import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventLog, type EventInput } from "../event-log/event-log";
import type { Checkout } from "./checkout";
import { readLog } from "./log";
import { task } from "./projections";
import { NOT_RECORDED } from "./types";

/**
 * For tests: a checkout with three lanes, and a log recorded through `EventLog` with the
 * events code on main appends for two tasks run by hand, a refused task, an approval
 * request, an interruption and halts. The clock moves one minute per event from
 * `LOG_START`.
 */

export const APPROVER = "@approver-one";
export const LOG_START = Date.parse("2026-12-01T10:00:00Z");
export const AS_OF = new Date("2026-12-01T12:00:00Z");
export const PULL_REQUEST = "https://github.com/owner/repo/pull/7";

/** The checkout's files, by path. */
export const CHECKOUT_FILES: Readonly<Record<string, string>> = {
	"APPROVERS.md": `# Approvers\n\n| Approver | Since |\n|---|---|\n| [${APPROVER}](https://github.com/approver-one) | 2026-11-27 |\n`,
	"lanes/README.md": "# Lanes\n",
	"lanes/factory-budget.yml": "money_usd: 100\ntokens: 10000000\nwall_clock_weeks: 12\nwindow_start: 2026-11-01\n",
	"lanes/0001-alpha.md": [
		"---",
		"id: lane-a",
		"title: Alpha",
		"status: open",
		"priority: 1",
		`sponsor: "${APPROVER}"`,
		"opened: 2026-11-01",
		"budget:",
		"  money_usd: 10",
		"  tokens: 1000000",
		"  wall_clock_weeks: 6",
		"---",
		"",
		"## Goal",
		"",
		"Make alpha.",
		"",
		"## Success criteria",
		"",
		"1. **Alpha works.** It is shown by a test.",
		"   - A detail that is not a criterion.",
		"2. Alpha is documented. In the docs.",
		"",
		"## Scope",
		"",
		"Alpha only.",
		"",
	].join("\n"),
	"lanes/0002-beta.md": [
		"---",
		"id: lane-b",
		"title: Beta",
		"status: open",
		"priority: 2",
		"opened: YYYY-MM-DD # the day the approver accepts this charter",
		"budget:",
		"  money_usd: 5",
		"  tokens: 500000",
		"  wall_clock_weeks: 4",
		"---",
		"",
		"## Goal",
		"",
		"Make beta.",
		"",
	].join("\n"),
	"lanes/0003-gamma.md": [
		"---",
		"id: lane-c",
		"title: Gamma",
		"status: closed",
		"priority: 3",
		"opened: 2026-10-01",
		"budget:",
		"  money_usd: 1",
		"  tokens: 1000",
		"  wall_clock_weeks: 1",
		"---",
		"",
	].join("\n"),
	"laws/L-0001-core.md": "---\nid: L-0001\ntitle: Core\nstatus: active\nenforcement: [review]\n---\n",
	"laws/L-0005-halt.md": "---\nid: L-0005\ntitle: Halt\nstatus: active\nenforcement: [ci]\n---\n",
	"laws/L-0006-reserved.md": "---\nid: L-0006\ntitle: Reserved\nstatus: active\nenforcement: [advisory]\n---\n",
	"laws/L-0024-sandbox.md": "---\nid: L-0024\ntitle: Sandbox\nstatus: active\nenforcement: [review, ci]\n---\n",
	"laws/L-0037-supervision.md": "---\nid: L-0037\ntitle: Supervision\nstatus: active\nenforcement: [advisory]\n---\n",
	"laws/README.md": "# Laws\n",
	"amendments/0001-first.md": "---\nid: A-0001\ntitle: First\nkind: law\nstatus: approved\nproposed: 2026-11-01\napproved: 2026-11-02\n---\n",
	"amendments/0002-second.md": "---\nid: A-0002\ntitle: Second\nkind: constitution\nstatus: proposed\nproposed: 2026-11-30\n---\n",
	"docs/decisions/0001-one.md": "# 0001: The first decision\n\n- **Status:** accepted 2026-11-27\n",
	"docs/decisions/0002-two.md": "# 0002: The second decision\n\nNo status line.\n",
};

export function writeCheckout(root: string): void {
	for (const [path, text] of Object.entries(CHECKOUT_FILES)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
}

const CP = "control-plane";

/**
 * The Vision's checkout: the checkout above, with a lane whose five criteria each stand
 * differently, and two decisions with build orders. `writeVisionCheckout` makes it a git
 * checkout whose `main` has `HISTORY` on its first-parent line.
 */
export const VISION_FILES: Readonly<Record<string, string>> = {
	...CHECKOUT_FILES,
	"lanes/0004-vision.md": [
		"---",
		"id: lane-v",
		"title: Vision",
		"status: open",
		"priority: 4",
		"opened: 2026-11-01",
		"budget:",
		"  money_usd: 50",
		"  tokens: 5000000",
		"  wall_clock_weeks: 8",
		"---",
		"",
		"## Goal",
		"",
		"Show **each criterion** with its work. <script>alert(1)</script> See [the guide](https://example.com/guide) and `src/x.ts`.",
		"",
		"## Success criteria",
		"",
		"1. **Nothing yet.** No work names it. It cites [decision 0003](../docs/decisions/0003-three.md) §2 and [decision 0004 §1](../docs/decisions/0004-four.md), which it doesn't build.",
		"2. **Served by a pull request.** A merged pull request's `Serves:` line names it.",
		"3. **Built.** [Decision 0003](../docs/decisions/0003-three.md) is built.",
		"   - Each of its steps is merged.",
		"4. **Half built.** [Decision 0004](../docs/decisions/0004-four.md) is built.",
		"5. **Served by tasks.** Tasks whose records name it.",
		"6. **Cites a step.** Its context links [decision 0003](../docs/decisions/0003-three.md) whole. Built by [decision 0004](../docs/decisions/0004-four.md) step 2.",
		"7. **Cites a step the build order lacks.**",
		"   - Built by [decision 0003](../docs/decisions/0003-three.md) steps 2 and 9.",
		"",
		"## Scope",
		"",
		"**In scope:**",
		"- the vision;",
		"  - nested;",
		"- [a link](../docs/x.md).",
		"",
	].join("\n"),
	"docs/decisions/0003-three.md": "# 0003: The third decision\n\n- **Status:** accepted\n\n## Build order\n\n1. **First.** One pull request.\n   - Tests.\n2. **Second,** another.\n\n## Consequences\n\n1. Not a step.\n",
	"docs/decisions/0004-four.md": "# 0004: The fourth decision\n\n## Build order\n\n1. **One.**\n2. **Two:** in parts.\n3. **Three.**\n",
	// #4 carried a closed #90's step; #77 merged nowhere; two entries are malformed.
	"lanes/carried.toml": [
		"[[carried]]",
		"pr = 4",
		"carries = 90",
		'builds = ["decision 0004 step 1"]',
		"",
		"[[carried]]",
		"pr = 77",
		"carries = 76",
		'builds = ["decision 0004 step 3"]',
		"",
		"[[carried]]",
		'pr = "x"',
		"carries = 1",
		'builds = ["decision 0004 step 3"]',
		"",
		"[[carried]]",
		"pr = 5",
		"carries = 91",
		'builds = ["the third step"]',
		"",
	].join("\n"),
};

/**
 * A commit of the Vision's history: its message, whether it lands on a side branch merged
 * into main with a merge commit, and whether it is the newest whose title links work.
 */
export interface HistoryEntry {
	readonly message: string;
	readonly side?: boolean;
	readonly titleLinksBefore?: boolean;
}

/** Oldest first. */
export const HISTORY: readonly HistoryEntry[] = [
	{ message: "Ratify the laws" },
	{ message: "Open lane-v (#1)" },
	{ message: "Build the first step (decision 0003 step 1) (#2)" },
	{
		message: [
			"Write the vision docs (#3)",
			"",
			"What and why.",
			"",
			"Serves: lane-v #2",
			"Serves: lane-zz #1",
			"Serves: lane-v #9",
			"Serves: lane-v two",
			"Builds: decision 0009 step 1",
			"Builds: decision 0002 step 1",
		].join("\n"),
	},
	{ message: "Second step (#4)\n\nBuilds: decision 0003 step 2\r\nBuilds: decision 0003 step 9\r\n" },
	{ message: "Part of step two (decision 0004, step 2a) (#5)", titleLinksBefore: true },
	// After the convention: a title's links are an agent's words, and link nothing.
	{ message: "Claim the last step (decision 0004 step 3; lane-0001, criterion 1) (#6)" },
	{ message: "Side work (#99)\n\nServes: lane-v #1", side: true },
	{ message: "Tidy, pushed straight to main" },
];

/**
 * Writes the Vision's checkout at `root`, as a git checkout whose `main` has `HISTORY`, one
 * day apart from 2026-11-20, and whose `lanes/carried.toml` names the commit `HISTORY` marks
 * as `title_links_before`. Returns that commit.
 */
export function writeVisionCheckout(root: string): string {
	for (const [path, text] of Object.entries(VISION_FILES)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	const git = (args: readonly string[], day = 20): string => {
		const date = `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`;
		const identity = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
		const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-C", root, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...identity } });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
		return result.stdout.toString().trim();
	};
	git(["init", "--quiet", "--initial-branch=main"]);
	git(["add", "--all"]);
	let cutoff = "";
	HISTORY.forEach((entry, index) => {
		const day = 20 + index;
		if (entry.side) {
			git(["checkout", "--quiet", "-b", "side"], day);
			git(["commit", "--quiet", "--allow-empty", "-m", entry.message], day);
			git(["checkout", "--quiet", "main"], day);
			git(["merge", "--quiet", "--no-ff", "-m", "Merge the side branch", "side"], day);
		} else {
			git(["commit", "--quiet", "--allow-empty", "-m", entry.message], day);
		}
		if (entry.titleLinksBefore) cutoff = git(["rev-parse", "HEAD"]);
	});
	// The approver records the commit once it is on main: the file in the checkout names it.
	writeFileSync(join(root, "lanes/carried.toml"), `title_links_before = "${cutoff}"\n\n${VISION_FILES["lanes/carried.toml"]}`);
	return cutoff;
}

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);

function visionTask(task: string, serves: number[], acceptance: readonly string[] = ["the docs say how", "the docs are linked"]): EventInput {
	return {
		type: "task.recorded",
		actor: APPROVER,
		lane: "lane-v",
		task,
		payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: [...acceptance], serves, instructions: `Do ${task}.` },
	};
}

function cp(type: string, task: string, payload: EventInput["payload"]): EventInput {
	return { type, actor: CP, lane: "lane-v", task, payload };
}

/**
 * An orchestrator's log for lane-v: `seq` is the index plus one. t-v1 serves criterion 5, is
 * gated and verified, and its verdict fails; its verifier session `t-v1--v1` and run
 * `t-v1--v1--r1` have events of their own. t-v2 serves 5 and 2, gets past a refusal and is
 * done. t-v3 is upkeep, closed not done. t-v4 serves 2, and a launch refusal blocks it.
 */
export const VISION_EVENTS: readonly EventInput[] = [
	/* 1 */ visionTask("t-v1", [5]),
	/* 2 */ cp("task.session_started", "t-v1", { role: "doer", session: 1, purpose: "work", minutes: 20 }),
	/* 3 */ cp("sandbox.started", "t-v1", { model: "model-x", sandbox: "img-s", gateway: "img-g", purpose: "work", minutes: 20, deadline: "2026-12-01T10:22:00.000Z" }),
	/* 4 */ cp("model.reserved", "t-v1", { reservation: "r1", model: "model-x", counted_input: 10, max_tokens: 900, reserved_nano_usd: 400_000_000, reserved_tokens: 1000 }),
	/* 5 */ cp("model.call", "t-v1", { reservation: "r1", provider: "anthropic", model: "model-x", status: 200, settled: "usage", usage: null, cost_nano_usd: 200_000_000, tokens: 800, latency_ms: 5, request_sha256: "a", response_sha256: "b" }),
	/* 6 */ cp("change.pushed", "t-v1", { branch: "sf/t-v1", commit: H1 }),
	/* 7 */ cp("change.submitted", "t-v1", { branch: "sf/t-v1", commit: H1, commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: "https://github.com/owner/repo/pull/11" }),
	/* 8 */ cp("sandbox.stopped", "t-v1", { reason: "exited", exit_code: 0, wall_ms: 300_000 }),
	/* 9 */ cp("task.session_ended", "t-v1", { role: "doer", session: 1, reason: "submitted", pull_request: "https://github.com/owner/repo/pull/11", minutes: 5, follow_ups: 0 }),
	/* 10 */ cp("gate.result", "t-v1", { head: H1, gate: "ci", result: "passed", conclusion: "success" }),
	/* 11 */ cp("verification.started", "t-v1", { verification: 1, session: "t-v1--v1", head: H1, model: "model-y", runtime: "omp", auth: "api_key", minutes: 20, run_minutes: 30, budget: { money_usd: 1, tokens: 100_000 } }),
	/* 12 */ cp("sandbox.started", "t-v1--v1", { model: "model-y", sandbox: "img-s", gateway: "img-g", purpose: "verification", minutes: 20, deadline: "2026-12-01T10:31:00.000Z" }),
	/* 13 */ cp("model.reserved", "t-v1--v1", { reservation: "r2", model: "model-y", counted_input: 10, max_tokens: 900, reserved_nano_usd: 90_000_000, reserved_tokens: 1000 }),
	/* 14 */ cp("model.call", "t-v1--v1", { reservation: "r2", provider: "anthropic", model: "model-y", status: 200, settled: "usage", usage: null, cost_nano_usd: 50_000_000, tokens: 300, latency_ms: 5, request_sha256: "c", response_sha256: "d" }),
	/* 15 */ cp("sandbox.started", "t-v1--v1--r1", { model: "model-y", sandbox: "img-s", gateway: "img-g", purpose: "run", minutes: 15, deadline: "2026-12-01T10:30:00.000Z" }),
	/* 16 */ cp("sandbox.stopped", "t-v1--v1--r1", { reason: "exited", exit_code: 1, wall_ms: 4000 }),
	/* 17 */ cp("verification.run", "t-v1", { verification: 1, run: 1, command_sha256: "e", exit_code: 1, timed_out: false, output_bytes: 10, cut: false, wall_ms: 4000 }),
	/* 18 */ cp("verification.run_refused", "t-v1", { verification: 1, code: "busy" }),
	/* 19 */ cp("verification.verdict", "t-v1", { verification: 1, session: "t-v1--v1", head: H1, criteria: ["met", "not_met"], gates: [], outcome: "fail", reasons_sha256: "f", comment: "https://github.com/owner/repo/pull/11#issuecomment-1", comment_id: 1, earlier: [] }),
	/* 20 */ cp("sandbox.stopped", "t-v1--v1", { reason: "exited", exit_code: 0, wall_ms: 240_000 }),
	/* 21 */ cp("verification.ended", "t-v1", { verification: 1, session: "t-v1--v1", reason: "verdict", minutes: 4, run_minutes: 0.07, runs: 1 }),
	/* 22 */ visionTask("t-v2", [5, 2], ["the index is fixed"]),
	/* 23 */ cp("task.session_started", "t-v2", { role: "doer", session: 1, purpose: "work", minutes: 20 }),
	/* 24 */ cp("sandbox.started", "t-v2", { model: "model-x", sandbox: "img-s", gateway: "img-g", purpose: "work", minutes: 20, deadline: "2026-12-01T10:43:00.000Z" }),
	/* 25 */ cp("change.refused", "t-v2", { code: "empty" }),
	/* 26 */ cp("change.pushed", "t-v2", { branch: "sf/t-v2", commit: H2 }),
	/* 27 */ cp("change.submitted", "t-v2", { branch: "sf/t-v2", commit: H2, commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: "https://github.com/owner/repo/pull/12" }),
	/* 28 */ cp("sandbox.stopped", "t-v2", { reason: "exited", exit_code: 0, wall_ms: 240_000 }),
	/* 29 */ cp("task.session_ended", "t-v2", { role: "doer", session: 1, reason: "submitted", pull_request: "https://github.com/owner/repo/pull/12", minutes: 4, follow_ups: 0 }),
	/* 30 */ cp("gate.result", "t-v2", { head: H2, gate: "ci", result: "passed", conclusion: "success" }),
	/* 31 */ cp("verification.started", "t-v2", { verification: 1, session: "t-v2--v1", head: H2, model: "model-y", runtime: "omp", auth: "api_key", minutes: 20, run_minutes: 30, budget: { money_usd: 1, tokens: 100_000 } }),
	/* 32 */ cp("verification.verdict", "t-v2", { verification: 1, session: "t-v2--v1", head: H2, criteria: ["met"], gates: [], outcome: "pass", reasons_sha256: "g", comment: "https://github.com/owner/repo/pull/12#issuecomment-2", comment_id: 2, earlier: [] }),
	/* 33 */ cp("verification.ended", "t-v2", { verification: 1, session: "t-v2--v1", reason: "verdict", minutes: 3, run_minutes: 0, runs: 0 }),
	/* 34 */ cp("task.verified", "t-v2", { head: H2, verification: 1 }),
	/* 35 */ visionTask("t-v3", []),
	/* 36 */ cp("task.closed", "t-v3", { outcome: "not_done", reason: "lane_window" }),
	/* 37 */ visionTask("t-v4", [2]),
	/* 38 */ cp("task.session_started", "t-v4", { role: "doer", session: 1, purpose: "work", minutes: 20 }),
	/* 39 */ cp("launch.refused", "t-v4", { code: "image_flagged", images: [] }),
	/* 40 */ cp("task.session_ended", "t-v4", { role: "doer", session: 1, reason: "image_flagged", pull_request: null, minutes: 0, follow_ups: 0 }),
];

function recorded(task: string, lane: string, instructions: string): EventInput {
	return {
		type: "task.recorded",
		actor: APPROVER,
		lane,
		task,
		payload: {
			repo: "Owner/Repo",
			kind: "docs",
			base: "c0ffee",
			model: "model-x",
			budget: { money_usd: 2, tokens: 2_000_000 },
			deadline_minutes: 10,
			acceptance: ["docs exist", "docs are linked"],
			instructions,
		},
	};
}

/** The recorded sequence; `seq` is its index plus one. */
export const EVENTS: readonly EventInput[] = [
	/* 1 */ recorded("t-1", "lane-a", "\n  Write the alpha docs.  \nThen link them."),
	/* 2 */ { type: "sandbox.started", actor: CP, lane: "lane-a", task: "t-1", payload: { model: "model-x", sandbox: "img-s", gateway: "img-g", deadline: "2026-12-01T10:11:00.000Z" } },
	/* 3 */ { type: "model.reserved", actor: CP, lane: "lane-a", task: "t-1", payload: { reservation: "r1", model: "model-x", counted_input: 10, max_tokens: 900, reserved_nano_usd: 500_000_000, reserved_tokens: 1000 } },
	/* 4 */ { type: "model.call", actor: CP, lane: "lane-a", task: "t-1", payload: { reservation: "r1", provider: "anthropic", model: "model-x", status: 200, settled: "usage", usage: null, cost_nano_usd: 120_000_000, tokens: 600, latency_ms: 5, request_sha256: "a", response_sha256: "b" } },
	/* 5 */ { type: "model.reserved", actor: CP, lane: "lane-a", task: "t-1", payload: { reservation: "r2", model: "model-x", counted_input: 10, max_tokens: 50, reserved_nano_usd: 30_000_000, reserved_tokens: 100 } },
	/* 6 */ { type: "change.refused", actor: CP, lane: "lane-a", task: "t-1", payload: { code: "empty" } },
	/* 7 */ { type: "change.pushed", actor: CP, lane: "lane-a", task: "t-1", payload: { branch: "sf/t-1", commit: "c1" } },
	/* 8 */ {
		type: "change.submitted",
		actor: CP,
		lane: "lane-a",
		task: "t-1",
		payload: { branch: "sf/t-1", commit: "c1", commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: PULL_REQUEST },
	},
	/* 9 */ { type: "approval.requested", actor: CP, lane: "lane-a", task: "t-1", payload: { request: "req-1", issue: 41, action: { kind: "budget_raise", money_usd: 1, tokens: 1000 }, cites: [] } },
	/* 10 */ { type: "sandbox.stopped", actor: CP, lane: "lane-a", task: "t-1", payload: { reason: "exited", exit_code: 0, wall_ms: 480_000 } },
	/* 11 */ { type: "task.run_ended", actor: CP, lane: "lane-a", task: "t-1", payload: { reason: "submitted", pull_request: PULL_REQUEST, follow_ups: 0 } },
	/* 12 */ recorded("t-2", "lane-a", "Fix the alpha index."),
	/* 13 */ { type: "sandbox.started", actor: CP, lane: "lane-a", task: "t-2", payload: { model: "model-x", sandbox: "img-s", gateway: "img-g", deadline: "2026-12-01T10:22:00.000Z" } },
	/* 14 */ { type: "task.refused", actor: CP, lane: "lane-b", task: "t-3", payload: { code: "no_criteria" } },
	/* 15 */ {
		type: "interruption.pending",
		actor: CP,
		payload: { category: "image_pin_stale", reference: "img-s", image: "sandbox", decision: "Repin the sandbox image?", options: ["Repin now", "Wait"], recommendation: "Repin now", evidence: { age_days: 40 } },
	},
	/* 16 */ { type: "interruption.delivered", actor: CP, payload: { interruption: 15, issue: 42 } },
	/* 17 */ { type: "halt.raised", actor: APPROVER, payload: { scope: "lane:lane-b", reason: "beta misbehaves" } },
	/* 18 */ { type: "halt.raised", actor: APPROVER, payload: { scope: "factory", reason: "" } },
	/* 19 */ { type: "halt.lifted", actor: APPROVER, payload: { scope: "factory" } },
	/* 20 */ { type: "halt.lifted", actor: "@someone-else", payload: { scope: "lane:lane-b" } },
	/* 21 */ { type: "halt.reported", actor: CP, payload: { scope: "lane:lane-b", raised: 17, issue: 43 } },
];

/** The time of event `seq`. */
export function eventTime(seq: number): string {
	return new Date(LOG_START + (seq - 1) * 60_000).toISOString();
}

/** Records `events` in a new log at `path`. */
export function recordLog(path: string, events: readonly EventInput[] = EVENTS): void {
	let times = 0;
	let ids = 0;
	const log = EventLog.open(path, { now: () => new Date(eventTime(++times)), newId: () => `event-${++ids}` });
	try {
		for (const event of events) log.append(event);
	} finally {
		log.close();
	}
}

/** A task as the read model shows it once an event naming it, or its verifier's sessions and runs, is recorded. */
export interface TaskAtEvent {
	readonly seq: number;
	readonly state: string;
	readonly station: string;
}

/**
 * The task `id`'s state and station after each event of the log at `path` that names it or
 * a verifier session or run of it, replaying the log up to that event: what a surface shows
 * at each step of a run, as the orchestrator recorded it.
 */
export function taskAtEachEvent(path: string, checkout: Checkout, id: string): TaskAtEvent[] {
	return readLog(path)
		.events.filter(event => event.task === id || event.task?.startsWith(`${id}--`))
		.map(event => {
			const view = task({ log: readLog(path, event.seq), checkout, asOf: new Date(event.ts) }, id);
			return { seq: event.seq, state: view.state === NOT_RECORDED ? NOT_RECORDED : view.state.state, station: view.station };
		});
}

/** The stations in the order a task reached them: each station once per arrival. */
export function stationsInTurn(steps: readonly TaskAtEvent[]): string[] {
	return steps.map(step => step.station).filter((station, index, all) => station !== all[index - 1]);
}
