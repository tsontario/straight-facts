import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import type { JsonValue } from "../event-log/canonical-json";
import { taskState, type TaskState } from "./state";

const TASK = "t-docs-0001";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
/** The roster's handles. */
const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);

describe("a task's state, rebuilt from its recorded events", () => {
	let dir: string;
	let log: EventLog;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-state-"));
		log = EventLog.open(join(dir, "events.sqlite"));
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Records an event of the task's, the control plane's unless `actor` says otherwise, and returns the task's state after it. */
	const after = (type: string, payload: JsonValue = {}, actor = "control-plane", task = TASK): TaskState | undefined => {
		log.append({ type, actor, task, lane: "lane-0002", payload });
		// Rebuilt from the log, as a restarted orchestrator would, not carried from the last call.
		const reopened = EventLog.open(join(dir, "events.sqlite"));
		try {
			return taskState(reopened, APPROVERS, TASK);
		} finally {
			reopened.close();
		}
	};
	const recorded = (): TaskState | undefined => after("task.recorded", { kind: "docs" }, "@approver");
	const session = (n: number, role = "doer"): TaskState | undefined => after("task.session_started", { session: n, role, purpose: n === 1 ? "work" : "retry", minutes: 30 });
	const submit = (head: string): TaskState | undefined => {
		after("change.pushed", { branch: `sf/${TASK}`, commit: head });
		return after("change.submitted", { branch: `sf/${TASK}`, commit: head, pull_request: "https://example.invalid/pull/1" });
	};

	test("follows a task through every state of decision 0007's table, in order", () => {
		expect(taskState(log, APPROVERS, TASK)).toBeUndefined();
		// A refusal isn't a task.
		expect(after("task.refused", { code: "no_lane" })).toBeUndefined();
		expect(recorded()).toEqual({ state: "queued" });
		expect(after("task.held", { code: "lane_budget" })).toEqual({ state: "held", code: "lane_budget" });
		expect(session(1)).toEqual({ state: "working" });
		expect(after("sandbox.started", {})).toEqual({ state: "working" });
		expect(submit(HEAD_A)).toEqual({ state: "working" });
		expect(after("task.session_ended", { session: 1, reason: "submitted", minutes: 12 })).toEqual({ state: "submitted" });
		expect(after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "passed" })).toEqual({ state: "gating" });
		expect(after("verification.started", { head: HEAD_A })).toEqual({ state: "verifying" });
		expect(after("task.verified", { head: HEAD_A })).toEqual({ state: "done" });
		expect(after("task.closed", { outcome: "merged" })).toEqual({ state: "closed", outcome: "merged" });
	});

	test("closes a task not done, with its reason, and keeps it closed whatever follows", () => {
		recorded();
		session(1);
		expect(after("task.closed", { outcome: "not_done", reason: "deadline" })).toEqual({ state: "closed", outcome: "not_done", reason: "deadline" });
		// The pull request's merge after the task closed, and anything else, change nothing.
		expect(after("task.closed", { outcome: "merged" })).toEqual({ state: "closed", outcome: "not_done", reason: "deadline" });
		expect(session(2)).toEqual({ state: "closed", outcome: "not_done", reason: "deadline" });
	});

	test("holds a task with each hold code, and starts it from the hold", () => {
		recorded();
		for (const code of ["halted", "lane_budget", "factory_budget"] as const) expect(after("task.held", { code })).toEqual({ state: "held", code });
		// A code that isn't a hold's changes nothing.
		expect(after("task.held", { code: "whim" })).toEqual({ state: "held", code: "factory_budget" });
		expect(session(1)).toEqual({ state: "working" });
		// A verification or gate wait can be held too.
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		after("verification.started", { head: HEAD_A });
		expect(after("task.held", { code: "halted" })).toEqual({ state: "held", code: "halted" });
		expect(after("verification.started", { head: HEAD_A })).toEqual({ state: "verifying" });
	});

	test("moves a gate wait held by a halt back to gating once its gates are read again", () => {
		recorded();
		session(1);
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "timed_out" });
		expect(after("task.held", { code: "halted" })).toEqual({ state: "held", code: "halted" });
		// Nothing records the lift: the gates' next result is the end of the hold.
		expect(after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "passed" })).toEqual({ state: "gating" });
	});

	test("queues a task again when a doer session ends without a submission, until the next session or its closing", () => {
		recorded();
		session(1);
		expect(after("task.session_ended", { session: 1, reason: "failed" })).toEqual({ state: "queued" });
		expect(session(2)).toEqual({ state: "working" });
		// The first session's submission doesn't count for the second.
		submit(HEAD_A);
		after("task.session_ended", { session: 2, reason: "submitted" });
		after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "failed" });
		expect(session(3)).toEqual({ state: "working" });
		expect(after("task.session_ended", { session: 3, reason: "lost" })).toEqual({ state: "queued" });
	});

	test("counts only the control plane's events, and only a doer's session as working", () => {
		recorded();
		expect(session(1, "verifier")).toEqual({ state: "queued" });
		expect(after("task.held", { code: "halted" }, "@someone")).toEqual({ state: "queued" });
		session(1);
		// A submission someone else claims, then the session's end: no submission.
		expect(after("change.submitted", { commit: HEAD_A, pull_request: "https://example.invalid/forged" }, "@someone")).toEqual({ state: "working" });
		expect(after("task.session_ended", { reason: "submitted" })).toEqual({ state: "queued" });
		expect(after("task.closed", { outcome: "merged" }, "@someone")).toEqual({ state: "queued" });
		// Another task's events are not this one's.
		expect(after("task.session_started", { role: "doer" }, "control-plane", "t-other")).toEqual({ state: "queued" });
	});

	test("starts a task only from a task.recorded by an approver on the roster, and from its first only", () => {
		// Anyone can append an event; only an approver records a task (decision 0007 §2), and only by recording it.
		expect(after("approval.granted", { request: "r-1" }, "@approver")).toBeUndefined();
		expect(after("task.recorded", { kind: "docs" }, "@someone")).toBeUndefined();
		expect(after("task.recorded", { kind: "docs" }, "control-plane")).toBeUndefined();
		expect(recorded()).toEqual({ state: "queued" });
		session(1);
		expect(after("task.recorded", {}, "@approver")).toEqual({ state: "working" });
	});

	test("moves to gating only from submitted, and ends a session only while working", () => {
		recorded();
		session(1);
		expect(after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "passed" })).toEqual({ state: "working" });
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		expect(after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "passed" })).toEqual({ state: "gating" });
		expect(after("task.session_ended", { reason: "submitted" })).toEqual({ state: "gating" });
		expect(after("sandbox.started", {})).toEqual({ state: "gating" });
	});

	test("queues a done or submitted task whose head a catch-up found conflicted, and a session's submission found so while it ran", () => {
		recorded();
		session(1);
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		after("verification.started", { head: HEAD_A });
		after("task.verified", { head: HEAD_A });
		// A conflict on a head the branch isn't at, or someone else's claim of one, changes nothing.
		expect(after("change.conflicted", { head: HEAD_B, main: "c".repeat(40), reason: "conflict" })).toEqual({ state: "done" });
		expect(after("change.conflicted", { head: HEAD_A, main: "c".repeat(40), reason: "conflict" }, "@someone")).toEqual({ state: "done" });
		expect(after("change.conflicted", { head: HEAD_A, main: "c".repeat(40), reason: "conflict" })).toEqual({ state: "queued" });
		// The conflict session's submission awaits its gates.
		session(2);
		submit(HEAD_B);
		expect(after("task.session_ended", { reason: "submitted" })).toEqual({ state: "submitted" });
		// A catch-up while a session runs: its submission, found conflicted, queues another.
		session(3);
		submit(HEAD_A);
		expect(after("change.conflicted", { head: HEAD_A, main: "d".repeat(40), reason: "writes" })).toEqual({ state: "working" });
		expect(after("task.session_ended", { reason: "submitted" })).toEqual({ state: "queued" });
	});

	test("forgets a conflict once the head moves: a session that submits again after a catch-up found its submission conflicted awaits its gates", () => {
		recorded();
		session(1);
		submit(HEAD_A);
		expect(after("change.conflicted", { head: HEAD_A, main: "c".repeat(40), reason: "conflict" })).toEqual({ state: "working" });
		// The agent merges main and submits its resolution, in the same session.
		submit(HEAD_B);
		expect(after("task.session_ended", { reason: "submitted" })).toEqual({ state: "submitted" });
	});

	test("closes a task whose pull request was merged, or closed without merging, unless it was closed already", () => {
		recorded();
		session(1);
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		expect(after("change.merged", { pull_request: "https://example.invalid/pull/1", merge_commit: null }, "@someone")).toEqual({ state: "submitted" });
		expect(after("change.merged", { pull_request: "https://example.invalid/pull/1", merge_commit: null })).toEqual({ state: "closed", outcome: "merged" });
		expect(after("task.closed", { outcome: "merged" })).toEqual({ state: "closed", outcome: "merged" });
		const other = (type: string): TaskState | undefined => {
			log.append({ type, actor: "control-plane", task: "t-other", lane: "lane-0002", payload: { pull_request: "https://example.invalid/pull/2" } });
			return taskState(log, APPROVERS, "t-other");
		};
		log.append({ type: "task.recorded", actor: "@approver", task: "t-other", lane: "lane-0002", payload: {} });
		expect(other("change.closed")).toEqual({ state: "closed", outcome: "not_done", reason: "closed" });
		expect(other("change.merged")).toEqual({ state: "closed", outcome: "not_done", reason: "closed" });
	});

	test("is done only for the branch's current head: a later head awaits its gates again", () => {
		recorded();
		session(1);
		submit(HEAD_A);
		after("task.session_ended", { reason: "submitted" });
		after("verification.started", { head: HEAD_A });
		// A verdict on a head the branch isn't at isn't done.
		expect(after("task.verified", { head: HEAD_B })).toEqual({ state: "verifying" });
		expect(after("task.verified", { head: HEAD_A })).toEqual({ state: "done" });
		// The control plane's clean catch-up moves the branch to a merge.
		expect(after("change.synced", { branch: `sf/${TASK}`, commit: HEAD_B, main: "c".repeat(40) })).toEqual({ state: "submitted" });
		expect(after("gate.result", { gate: "checks", head: HEAD_B, conclusion: "passed" })).toEqual({ state: "gating" });
		expect(after("task.verified", { head: HEAD_A })).toEqual({ state: "gating" });
		expect(after("task.verified", { head: HEAD_B })).toEqual({ state: "done" });
		// Any control-plane push to the branch does the same.
		expect(after("change.pushed", { branch: `sf/${TASK}`, commit: HEAD_A })).toEqual({ state: "submitted" });
		after("task.verified", { head: HEAD_A });
		expect(after("change.submitted", { branch: `sf/${TASK}`, commit: HEAD_B, pull_request: "https://example.invalid/pull/1" })).toEqual({ state: "submitted" });
		// Someone else's claim of a push doesn't move the branch.
		after("task.verified", { head: HEAD_B });
		expect(after("change.synced", { commit: HEAD_A }, "@someone")).toEqual({ state: "done" });
	});

	test("leaves done for a failing check on the verified head: gating for a gate, submitted for a verdict; a check on another head leaves it done", () => {
		const verifiedOn = (head: string): void => {
			session(1);
			submit(head);
			after("task.session_ended", { reason: "submitted" });
			after("verification.started", { head });
			expect(after("task.verified", { head })).toEqual({ state: "done" });
		};
		recorded();
		verifiedOn(HEAD_A);
		// Checks on a head the branch isn't at, and passing checks on its own, leave it done.
		expect(after("gate.result", { gate: "checks", head: HEAD_B, result: "failed", conclusion: "failure" })).toEqual({ state: "done" });
		expect(after("verification.verdict", { verification: 2, head: HEAD_B, outcome: "fail" })).toEqual({ state: "done" });
		expect(after("gate.result", { gate: "checks", head: HEAD_A, result: "passed", conclusion: "success" })).toEqual({ state: "done" });
		expect(after("verification.verdict", { verification: 2, head: HEAD_A, outcome: "pass" })).toEqual({ state: "done" });
		// Someone else's claim of a failure counts for nothing.
		expect(after("gate.result", { gate: "checks", head: HEAD_A, result: "failed", conclusion: "failure" }, "@someone")).toEqual({ state: "done" });
		expect(after("gate.result", { gate: "checks", head: HEAD_A, result: "timed_out", conclusion: null })).toEqual({ state: "gating" });
		verifiedOn(HEAD_B);
		expect(after("verification.verdict", { verification: 3, head: HEAD_B, outcome: "criteria" })).toEqual({ state: "submitted" });
	});

	describe("of a task run by hand, which records no sessions", () => {
		test("is working once its sandbox starts, and submitted when its run ends submitted", () => {
			recorded();
			expect(after("sandbox.started", {})).toEqual({ state: "working" });
			submit(HEAD_A);
			expect(after("task.run_ended", { reason: "submitted", pull_request: "https://example.invalid/pull/1", follow_ups: 0 })).toEqual({ state: "submitted" });
			expect(after("gate.result", { gate: "checks", head: HEAD_A, conclusion: "passed" })).toEqual({ state: "gating" });
			// A second run end changes nothing.
			expect(after("task.run_ended", { reason: "failed" })).toEqual({ state: "gating" });
		});

		test("is closed not done, with the run's reason, when its run ends any other way", () => {
			for (const reason of ["no_submission", "deadline", "halted", "interrupted"]) {
				const task = `t-${reason.replace("_", "-")}`;
				log.append({ type: "task.recorded", actor: "@approver", task, lane: "lane-0002", payload: {} });
				log.append({ type: "sandbox.started", actor: "control-plane", task, lane: "lane-0002", payload: {} });
				log.append({ type: "task.run_ended", actor: "control-plane", task, lane: "lane-0002", payload: { reason, pull_request: null, follow_ups: 0 } });
				expect(taskState(log, APPROVERS, task)).toEqual({ state: "closed", outcome: "not_done", reason });
			}
			// A launch that failed before its sandbox started.
			recorded();
			expect(after("task.run_ended", { reason: "failed", pull_request: null, follow_ups: 0 })).toEqual({ state: "closed", outcome: "not_done", reason: "failed" });
		});

		test("reads a hand run's older task.recorded, which gives a deadline date, not minutes, like a new one", () => {
			expect(after("task.recorded", { kind: "docs", deadline: "2026-11-30T12:00:00.000Z" }, "@approver")).toEqual({ state: "queued" });
			expect(after("sandbox.started", {})).toEqual({ state: "working" });
		});
	});
});
