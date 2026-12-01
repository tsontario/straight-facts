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
});
