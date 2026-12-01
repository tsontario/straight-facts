import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventLog, type EventInput } from "../event-log/event-log";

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
