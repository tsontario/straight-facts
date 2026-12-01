import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog } from "../event-log/event-log";
import { nextStep, type Failure, type NextStep } from "./verification";

const TASK = "t-next";
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const PR = "https://example.invalid/pull/1";
const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);
const START = Date.parse("2026-12-01T00:00:00Z");

describe("the next step after a task's submission, from the log", () => {
	let dir: string;
	let log: EventLog;
	let at: number;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-next-step-"));
		at = START;
		log = EventLog.open(join(dir, "events.sqlite"), { now: () => new Date(at) });
		record("task.recorded", { kind: "docs" }, "@approver");
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function record(type: string, payload: JsonValue, actor = "control-plane"): void {
		at += 1_000;
		log.append({ type, actor, task: TASK, lane: "lane-0002", payload });
	}
	/** A doer session of `purpose` that submits `head`. */
	function submitted(session: number, purpose: string, head: string): void {
		record("task.session_started", { role: "doer", session, purpose, minutes: 10 });
		record("change.submitted", { commit: head, pull_request: PR });
		record("task.session_ended", { role: "doer", session, reason: "submitted", pull_request: PR, minutes: 1, follow_ups: 0 });
	}
	function gate(head: string, name: string, result: string): void {
		record("gate.result", { head, gate: name, result, conclusion: result === "passed" ? "success" : "failure" });
	}
	/** Verification `number` of `head`, ended without a verdict, `reason`. */
	function verification(number: number, head: string, reason: string): void {
		record("verification.started", { verification: number, session: `${TASK}--v${number}`, head, model: "m" });
		record("verification.ended", { verification: number, session: `${TASK}--v${number}`, reason, minutes: 0, run_minutes: 0, runs: 0 });
	}
	const next = (gated: string | undefined = HEAD_1): NextStep => nextStep(log, APPROVERS, TASK, gated, 2);

	test("a verification that failed is retried, after the delay, until its third failure closes the task, verifier_failed", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "passed");
		verification(1, HEAD_1, "failed");
		expect(next()).toEqual({ step: "verify", head: HEAD_1, number: 2, retry: { failures: 1, at } });
		verification(2, HEAD_1, "lost");
		expect(next()).toEqual({ step: "verify", head: HEAD_1, number: 3, retry: { failures: 2, at } });
		verification(3, HEAD_1, "failed");
		expect(next()).toEqual({ step: "close", reason: "verifier_failed" });
	});

	test("a retry of the rework carries the failure the rework was started for, though the branch's head moved since", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "failed");
		const failure: Failure = { kind: "gates", gates: [{ gate: "checks", result: "failed", conclusion: "failure" }] };
		expect(next()).toEqual({ step: "session", purpose: "rework", failure });
		record("task.session_started", { role: "doer", session: 2, purpose: "rework", minutes: 10 });
		// A catch-up moved the branch while the rework ran; then the rework failed.
		record("change.synced", { commit: HEAD_2 });
		record("task.session_ended", { role: "doer", session: 2, reason: "failed", pull_request: PR, minutes: 1, follow_ups: 0 });
		expect(next()).toEqual({ step: "session", purpose: "retry", failure });
		// And so does a retry of that retry.
		record("task.session_started", { role: "doer", session: 3, purpose: "retry", minutes: 10 });
		record("task.session_ended", { role: "doer", session: 3, reason: "lost", pull_request: PR, minutes: 0, follow_ups: 0 });
		expect(next()).toEqual({ step: "session", purpose: "retry", failure });
	});

	test("a retry of a work session carries nothing", () => {
		record("task.session_started", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("task.session_ended", { role: "doer", session: 1, reason: "failed", pull_request: null, minutes: 0, follow_ups: 0 });
		expect(next()).toEqual({ step: "session", purpose: "retry" });
	});

	test("an interrupted verification starts again on the same head, with no retry spent", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "passed");
		verification(1, HEAD_1, "interrupted");
		expect(next()).toEqual({ step: "verify", head: HEAD_1, number: 2 });
		verification(2, HEAD_1, "interrupted");
		verification(3, HEAD_1, "interrupted");
		expect(next()).toEqual({ step: "verify", head: HEAD_1, number: 4 });
	});

	test("a gate that failed on an earlier head doesn't count on the rework's head", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "secret-scan", "passed");
		gate(HEAD_1, "checks", "failed");
		expect(next()).toMatchObject({ step: "session", purpose: "rework" });
		// The rework's head has no `checks` gate: its change no longer triggers it.
		submitted(2, "rework", HEAD_2);
		gate(HEAD_2, "secret-scan", "passed");
		expect(next(HEAD_2)).toEqual({ step: "verify", head: HEAD_2, number: 1 });
	});

	// Branch sync (decision 0007 §5).

	const HEAD_3 = "3".repeat(40);
	const HEAD_4 = "4".repeat(40);
	const MAIN = "d".repeat(40);
	/** Verification `number` of `head`, ended with a verdict whose outcome is `outcome`. */
	function judged(number: number, head: string, outcome: "pass" | "fail"): void {
		const session = `${TASK}--v${number}`;
		record("verification.started", { verification: number, session, head, model: "m" });
		const comment = { comment: `https://example.invalid/comment/${number}`, comment_id: number };
		record("verification.verdict", { verification: number, session, head, criteria: [outcome === "pass" ? "met" : "not_met"], gates: [], outcome, reasons_sha256: "0".repeat(64), ...comment, earlier: [] });
		record("verification.ended", { verification: number, session, reason: "verdict", minutes: 1, run_minutes: 0, runs: 0 });
	}
	const synced = (commit: string, head: string): void => record("change.synced", { branch: `sf/${TASK}`, commit, main: MAIN, head });

	test("a passing verdict carries to the clean catch-up of the head it passed, once the merge's gates pass, along a chain of catch-ups, and to nothing else", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "passed");
		judged(1, HEAD_1, "pass");
		expect(next()).toEqual({ step: "verified", head: HEAD_1, verification: 1 });
		record("task.verified", { head: HEAD_1, verification: 1 });
		expect(next()).toEqual({ step: "none" });
		// The merge awaits its gates, then is verified on the first verdict.
		synced(HEAD_2, HEAD_1);
		expect(next(HEAD_1)).toEqual({ step: "gates", head: HEAD_2 });
		gate(HEAD_2, "checks", "passed");
		expect(next(HEAD_2)).toEqual({ step: "verified", head: HEAD_2, verification: 1 });
		record("task.verified", { head: HEAD_2, verification: 1 });
		// The catch-up of that merge carries it on.
		synced(HEAD_3, HEAD_2);
		gate(HEAD_3, "checks", "passed");
		expect(next(HEAD_3)).toEqual({ step: "verified", head: HEAD_3, verification: 1 });
		record("task.verified", { head: HEAD_3, verification: 1 });
		// A merge recorded as of a head the control plane didn't push last carries nothing: it is verified anew.
		synced(HEAD_4, "9".repeat(40));
		gate(HEAD_4, "checks", "passed");
		expect(next(HEAD_4)).toEqual({ step: "verify", head: HEAD_4, number: 2 });
	});

	test("a failing gate on a catch-up's merge fails the task's gates, and a failing verdict carries to the merge as a passing one does", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "passed");
		judged(1, HEAD_1, "pass");
		record("task.verified", { head: HEAD_1, verification: 1 });
		synced(HEAD_2, HEAD_1);
		gate(HEAD_2, "checks", "failed");
		expect(next(HEAD_2)).toEqual({ step: "session", purpose: "rework", failure: { kind: "gates", gates: [{ gate: "checks", result: "failed", conclusion: "failure" }] } });
		// The rework's head fails its verdict; a catch-up of it doesn't earn the same work another verification.
		submitted(2, "rework", HEAD_3);
		gate(HEAD_3, "checks", "passed");
		judged(2, HEAD_3, "fail");
		synced(HEAD_4, HEAD_3);
		gate(HEAD_4, "checks", "passed");
		expect(next(HEAD_4)).toEqual({ step: "close", reason: "verdict" });
	});

	test("a conflict on the head gets a conflict session, a retry of it carries the conflict, and its resolution is gated and verified anew", () => {
		submitted(1, "work", HEAD_1);
		gate(HEAD_1, "checks", "passed");
		judged(1, HEAD_1, "pass");
		record("task.verified", { head: HEAD_1, verification: 1 });
		// A conflict on a head the branch isn't at isn't the task's.
		record("change.conflicted", { branch: `sf/${TASK}`, head: HEAD_2, main: MAIN, reason: "conflict" });
		expect(next()).toEqual({ step: "none" });
		const conflict = { head: HEAD_1, main: MAIN, reason: "conflict" };
		record("change.conflicted", { branch: `sf/${TASK}`, ...conflict });
		expect(next()).toEqual({ step: "session", purpose: "conflict", conflict });
		record("task.session_started", { role: "doer", session: 2, purpose: "conflict", minutes: 10 });
		record("task.session_ended", { role: "doer", session: 2, reason: "failed", pull_request: PR, minutes: 1, follow_ups: 0 });
		expect(next()).toEqual({ step: "session", purpose: "retry", conflict });
		submitted(3, "retry", HEAD_2);
		expect(next()).toEqual({ step: "gates", head: HEAD_2 });
		gate(HEAD_2, "checks", "passed");
		expect(next(HEAD_2)).toEqual({ step: "verify", head: HEAD_2, number: 2 });
	});
});
