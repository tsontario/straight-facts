import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelState, syncChannel } from "../approvals/channel";
import { FakeIssues } from "../approvals/fake-issues";
import { ControlClone } from "../changes/clone";
import type { Publisher } from "../changes/publish";
import { betterleaks } from "../changes/scan";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog, type LoggedEvent } from "../event-log/event-log";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import type { ControlPlane } from "../launcher/launcher";
import type { ScanSummary } from "../launcher/rescan";
import type { LaneCharter } from "../model-proxy/budgets";
import { loadPricePolicy, type Amount } from "../model-proxy/policy";
import { ModelProxy } from "../model-proxy/proxy";
import { loadTaxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import { followTask, summary, type FollowResult } from "./follow";
import { Orchestrator } from "./orchestrator";
import { record, type CheckOptions } from "./record";
import { FOLLOW_UP } from "./session";
import { taskState } from "./state";
import { parseTaskFile } from "./task-file";
import { seedRemote, sh, taskToml } from "./test-support";

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the orchestrator's end-to-end tests in CI");

const LARGE = { nanoUsd: 1_000_000_000_000, tokens: 1_000_000_000 };
const REPO = "tsontario/straight-facts";
/** A window opened yesterday, for a week: open whenever the tests run. */
const OPEN_WINDOW = { start: new Date(Date.now() - 86_400_000), weeks: 1 };
/** More than any test's tasks together reserve: what limits spend here is the model proxy's LARGE budgets. */
const UNREACHED = { nanoUsd: Number.MAX_SAFE_INTEGER, tokens: Number.MAX_SAFE_INTEGER };
const LANES: ReadonlyMap<string, LaneCharter> = new Map([["lane-0002", { open: true, priority: 2, budget: UNREACHED, window: OPEN_WINDOW }]]);

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

type Block = { readonly type: "text"; readonly text: string } | { readonly type: "tool_use"; readonly name: string; readonly input: unknown };

/** An Anthropic Messages stream with one content block. */
function messageStream(model: string, id: number, block: Block): Response {
	const usage = { input_tokens: 1800, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const start = block.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${id}`, name: block.name, input: {} };
	const delta = block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
	return new Response(
		sse("message_start", { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], usage } }) +
			sse("content_block_start", { type: "content_block_start", index: 0, content_block: start }) +
			sse("content_block_delta", { type: "content_block_delta", index: 0, delta }) +
			sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
			sse("message_delta", { type: "message_delta", delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use" }, usage: { output_tokens: 3 } }) +
			sse("message_stop", { type: "message_stop" }),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/** A block's text: a string, or text blocks. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(block => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("") : "";
}

/** What the scripted model is answering: the newest message's text, or the result of the tool it called last. */
type Turn = { readonly text: string; readonly result?: undefined } | { readonly text?: undefined; readonly result: { readonly tool: string; readonly text: string; readonly isError: boolean } };

const COMMIT_DOCS = "cd /workspace && mkdir -p docs && printf 'Run a task with bun src/orchestrator/cli.ts record --follow.\\n' > docs/hand-run.md && git add -A && git commit -qm 'Add docs/hand-run.md'";
const SUBMISSION = { title: "Add docs/hand-run.md", body: "Says how to run a task." };

/** An agent that commits the docs and submits them once `start` matches what it is told; it says it has nothing to do otherwise. */
function committer(start: (text: string) => boolean): (turn: Turn) => Block {
	return turn => {
		if (turn.result?.tool === "bash") return { type: "tool_use", name: "submit_work", input: SUBMISSION };
		if (turn.result?.tool === "submit_work") return { type: "text", text: turn.result.isError ? "Refused." : "Submitted." };
		if (turn.text !== undefined && start(turn.text)) return { type: "tool_use", name: "bash", input: { command: COMMIT_DOCS } };
		return { type: "text", text: "Nothing to do." };
	};
}

describe.skipIf(!dockerAvailable)("tasks run by the orchestrator through the containment", () => {
	let dir: string | undefined;
	let log: EventLog | undefined;
	let upstream: ReturnType<typeof Bun.serve> | undefined;
	let proxy: ModelProxy | undefined;
	let plane: ControlPlane;
	let checks: CheckOptions;
	let orchestrator: Orchestrator | undefined;
	let running: Promise<void> | undefined;
	let remote: string;
	let main: string;
	let model: string;
	let sandboxImage: string;
	/** What the scripted model does next; each test sets it. */
	let script: (turn: Turn) => Block | Promise<Block> = () => ({ type: "text", text: "Nothing to do." });
	/** Every text the scripted model was given as the newest message, in order. */
	const told: string[] = [];
	const issues = new FakeIssues();
	const raises: { task: string; add: Amount }[] = [];
	let pullRequests = 0;

	beforeAll(async () => {
		/** The tool each of the model's tool calls named, by its id, so a result can be matched to its tool. */
		const called = new Map<string, string>();
		let calls = 0;
		upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				if (new URL(request.url).pathname === "/v1/messages/count_tokens") return Response.json({ input_tokens: 2000 });
				const parsed: unknown = await request.json();
				const requested = isRecord(parsed) && typeof parsed.model === "string" ? parsed.model : "";
				const last: unknown = isRecord(parsed) && Array.isArray(parsed.messages) ? parsed.messages.at(-1) : undefined;
				const content = isRecord(last) ? last.content : undefined;
				const blocks = (Array.isArray(content) ? content : [{ type: "text", text: content }]).filter(isRecord);
				const id = (calls += 1);
				const result = blocks.find(block => block.type === "tool_result");
				let turn: Turn;
				if (result) {
					turn = { result: { tool: called.get(String(result.tool_use_id)) ?? "", text: contentText(result.content), isError: result.is_error === true } };
				} else {
					turn = { text: blocks.map(block => (typeof block.text === "string" ? block.text : "")).join("\n") };
					told.push(turn.text);
				}
				const block = await script(turn);
				if (block.type === "tool_use") called.set(`toolu_${id}`, block.name);
				return messageStream(requested, id, block);
			},
		});
		const policy = await loadPricePolicy();
		// The first model in the real price policy, so no model id is written into source (L-0018).
		model = [...policy.models.keys()][0] ?? "";
		dir = mkdtempSync(join(tmpdir(), "sf-orchestrator-docker-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		const approvers = new Set(["@approver"]);
		const haltDir = join(dir, "halt");
		await writeHaltFile({ log, approvers, haltDir });
		({ remote, main } = seedRemote(dir));
		const started = ModelProxy.start({
			policy: { ...policy, upstream: `http://127.0.0.1:${upstream.port}` },
			log,
			approvers,
			key: ["sk", "the-real-key-only-the-control-plane-holds"].join("-"),
			factoryBudget: LARGE,
			laneBudgets: new Map([["lane-0002", LARGE]]),
			// Docker Desktop reaches the host's loopback; on Linux the gateway reaches the host's bridge address.
			hostname: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0",
			port: 0,
		});
		proxy = started;
		const images = { sandbox: await testImage("sandbox"), gateway: await testImage("gateway") };
		sandboxImage = images.sandbox;
		const report: ScanSummary = { scannedAt: new Date().toISOString(), images: (["sandbox", "gateway"] as const).map(image => ({ image, reference: images[image], pinnedAt: new Date().toISOString(), critical: [] })) };
		const publisher: Publisher = {
			async push(target, commit, branch) {
				await target.run(["push", "--quiet", target.remote, `${commit}:refs/heads/${branch}`]);
			},
			pullRequest: async () => `https://example.invalid/pull/${(pullRequests += 1)}`,
		};
		const scanner = await betterleaks();
		const taxonomy = await loadTaxonomy();
		plane = {
			log,
			approvers,
			haltDir,
			proxy: {
				registerTask: task => started.registerTask(task),
				unregisterTask: token => started.unregisterTask(token),
				raiseTaskBudget: (task, add) => {
					raises.push({ task, add });
					return started.raiseTaskBudget(task, add);
				},
			},
			proxyUrl: `http://host.docker.internal:${started.port}`,
			images,
			rescanReport: async () => report,
			// One clone for every task, as the orchestrator keeps under its state directory.
			clone: repo => ControlClone.open(join(dir ?? tmpdir(), "clones", `${repo}.git`), remote),
			publisher,
			scanner,
			approvals: issues,
		};
		checks = { by: "@approver", repo: REPO, taxonomy, lanes: LANES, factory: { budget: UNREACHED, window: OPEN_WINDOW }, models: new Set(policy.models.keys()) };
		const channelLog = log;
		const pass = (): Promise<void> =>
			syncChannel({
				log: channelLog,
				approvers,
				issues,
				halt: { log: channelLog, approvers, haltDir },
				onError: (_, error) => {
					throw error;
				},
			});
		orchestrator = new Orchestrator({
			plane,
			lanes: LANES,
			factory: { budget: UNREACHED, window: OPEN_WINDOW },
			limits: { sessions: 3, sessionsPerLane: 2 },
			taxonomy,
			workspaces: join(dir, "workspaces"),
			approvals: pass,
			approvalsMs: 200,
			pollMs: 200,
			sessionPollMs: 200,
		});
		running = orchestrator.run();
	}, 600_000);

	afterAll(async () => {
		orchestrator?.interrupt();
		orchestrator?.interrupt();
		await running;
		proxy?.stop();
		upstream?.stop(true);
		log?.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const events = (taskId: string): LoggedEvent[] => (log ? [...log.readTask(taskId)] : []);
	const recorded = (type: string, taskId: string): unknown[] => events(taskId).filter(event => event.type === type && event.actor === "control-plane").map(event => event.payload);
	const containers = (taskId: string): string => Bun.spawnSync(["docker", "ps", "-aq", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim();
	/**
	 * Records a docs task as `record --follow` does, by default with a budget that covers the
	 * most a call could cost, which the model proxy reserves before each call, and follows it
	 * until it has submitted or closed.
	 */
	const run = async (taskId: string, budget = { money_usd: 1000, tokens: 1_000_000_000 }, say: (line: string) => void = () => {}): Promise<FollowResult> => {
		await record(plane, parseTaskFile(taskToml(model, { id: taskId }, budget)), checks);
		return follow(taskId, say);
	};
	const follow = async (taskId: string, say: (line: string) => void = () => {}): Promise<FollowResult> => {
		const result = await followTask(plane.log, plane.approvers, taskId, { pollMs: 100, running: () => true, say });
		if (result === undefined) throw new Error("the orchestrator stopped");
		return result;
	};

	test("runs two recorded tasks at once, end to end: recorded, started, submitted through the shared clone, each step an event", async () => {
		const ids = [`e2e-a-${process.pid}`, `e2e-b-${process.pid}`];
		script = committer(text => text.includes("## Acceptance criteria"));
		// Recorded one after the other, as two `record` commands would be; their sessions run at once.
		for (const id of ids) await record(plane, parseTaskFile(taskToml(model, { id }, { money_usd: 1000, tokens: 1_000_000_000 })), checks);
		const results = await Promise.all(ids.map(id => follow(id)));
		for (const [index, taskId] of ids.entries()) {
			const result = results[index];
			expect(result?.outcome).toBe("submitted");
			expect(result?.pullRequest).toMatch(/^https:\/\/example\.invalid\/pull\/\d+$/);
			expect(result && summary(result)).toStartWith(`task ${taskId}: submitted\npull request: ${result?.pullRequest}\nspend: $`);
			// Each step is an event, in order: recorded by the approver, the session, its sandbox, the submission.
			const steps = events(taskId)
				.filter(event => ["task.recorded", "task.session_started", "sandbox.started", "change.submitted", "sandbox.stopped", "task.session_ended"].includes(event.type))
				.map(event => [event.type, event.actor]);
			expect(steps).toEqual([
				["task.recorded", "@approver"],
				["task.session_started", "control-plane"],
				["sandbox.started", "control-plane"],
				["change.submitted", "control-plane"],
				["sandbox.stopped", "control-plane"],
				["task.session_ended", "control-plane"],
			]);
			expect(recorded("task.session_started", taskId)).toEqual([{ role: "doer", session: 1, purpose: "work", minutes: 10 }]);
			expect(recorded("task.session_ended", taskId)).toEqual([{ role: "doer", session: 1, reason: "submitted", pull_request: result?.pullRequest ?? "", minutes: expect.any(Number), follow_ups: 0 }]);
			const [sandboxStarted] = recorded("sandbox.started", taskId);
			expect(isRecord(sandboxStarted) ? sandboxStarted.purpose : undefined).toBe("work");
			expect(told.some(text => text.includes(`/workspace is the repository ${REPO}, on the branch sf/${taskId}, at commit ${main}`))).toBe(true);
			expect(sh(remote, ["show", `refs/heads/sf/${taskId}:docs/hand-run.md`])).toBe("Run a task with bun src/orchestrator/cli.ts record --follow.");
			expect(containers(taskId)).toBe("");
			// Submitted, awaiting its gates and verification, which a later step adds.
			expect(taskState(plane.log, plane.approvers, taskId)).toEqual({ state: "submitted" });
		}
		// The two sessions ran at once: each started before the other ended.
		const [a, b] = ids.map(id => events(id));
		const seq = (list: LoggedEvent[] | undefined, type: string): number => list?.find(event => event.type === type)?.seq ?? 0;
		expect(seq(a, "task.session_started")).toBeLessThan(seq(b, "task.session_ended"));
		expect(seq(b, "task.session_started")).toBeLessThan(seq(a, "task.session_ended"));
	}, 600_000);

	test("sends one follow-up when the agent's turn ends without a submission, then closes the task as not submitted", async () => {
		const taskId = `silent-${process.pid}`;
		script = turn => {
			// A submission someone other than the control plane claims for the task counts for nothing.
			if (turn.text?.includes("## Acceptance criteria")) {
				plane.log.append({ type: "change.submitted", actor: "@someone", task: taskId, lane: "lane-0002", payload: { pull_request: "https://example.invalid/forged" } });
			}
			return { type: "text", text: "I would rather not." };
		};
		const before = told.length;
		const result = await run(taskId);
		expect([result.outcome, result.followUps, result.pullRequest, result.endedOverBudget]).toEqual(["no_submission", 1, undefined, false]);
		expect(told.slice(before).filter(text => text.includes(FOLLOW_UP))).toHaveLength(1);
		expect(recorded("task.session_ended", taskId)).toEqual([{ role: "doer", session: 1, reason: "no_submission", pull_request: null, minutes: expect.any(Number), follow_ups: 1 }]);
		expect(recorded("task.closed", taskId)).toEqual([{ outcome: "not_done", reason: "no_submission" }]);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("waits while the agent's approval request is open, and goes on once its own approvals pass brings the approval", async () => {
		const taskId = `approval-${process.pid}`;
		const request = { decision: "Raise the budget?", options: ["Raise it", "Leave it"], recommendation: "Raise it.", evidence: "The task needs it.", action: { kind: "budget_raise", money_usd: 1, tokens: 1000 } };
		const commit = committer(text => text.includes("Approved by @approver"));
		script = turn => {
			if (turn.text?.includes("## Acceptance criteria")) return { type: "tool_use", name: "request_approval", input: request };
			if (turn.result?.tool === "request_approval") return { type: "text", text: "Waiting for the approvers." };
			return commit(turn);
		};
		const before = told.length;
		const said: string[] = [];
		let settled = false;
		const following = run(taskId, undefined, line => said.push(line)).finally(() => (settled = true));
		for (let waited = 0; recorded("approval.requested", taskId).length === 0; waited += 100) {
			if (waited > 120_000) throw new Error("the agent never asked");
			await Bun.sleep(100);
		}
		// Many of the driver's looks go by: the request is open, so the session neither ends nor
		// follows up. The driver looks on the clock, so this waits on the clock.
		await Bun.sleep(3_000);
		expect(settled).toBe(false);
		expect(told.slice(before).some(text => text.includes(FOLLOW_UP))).toBe(false);
		const [asked] = recorded("approval.requested", taskId);
		const issue = isRecord(asked) ? Number(asked.issue) : 0;
		expect(said).toContain(`task ${taskId}: waiting on approvals issue #${issue}`);
		const until = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
		// The orchestrator's own approvals pass reads the reply: nothing else runs one.
		issues.add(issue, "@approver", `/approve until ${until}`);
		const result = await following;
		expect([result.outcome, result.followUps]).toEqual(["submitted", 0]);
		expect(raises).toEqual([{ task: taskId, add: { nanoUsd: 1_000_000_000, tokens: 1000 } }]);
		expect(recorded("reserved.taken", taskId)).toHaveLength(1);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("doesn't end the session while the agent is being told of a decision, after its follow-up is spent", async () => {
		const taskId = `refused-${process.pid}`;
		const request = { decision: "Raise the budget?", options: ["Raise it", "Leave it"], recommendation: "Raise it.", evidence: "The task needs it.", action: { kind: "budget_raise", money_usd: 1, tokens: 1000 } };
		const commit = committer(text => text.includes("was refused by @approver"));
		script = async turn => {
			if (turn.text?.includes("## Acceptance criteria")) return { type: "text", text: "Thinking it over." };
			if (turn.text?.includes(FOLLOW_UP)) return { type: "tool_use", name: "request_approval", input: request };
			if (turn.result?.tool === "request_approval") {
				// The approver refuses while the agent's turn is ending: the request is decided, so
				// nothing is open, and the follow-up is spent. The agent must still hear of it.
				const issue = Number(/#(\d+)/.exec(turn.result.text)?.[1]);
				issues.add(issue, "@approver", "/refuse");
				for (let waited = 0; channelState(plane.log, plane.approvers).byIssue.get(issue)?.decision === undefined; waited += 50) {
					if (waited > 60_000) throw new Error("the refusal was never read");
					await Bun.sleep(50);
				}
				return { type: "text", text: "Asked." };
			}
			return commit(turn);
		};
		const before = told.length;
		const result = await run(taskId);
		expect([result.outcome, result.followUps]).toEqual(["submitted", 1]);
		expect(told.slice(before).filter(text => text.includes("was refused by @approver"))).toHaveLength(1);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("closes a task as budget when the model proxy refused the agent's calls over budget, and says so plainly", async () => {
		const taskId = `broke-${process.pid}`;
		script = committer(text => text.includes("## Acceptance criteria"));
		// Less than one call reserves: omp asks for 128,000 output tokens a call.
		const result = await run(taskId, { money_usd: 2, tokens: 2_000_000 });
		expect([result.outcome, result.endedOverBudget]).toEqual(["budget", true]);
		expect(result.refusals).toContainEqual({ type: "model.refused", code: "over_budget" });
		expect(result.spend).toEqual({ nanoUsd: 0, tokens: 0 });
		expect(summary(result)).toContain("\nover budget: the model proxy refused the agent's last call, because a budget");
		expect(recorded("task.closed", taskId)).toEqual([{ outcome: "not_done", reason: "budget" }]);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("an orchestrator restarted after a crash kills the lost session's sandbox and removes its network, charging minutes only to its last call", async () => {
		// The crashed orchestrator's log, of its own, so the running orchestrator doesn't retry the task.
		const crashed = mkdtempSync(join(dir ?? tmpdir(), "crashed-"));
		let clock = new Date(Date.now() - 30 * 60_000);
		const own = EventLog.open(join(crashed, "events.sqlite"), { now: () => clock });
		const taskId = `lost-${process.pid}`;
		const labels = ["--label", `straight-facts.task=${taskId}`, "--label", "straight-facts.lane=lane-0002", "--label", `straight-facts.repo=${REPO}`];
		try {
			const append = (type: string, payload: JsonValue, actor = "control-plane"): void => {
				own.append({ type, actor, task: taskId, lane: "lane-0002", payload });
			};
			append("task.recorded", { repo: REPO, kind: "docs", base: main, model, budget: { money_usd: 1, tokens: 1 }, deadline_minutes: 10, acceptance: ["x"], instructions: "x" }, "@approver");
			append("task.session_started", { role: "doer", session: 1, purpose: "work", minutes: 10 });
			// What the session left running when its orchestrator was killed: its sandbox and its network.
			expect(Bun.spawnSync(["docker", "network", "create", ...labels, `sf-task-${taskId}`]).exitCode).toBe(0);
			expect(Bun.spawnSync(["docker", "run", "--detach", "--rm", "--name", `sf-sandbox-${taskId}`, ...labels, sandboxImage, "sleep", "600"]).exitCode).toBe(0);
			append("sandbox.started", {});
			const sandboxStarted = clock.getTime();
			clock = new Date(sandboxStarted + 90_000);
			append("model.call", { reservation: "r", cost_nano_usd: 1, tokens: 1 });
			// The pause: the approver tries the id again; the restart comes 30 minutes after the sandbox started.
			clock = new Date(sandboxStarted + 10 * 60_000);
			append("task.refused", { code: "reused_id" });
			clock = new Date(sandboxStarted + 30 * 60_000);
			const restarted = new Orchestrator({
				plane: { ...plane, log: own },
				lanes: LANES,
				factory: { budget: UNREACHED, window: OPEN_WINDOW },
				limits: { sessions: 3, sessionsPerLane: 2 },
				taxonomy: checks.taxonomy,
				workspaces: join(crashed, "workspaces"),
				now: () => clock,
			});
			await restarted.recover();
			expect(containers(taskId)).toBe("");
			expect(Bun.spawnSync(["docker", "network", "ls", "-q", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim()).toBe("");
			const after = [...own.readTask(taskId)].filter(event => event.type === "sandbox.stopped" || event.type === "task.session_ended").map(event => event.payload);
			expect(after).toEqual([
				{ reason: "lost", exit_code: null, wall_ms: 30 * 60_000 },
				{ role: "doer", session: 1, reason: "lost", pull_request: null, minutes: 1.5, follow_ups: 0 },
			]);
			// The task is queued again, for a retry.
			expect(taskState(own, plane.approvers, taskId)).toEqual({ state: "queued" });
		} finally {
			Bun.spawnSync(["docker", "rm", "--force", `sf-sandbox-${taskId}`]);
			Bun.spawnSync(["docker", "network", "rm", `sf-task-${taskId}`]);
			own.close();
		}
	}, 120_000);
});
