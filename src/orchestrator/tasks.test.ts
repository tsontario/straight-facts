import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog } from "../event-log/event-log";
import { recordedTasks, sessionMinutes } from "./tasks";

const START = new Date("2026-12-01T00:00:00Z");
let dir: string;
let log: EventLog;
let clock: Date;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sf-tasks-"));
	clock = START;
	log = EventLog.open(join(dir, "events.sqlite"), { now: () => clock });
});

afterEach(() => {
	log.close();
	rmSync(dir, { recursive: true, force: true });
});

const at = (minutes: number): Date => new Date(START.getTime() + minutes * 60_000);
const record = (type: string, task: string, payload: JsonValue, actor = "control-plane"): number => log.append({ type, actor, task, lane: "lane-0002", payload }).seq;

test("a session's minutes run from its sandbox's start to its stop, not to when its end is recorded", () => {
	const since = record("task.session_started", "t-a", { role: "doer", session: 1, purpose: "work", minutes: 10 });
	// Nothing started: no minutes.
	expect(sessionMinutes(log, "t-a", since, at(30))).toBe(0);
	clock = at(1);
	record("sandbox.started", "t-a", {});
	// Still running: up to the time given.
	expect(sessionMinutes(log, "t-a", since, at(4))).toBe(3);
	clock = at(3.5);
	record("sandbox.stopped", "t-a", { reason: "exited", exit_code: 0, wall_ms: 0 });
	expect(sessionMinutes(log, "t-a", since, at(30))).toBe(2.5);
	// Only the session's own sandbox counts: one of an earlier session, or anyone else's record, doesn't.
	clock = at(40);
	const next = record("task.session_started", "t-a", { role: "doer", session: 2, purpose: "retry", minutes: 7.5 });
	record("sandbox.started", "t-a", {}, "@someone");
	expect(sessionMinutes(log, "t-a", next, at(50))).toBe(0);
});

test("the recorded tasks are those an approver recorded first, in order, with what their sessions need", () => {
	const payload = { repo: "o/r", kind: "docs", base: "a".repeat(40), model: "m", budget: { money_usd: 1.5, tokens: 10 }, deadline_minutes: 5, acceptance: ["x"], instructions: "y" };
	record("task.recorded", "t-other", payload, "@someone");
	record("task.recorded", "t-b", payload, "@approver");
	record("task.recorded", "t-a", { ...payload, serves: [2, 4] }, "@approver");
	record("task.recorded", "t-b", { ...payload, kind: "bugfix" }, "@approver");
	const { deadline_minutes: _, ...older } = payload;
	record("task.recorded", "t-old", { ...older, deadline: "2026-11-30T12:00:00.000Z" }, "@approver");
	const tasks = recordedTasks(log, new Set(["@approver"]));
	expect(tasks.map(task => [task.id, task.kind, task.seq])).toEqual([
		["t-b", "docs", 2],
		["t-a", "docs", 3],
	]);
	// A record from before `serves` names no criterion.
	expect(tasks[0]).toEqual({ id: "t-b", lane: "lane-0002", seq: 2, repo: "o/r", kind: "docs", base: "a".repeat(40), model: "m", budget: { nanoUsd: 1_500_000_000, tokens: 10 }, deadlineMinutes: 5, acceptance: ["x"], serves: [], instructions: "y" });
	expect(tasks[1]?.serves).toEqual([2, 4]);
});
