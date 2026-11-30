import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scanner } from "../changes/scan";
import { EventLog } from "../event-log/event-log";
import { isRecord } from "../util/guards";
import { requestApproval, syncChannel } from "./channel";
import { ApprovalExecutor } from "./executor";
import { FakeIssues } from "./fake-issues";
import type { ApprovalRequest, ReservedAction } from "./requests";

let root: string;
let log: EventLog;
let issues: FakeIssues;
let applied: ReservedAction[];
let told: string[];
let now: Date;
let failApply: boolean;
const approvers = new Set(["@approver", "@second"]);
const task = { taskId: "t-1", laneId: "lane-0001", repo: "tsontario/straight-facts" };
const scanner: Scanner = { commits: async () => true, text: async () => true };
const widen: ApprovalRequest = {
	decision: "Let the task read registry.yarnpkg.com.",
	options: ["Allow it", "Don't"],
	recommendation: "Allow it.",
	evidence: "yarn install fails: the gateway refuses the host.",
	action: { kind: "network_widen", hosts: ["registry.yarnpkg.com"], methods: ["GET"], readOnly: [] },
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-executor-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
	issues = new FakeIssues();
	applied = [];
	told = [];
	now = new Date("2026-12-01T12:00:00Z");
	failApply = false;
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

const executor = () =>
	new ApprovalExecutor({
		log,
		approvers,
		issues,
		task,
		apply: async action => {
			if (failApply) throw new Error("the gateway did not restart");
			applied.push(action);
		},
		notify: async message => {
			told.push(message);
		},
		now: () => now,
	});
const sync = () =>
	syncChannel({
		log,
		approvers,
		issues,
		halt: { log, approvers, haltDir: join(root, "halt") },
		now: () => now,
		onError: (_, error) => {
			throw error;
		},
	});
const types = (): string[] => [...log.read()].map(event => event.type).filter(type => type.startsWith("reserved."));

/** Requests `request`, by default `widen`, and has @approver approve it on GitHub until mid-December. */
async function approved(request: ApprovalRequest = widen): Promise<{ request: string; comment: number }> {
	const outcome = await requestApproval({ log, approvers, issues, scanner, task }, request);
	if (!outcome.ok) throw new Error("not requested");
	const comment = issues.add(outcome.issue, "@approver", "/approve until 2026-12-15");
	await sync();
	return { request: outcome.request, comment: comment.id };
}

test("carries out an approved action once, and records it citing the approval", async () => {
	const { request, comment } = await approved();
	const run = executor();
	await run.poll();
	await run.poll();
	await executor().poll();
	expect(applied).toEqual([widen.action]);
	const taken = [...log.read()].filter(event => event.type === "reserved.taken");
	expect(taken.map(event => [event.actor, event.task, event.payload])).toEqual([
		["control-plane", "t-1", { request, comment, approver: "@approver", action: { kind: "network_widen", hosts: ["registry.yarnpkg.com"], methods: ["GET"], read_only: [] } }],
	]);
	expect(told).toEqual(["Approved by @approver and done: let the task reach registry.yarnpkg.com (HTTPS with any method, plain HTTP with its allowed methods), use GET over plain HTTP with every host it may reach."]);
});

test("tells the agent the npm endpoint when a widening adds it, since the sandbox's environment was set at its start", async () => {
	await approved({ ...widen, action: { kind: "network_widen", hosts: [], methods: [], readOnly: ["github.com", "registry.npmjs.org"] } });
	await approved({ ...widen, decision: "Let the task read github.com.", action: { kind: "network_widen", hosts: [], methods: [], readOnly: ["github.com"] } });
	await executor().poll();
	expect(told).toEqual([
		"Approved by @approver and done: let the task read github.com, registry.npmjs.org through the gateway's read-only endpoints (GET and HEAD only). The npm registry's read-only endpoint is http://gateway:4873/. Your sandbox's environment was set when it started, so unless your task's profile listed the registry then, bun and npm don't use the endpoint: for the rest of this session pass `--registry http://gateway:4873/` to bun install, or set BUN_CONFIG_REGISTRY=http://gateway:4873/ (npm_config_registry for npm).",
		"Approved by @approver and done: let the task read github.com through the gateway's read-only endpoints (GET and HEAD only).",
	]);
});

test("acts on nothing GitHub doesn't bear out: forged, re-attributed or retracted approvals, or a changed action", async () => {
	const outcome = await requestApproval({ log, approvers, issues, scanner, task }, widen);
	if (!outcome.ok) throw new Error("not requested");
	const grant = (comment: number, actor = "@approver") =>
		log.append({ type: "approval.granted", actor, task: "t-1", lane: "lane-0001", payload: { request: outcome.request, comment, until: "2026-12-15" } });
	// An approval the log claims, with no such comment on GitHub.
	grant(424_242);
	await executor().poll();
	// A real comment, but by someone other than the approver the log names.
	const second = issues.add(outcome.issue, "@second", "/approve until 2026-12-15");
	grant(second.id);
	await executor().poll();
	// The approver's comment, since edited to a refusal.
	const edited = issues.add(outcome.issue, "@approver", "/approve until 2026-12-15");
	issues.edit(edited.id, "/refuse");
	grant(edited.id);
	await executor().poll();
	expect([applied, types()]).toEqual([[], []]);
});

test("acts on nothing whose issue shows a different action, or wasn't opened by the factory", async () => {
	const { request } = await approved();
	const opened = issues.issues.get(1);
	if (!opened) throw new Error("no issue");
	// The log is edited to ask for more than the issue showed the approver.
	log.append({ type: "approval.requested", actor: "control-plane", task: "t-1", lane: "lane-0001", payload: { request: "forged", issue: 1, action: { kind: "network_widen", hosts: ["exfil.example"], methods: ["POST"], read_only: [] }, cites: [] } });
	const comment = [...opened.comments].find(found => found.author === "@approver")?.id ?? 0;
	log.append({ type: "approval.granted", actor: "@approver", task: "t-1", lane: "lane-0001", payload: { request: "forged", comment, until: "2026-12-15" } });
	opened.author = "@someone";
	await executor().poll();
	// An issue anyone but the factory opened shows nothing the executor can trust.
	expect(applied).toEqual([]);
	opened.author = "@straight-facts-factory[bot]";
	await executor().poll();
	expect(applied).toEqual([widen.action]);
	expect([...log.read()].filter(event => event.type === "reserved.taken").map(event => (isRecord(event.payload) ? event.payload.request : undefined))).toEqual([request]);
});

test("waits out a halt, and lets an approval lapse at its date", async () => {
	await approved();
	log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0001", reason: "test" } });
	await executor().poll();
	expect(applied).toEqual([]);
	log.append({ type: "halt.lifted", actor: "@approver", payload: { scope: "lane:lane-0001" } });
	now = new Date("2026-12-16T00:00:00Z");
	await executor().poll();
	expect([applied, types()]).toEqual([[], ["reserved.failed"]]);
	expect(told).toEqual(["The approval of your request on approvals issue #1 expired before it could be carried out."]);
});

test("carries an approval out once, even when the log is made to show it again", async () => {
	const { request, comment } = await approved();
	await executor().poll();
	// The request's record and its approval, appended again by something that can write the log.
	const requested = [...log.read()].find(event => event.type === "approval.requested");
	log.append({ type: "approval.requested", actor: "control-plane", task: "t-1", lane: "lane-0001", payload: requested?.payload ?? {} });
	log.append({ type: "approval.granted", actor: "@approver", task: "t-1", lane: "lane-0001", payload: { request, comment, until: "2026-12-15" } });
	await executor().poll();
	expect(applied).toEqual([widen.action]);
	expect(types()).toEqual(["reserved.taken"]);
});

test("waits while another refusal of the same thing stands", async () => {
	const first = await requestApproval({ log, approvers, issues, scanner, task }, widen);
	if (!first.ok) throw new Error("not requested");
	issues.add(first.issue, "@second", "/refuse");
	await sync();
	// @approver's approval of the same thing is blocked by @second's refusal...
	const { request, comment } = await approved();
	expect(types()).toEqual([]);
	// ...but the log is made to say the channel granted it.
	log.append({ type: "approval.granted", actor: "@approver", task: "t-1", lane: "lane-0001", payload: { request, comment, until: "2026-12-15" } });
	await executor().poll();
	expect(applied).toEqual([]);
});

test("looks at an approval GitHub doesn't bear out less and less often", async () => {
	const outcome = await requestApproval({ log, approvers, issues, scanner, task }, widen);
	if (!outcome.ok) throw new Error("not requested");
	log.append({ type: "approval.granted", actor: "@approver", task: "t-1", lane: "lane-0001", payload: { request: outcome.request, comment: 424_242, until: "2026-12-15" } });
	const run = executor();
	await run.poll();
	await run.poll();
	await run.poll();
	expect(issues.lookups).toBe(1);
});

test("carries out only its own task's approvals", async () => {
	const other = await requestApproval({ log, approvers, issues, scanner, task: { ...task, taskId: "t-2" } }, widen);
	if (!other.ok) throw new Error("not requested");
	issues.add(other.issue, "@approver", "/approve until 2026-12-15");
	await sync();
	await executor().poll();
	expect([applied, types(), told]).toEqual([[], [], []]);
});

test("tells the agent of a refusal once, and of an action that couldn't be carried out", async () => {
	const outcome = await requestApproval({ log, approvers, issues, scanner, task }, widen);
	if (!outcome.ok) throw new Error("not requested");
	issues.add(outcome.issue, "@approver", "/refuse");
	await sync();
	const run = executor();
	await run.poll();
	await run.poll();
	expect(told).toEqual(["Your request to let the task reach registry.yarnpkg.com (HTTPS with any method, plain HTTP with its allowed methods), use GET over plain HTTP with every host it may reach (approvals issue #1) was refused by @approver. The refusal binds: don't do it another way, and a new request for it must give a new reason."]);
	failApply = true;
	const other = await requestApproval({ log, approvers, issues, scanner, task: { ...task, taskId: "t-1" } }, { ...widen, action: { kind: "budget_raise", moneyUsd: 1, tokens: 0 } });
	if (!other.ok) throw new Error("not requested");
	issues.add(other.issue, "@approver", "/approve until 2026-12-15");
	await sync();
	await run.poll();
	expect(types()).toEqual(["reserved.failed"]);
	expect(told.at(-1)).toBe("Your approved request on approvals issue #2 could not be carried out.");
});
