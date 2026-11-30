import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import { HostToolError } from "../launcher/host-tool";
import { FakeIssues } from "./fake-issues";
import { requestApprovalTool } from "./tool";

let root: string;
let log: EventLog;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-approval-tool-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

test("tells the agent why a request wasn't made, and opens nothing for a malformed one", async () => {
	const issues = new FakeIssues();
	const tool = requestApprovalTool({
		log,
		approvers: new Set(["@approver"]),
		issues,
		scanner: { commits: async () => true, text: async () => true },
		task: { taskId: "t-1", laneId: "lane-0001", repo: "tsontario/straight-facts" },
	});
	const signal = new AbortController().signal;
	const malformed = await tool.run({ decision: "d", options: ["only one"], recommendation: "r", evidence: "e", action: { kind: "budget_raise", money_usd: 1, tokens: 0 } }, signal).catch((error: unknown) => error);
	expect(malformed).toBeInstanceOf(HostToolError);
	expect((malformed as Error).message).toBe("Not requested: options must list 2 to 6 choices");
	log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "factory", reason: "test" } });
	const halted = await tool.run({ decision: "d", options: ["a", "b"], recommendation: "r", evidence: "e", action: { kind: "budget_raise", money_usd: 1, tokens: 0 } }, signal).catch((error: unknown) => error);
	expect((halted as Error).message).toBe("Not requested (halted): a halt covers this task");
	expect(issues.issues.size).toBe(0);
});

test("makes no request whose caller went before its turn came", async () => {
	const issues = new FakeIssues();
	const tool = requestApprovalTool({
		log,
		approvers: new Set(["@approver"]),
		issues,
		scanner: { commits: async () => true, text: async () => true },
		task: { taskId: "t-1", laneId: "lane-0001", repo: "tsontario/straight-facts" },
	});
	const request = { decision: "d", options: ["a", "b"], recommendation: "r", evidence: "e", action: { kind: "budget_raise", money_usd: 1, tokens: 0 } };
	const cancelled = await tool.run(request, AbortSignal.abort()).catch((error: unknown) => error);
	expect(cancelled).toBeInstanceOf(HostToolError);
	expect((cancelled as Error).message).toBe("Not requested: the call was cancelled before it started.");
	expect([issues.issues.size, [...log.read()]]).toEqual([0, []]);
	// A caller still waiting has its request made.
	expect(await tool.run(request, new AbortController().signal)).toStartWith("Requested on approvals issue #");
	expect(issues.issues.size).toBe(1);
});
