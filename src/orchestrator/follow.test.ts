import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog } from "../event-log/event-log";
import { keyCheckFailure } from "./cli";
import { followTask, summary } from "./follow";

const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);
const TASK = "t-docs-0001";

describe("following a recorded task", () => {
	let dir: string;
	let log: EventLog;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-follow-"));
		log = EventLog.open(join(dir, "events.sqlite"));
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const record = (type: string, payload: JsonValue, actor = "control-plane", task = TASK): void => {
		log.append({ type, actor, task, lane: "lane-0002", payload });
	};

	test("says what happens to the task as the orchestrator runs it, then prints the summary once it has submitted", async () => {
		record("task.recorded", { kind: "docs" }, "@approver");
		const said: string[] = [];
		// The orchestrator's records arrive while the command follows: some at each look.
		const script: (() => void)[] = [
			() => record("task.held", { code: "lane_budget" }),
			() => record("task.session_started", { role: "doer", session: 1, purpose: "work", minutes: 10 }),
			() => {
				record("model.refused", { code: "count_failed", count: 1 });
				record("approval.requested", { request: "r", issue: 7, action: {}, cites: [] });
				// Someone other than the control plane can't make the task look submitted.
				record("change.submitted", { pull_request: "https://example.invalid/forged" }, "@someone");
				record("task.session_ended", { role: "doer", session: 1, reason: "failed", pull_request: null, minutes: 2.5, follow_ups: 0 });
			},
			() => record("task.session_started", { role: "doer", session: 2, purpose: "retry", minutes: 7.5 }),
			() => {
				record("model.reserved", { reservation: "x", reserved_nano_usd: 5_000_000, reserved_tokens: 100 });
				record("model.call", { reservation: "x", cost_nano_usd: 1_234_500, tokens: 42 });
				record("change.submitted", { commit: "c".repeat(40), pull_request: "https://example.invalid/pull/1" });
				record("task.session_ended", { role: "doer", session: 2, reason: "submitted", pull_request: "https://example.invalid/pull/1", minutes: 3, follow_ups: 1 });
			},
		];
		const result = await followTask(log, APPROVERS, TASK, { pollMs: 0, running: () => (script.shift()?.(), true), say: line => said.push(line) });
		expect(said).toEqual([
			`task ${TASK}: held (lane_budget)`,
			`task ${TASK}: session 1 (work) started, with 10.00 minutes`,
			`task ${TASK}: waiting on approvals issue #7`,
			`task ${TASK}: session 1 ended (failed), having used 2.50 minutes`,
			`task ${TASK}: session 2 (retry) started, with 7.50 minutes`,
			`task ${TASK}: session 2 ended (submitted), having used 3.00 minutes`,
		]);
		expect(result && summary(result)).toBe(
			[
				`task ${TASK}: submitted`,
				"pull request: https://example.invalid/pull/1",
				"spend: $0.0012, 42 tokens",
				"follow-ups: 1",
				"refusals: model.refused count_failed",
			].join("\n"),
		);
	});

	test("prints the closing reason, and says plainly when the task's last call was refused over budget", async () => {
		record("task.recorded", { kind: "docs" }, "@approver");
		record("task.session_started", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("model.refused", { code: "over_budget", count: 1 });
		record("task.session_ended", { role: "doer", session: 1, reason: "budget", pull_request: null, minutes: 1, follow_ups: 1 });
		record("task.closed", { outcome: "not_done", reason: "budget" });
		const result = await followTask(log, APPROVERS, TASK, { pollMs: 0, running: () => true, say: () => {} });
		const text = result ? summary(result) : "";
		expect(text).toStartWith(`task ${TASK}: budget\npull request: none\nspend: $0.0000, 0 tokens\nfollow-ups: 1\nrefusals: model.refused over_budget\nover budget: the model proxy refused the agent's last call`);
	});

	test("stops following, with no summary, once the orchestrator stops", async () => {
		record("task.recorded", { kind: "docs" }, "@approver");
		let looks = 0;
		const result = await followTask(log, APPROVERS, TASK, { pollMs: 0, running: () => (looks += 1) < 3, say: () => {} });
		expect([result, looks]).toEqual([undefined, 3]);
	});
});

test("a failed key check at start sends the operator to the keychain only when Anthropic refuses the key", () => {
	for (const status of [401, 403] as const) expect(keyCheckFailure(status, "m")).toContain("keychain item straight-facts/anthropic");
	// Anthropic overloaded, rate-limiting or failing says nothing about the key.
	for (const status of [404, 429, 500, 529, "unreachable"] as const) expect(keyCheckFailure(status, "m")).not.toContain("keychain");
	expect(keyCheckFailure(404, "claude-x")).toContain("model claude-x");
});
