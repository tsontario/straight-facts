import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { loadCheckout } from "../read-model/checkout";
import { stationsInTurn, taskAtEachEvent, writeCheckout, type TaskAtEvent } from "../read-model/test-support";
import { OFF_THE_LINE } from "../read-model/types";
import { loadTaxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import { followTask, summary, type FollowResult } from "./follow";
import type { PullRequests } from "./github";
import { Orchestrator } from "./orchestrator";
import { record, type CheckOptions } from "./record";
import { FOLLOW_UP } from "./session";
import { taskState } from "./state";
import { parseTaskFile } from "./task-file";
import { verbatimBlocks } from "./verdict";
import { loadVerifierPolicy, verifierModel, type VerifierPolicy } from "./verifier-policy";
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
/** What the scripted model sees of a request besides its newest message: the model asked for, and the tools offered. */
interface ScriptedRequest {
	readonly model: string;
	readonly tools: readonly string[];
}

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
	/** What the scripted model does next, given the newest message and the request's model and tools; each test sets it. */
	let script: (turn: Turn, request: ScriptedRequest) => Block | Promise<Block> = () => ({ type: "text", text: "Nothing to do." });
	/** Every text the scripted model was given as the newest message, in order. */
	const told: string[] = [];
	/** Every request's model and tools, in order. */
	const requests: ScriptedRequest[] = [];
	const issues = new FakeIssues();
	const raises: { task: string; add: Amount }[] = [];
	/** Each task branch's pull request, opened at its first submission and updated at the next. */
	const pullRequests = new Map<string, string>();
	let verifier: VerifierPolicy;
	/** The tasks whose heads GitHub Actions' secret-scan passes, or fails; every other head's check runs are still to come. */
	const passing = new Set<string>();
	const failing = new Set<string>();
	/** The comments the factory's App posted on pull requests. */
	const comments: { readonly pullRequest: string; readonly body: string }[] = [];
	/** GitHub, as the orchestrator reads it: check runs of the heads of `passing` and `failing` tasks, the pull request's text as the doer wrote it, every pull request open, and comments. */
	const fakeGitHub: PullRequests = {
		checkRuns: async head => {
			const submitted = (id: string): boolean => (log ? [...log.readTask(id)] : []).some(event => event.type === "change.submitted" && isRecord(event.payload) && event.payload.commit === head);
			if ([...failing].some(submitted)) return [{ id: 1, name: "secret-scan", status: "completed", conclusion: "failure" }];
			return [...passing].some(submitted) ? [{ id: 1, name: "secret-scan", status: "completed", conclusion: "success" }] : [];
		},
		text: async () => SUBMISSION,
		state: async () => ({ state: "open" }),
		comment: async (pullRequest, body) => {
			comments.push({ pullRequest, body });
			return { id: comments.length, url: `https://example.invalid/comment/${comments.length}` };
		},
		commentBody: async id => comments[id - 1]?.body,
	};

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
				const tools = isRecord(parsed) && Array.isArray(parsed.tools) ? parsed.tools.map(tool => (isRecord(tool) ? String(tool.name) : "")) : [];
				requests.push({ model: requested, tools });
				const block = await script(turn, { model: requested, tools });
				if (block.type === "tool_use") called.set(`toolu_${id}`, block.name);
				return messageStream(requested, id, block);
			},
		});
		const policy = await loadPricePolicy();
		// The first model in the real price policy, so no model id is written into source (L-0018).
		model = [...policy.models.keys()][0] ?? "";
		verifier = await loadVerifierPolicy(new Set(policy.models.keys()));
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
			pullRequest: async branch => {
				if (!pullRequests.has(branch)) pullRequests.set(branch, `https://example.invalid/pull/${pullRequests.size + 1}`);
				return pullRequests.get(branch) ?? "";
			},
			endedPullRequest: async () => undefined,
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
		checks = { by: "@approver", repo: REPO, taxonomy, lanes: LANES, criteria: new Map([["lane-0002", [1, 2, 3]]]), factory: { budget: UNREACHED, window: OPEN_WINDOW }, models: new Set(policy.models.keys()) };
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
			verifier,
			pullRequests: () => fakeGitHub,
			gatePollMs: 200,
			workspaces: join(dir, "workspaces"),
			approvals: pass,
			approvalsMs: 200,
			pollMs: 200,
			sessionPollMs: 200,
			mainPollMs: 200,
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
	/** Waits until the task's state is `state`, as the orchestrator moves it: a real orchestrator, driving containers, so it is polled, not timed. */
	const until = async (taskId: string, state: string): Promise<void> => {
		for (let waited = 0; taskState(plane.log, plane.approvers, taskId)?.state !== state; waited += 200) {
			if (waited > 300_000) throw new Error(`the task never reached ${state}: ${JSON.stringify(taskState(plane.log, plane.approvers, taskId))}`);
			await Bun.sleep(200);
		}
	};
	/**
	 * The task as the console's read model shows it after each event the run recorded of it:
	 * the log the orchestrator wrote, replayed to each of those events (decision 0005 step 3).
	 */
	const shown = async (taskId: string): Promise<TaskAtEvent[]> => {
		const root = join(dir ?? tmpdir(), "checkout");
		if (!existsSync(root)) writeCheckout(root);
		// The roster the run's tasks were recorded under.
		const checkout = { ...(await loadCheckout(root)), approvers: plane.approvers };
		return taskAtEachEvent(join(dir ?? tmpdir(), "events.sqlite"), checkout, taskId);
	};
	/** A doer that commits the docs and submits them for its first session, and does nothing in its rework. */
	const firstSessionOnly = committer(text => text.includes("## Acceptance criteria") && !text.includes("rework session"));

	test("runs two recorded tasks at once, end to end: recorded, started, submitted through the shared clone, each step an event", async () => {
		const ids = [`e2e-a-${process.pid}`, `e2e-b-${process.pid}`];
		script = committer(text => text.includes("## Acceptance criteria"));
		// Recorded at once, on a state directory with no clone yet: both create it.
		const results = await Promise.all(ids.map(id => run(id)));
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
				verifier,
				pullRequests: () => fakeGitHub,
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

	test("verifies a submitted task through the containment: its gates passed, a verifier on another model, with file tools, run and submit_verdict only, whose run of the doer's code reaches no tool and no model, records a passing verdict, and the task is done", async () => {
		const taskId = `verify-${process.pid}`;
		const verifierAt = verifierModel(verifier, model);
		if (verifierAt === undefined) throw new Error("tasks/verifier.toml has no model but the doer's");
		// What a doer's test could do in a run: call submit_verdict over the tool route, and the model route.
		const probe = [
			"const call = async (name, url, body) => { try { const response = await fetch(url, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify(body) }); console.log(name + \": HTTP \" + response.status); } catch (error) { console.log(name + \": refused \" + (error.code || error.message)); } };",
			"await call(\"tool route\", \"http://gateway:4081/tools\", { jsonrpc: \"2.0\", id: 1, method: \"tools/call\", params: { name: \"submit_verdict\", arguments: { criteria: [{ criterion: 1, value: \"met\", reasons: \"FORGED\", evidence: \"FORGED\" }], gates: [] } } });",
			"await call(\"model route\", \"http://gateway:4080/v1/messages\", { model: \"x\", max_tokens: 1, messages: [] });",
		].join(" ");
		let ran = "";
		const doer = committer(text => text.includes("## Acceptance criteria"));
		script = (turn, request) => {
			if (request.model !== verifierAt) return doer(turn);
			if (turn.result?.tool === "run") {
				ran = turn.result.text;
				return {
					type: "tool_use",
					name: "submit_verdict",
					input: {
						criteria: [{ criterion: 1, value: "met", reasons: "docs/hand-run.md says how to run a task.", evidence: "Read docs/hand-run.md; the run showed the routes refused." }],
						gates: [{ gate: "independent-verifier", value: "passed", reasons: "Judged against the criterion.", evidence: "The file and the run." }],
					},
				};
			}
			if (turn.result?.tool === "submit_verdict") return { type: "text", text: turn.result.isError ? `Refused: ${turn.result.text}` : "Done." };
			if (turn.text?.includes("## Acceptance criteria")) return { type: "tool_use", name: "run", input: { command: `cat docs/hand-run.md && bun -e '${probe}'` } };
			return { type: "text", text: "Nothing more." };
		};
		passing.add(taskId);
		const result = await run(taskId);
		expect(result.outcome).toBe("submitted");
		await until(taskId, "done");
		const head = sh(remote, ["rev-parse", `refs/heads/sf/${taskId}`]);
		expect(recorded("gate.result", taskId)).toEqual([{ head, gate: "secret-scan", result: "passed", conclusion: "success" }]);
		const [started] = recorded("verification.started", taskId);
		expect(isRecord(started) && [started.session, started.head, started.model]).toEqual([`${taskId}--v1`, head, verifierAt]);
		expect(verifierAt).not.toBe(model);
		// Every call of the verifier's offered omp's file tools, run and submit_verdict, and nothing else.
		const verifierCalls = requests.filter(request => request.model === verifierAt);
		expect(verifierCalls.length).toBeGreaterThanOrEqual(3);
		for (const call of verifierCalls) expect([...call.tools].sort()).toEqual(["edit", "glob", "grep", "read", "run", "submit_verdict", "write"]);
		// The run ran on a copy of the verifier's workspace, at the head, and reached neither route.
		expect(ran).toContain("Run a task with bun src/orchestrator/cli.ts record --follow.");
		expect(ran).toMatch(/tool route: refused/);
		expect(ran).toMatch(/model route: refused/);
		expect(recorded("verification.run", taskId).map(payload => isRecord(payload) && [payload.run, payload.exit_code, payload.timed_out])).toEqual([[1, 0, false]]);
		expect(recorded("sandbox.started", `${taskId}--v1--r1`).map(payload => isRecord(payload) && payload.purpose)).toEqual(["run"]);
		expect(recorded("sandbox.stopped", `${taskId}--v1--r1`)).toHaveLength(1);
		// One verdict, the verifier's: nothing the doer's code did recorded one.
		const verdicts = recorded("verification.verdict", taskId);
		expect(verdicts.map(verdict => isRecord(verdict) && [verdict.head, verdict.outcome, verdict.criteria])).toEqual([[head, "pass", ["met"]]]);
		const comment = comments.at(-1);
		expect(comment?.pullRequest).toBe(result.pullRequest ?? "");
		expect(verbatimBlocks(comment?.body ?? "")).toContain("docs/hand-run.md says how to run a task.");
		expect(comment?.body).not.toContain("FORGED");
		expect(recorded("task.verified", taskId)).toEqual([{ head, verification: 1 }]);
		expect(recorded("verification.ended", taskId).map(payload => isRecord(payload) && payload.reason)).toEqual(["verdict"]);
		for (const id of [taskId, `${taskId}--v1`, `${taskId}--v1--r1`]) expect(containers(id)).toBe("");
		// The console shows the task at each station in turn, replaying the log the run recorded, and done only at the end.
		const steps = await shown(taskId);
		expect(stationsInTurn(steps)).toEqual(["Orders", "Cells", "Gates", "Assay", "Dock"]);
		const verified = events(taskId).find(event => event.type === "task.verified")?.seq ?? 0;
		expect(steps.filter(step => step.state === "done").map(step => step.seq)).toEqual(steps.filter(step => step.seq >= verified).map(step => step.seq));
	}, 600_000);

	test("a task whose gate failed is never shown done: at no event of its run is it at the Dock", async () => {
		const taskId = `gate-fails-${process.pid}`;
		script = firstSessionOnly;
		failing.add(taskId);
		expect((await run(taskId)).outcome).toBe("submitted");
		await until(taskId, "closed");
		// Its rework submitted nothing, so it closed: never done.
		expect(taskState(plane.log, plane.approvers, taskId)).toEqual({ state: "closed", outcome: "not_done", reason: "no_submission" });
		expect(recorded("gate.result", taskId).map(payload => isRecord(payload) && payload.result)).toEqual(["failed"]);
		const steps = await shown(taskId);
		expect(steps.filter(step => step.state === "done" || step.station === "Dock")).toEqual([]);
		// To its gates, back to its cell for the rework, and off the line.
		expect(stationsInTurn(steps).slice(0, 3)).toEqual(["Orders", "Cells", "Gates"]);
		expect(stationsInTurn(steps).at(-1)).toBe(OFF_THE_LINE);
		expect(containers(taskId)).toBe("");
	}, 600_000);

	test("a task whose verdict failed is never shown done: at no event of its run is it at the Dock", async () => {
		const taskId = `verdict-fails-${process.pid}`;
		const verifierAt = verifierModel(verifier, model);
		script = (turn, request) => {
			if (request.model !== verifierAt) return firstSessionOnly(turn);
			if (turn.result?.tool === "submit_verdict") return { type: "text", text: turn.result.isError ? `Refused: ${turn.result.text}` : "Done." };
			if (turn.text?.includes("## Acceptance criteria")) {
				return {
					type: "tool_use",
					name: "submit_verdict",
					input: {
						criteria: [{ criterion: 1, value: "not_met", reasons: "docs/hand-run.md doesn't say how to run a task by hand.", evidence: "Read docs/hand-run.md." }],
						gates: [{ gate: "independent-verifier", value: "passed", reasons: "Judged against the criterion.", evidence: "The file." }],
					},
				};
			}
			return { type: "text", text: "Nothing more." };
		};
		passing.add(taskId);
		expect((await run(taskId)).outcome).toBe("submitted");
		await until(taskId, "closed");
		expect(taskState(plane.log, plane.approvers, taskId)).toEqual({ state: "closed", outcome: "not_done", reason: "no_submission" });
		expect(recorded("verification.verdict", taskId).map(payload => isRecord(payload) && payload.outcome)).toEqual(["fail"]);
		const steps = await shown(taskId);
		expect(steps.filter(step => step.state === "done" || step.station === "Dock")).toEqual([]);
		// Through its gates to the assay, back to its cell for the rework, and off the line.
		expect(stationsInTurn(steps).slice(0, 4)).toEqual(["Orders", "Cells", "Gates", "Assay"]);
		expect(stationsInTurn(steps).at(-1)).toBe(OFF_THE_LINE);
		for (const id of [taskId, `${taskId}--v1`]) expect(containers(id)).toBe("");
	}, 600_000);

	test("a branch that conflicts with main gets a conflict session from its head, with main at refs/sf/main, whose agent merges main and submits to the same pull request", async () => {
		const taskId = `conflict-${process.pid}`;
		const branch = `sf/${taskId}`;
		/**
		 * main, as another task's merged pull request moves it while this task's first session
		 * runs: a page of the same name, with other words. No other task here writes it, so
		 * their branches catch up cleanly.
		 */
		let theirs = "";
		const moveMain = (): string => {
			const other = mkdtempSync(join(dir ?? tmpdir(), "main-"));
			sh(dir ?? tmpdir(), ["clone", "--quiet", remote, other]);
			mkdirSync(join(other, "docs"), { recursive: true });
			writeFileSync(join(other, "docs/conflict.md"), "main's own page.\n");
			sh(other, ["add", "--all"]);
			sh(other, ["commit", "--quiet", "-m", "Another task's page"]);
			sh(other, ["push", "--quiet", "origin", "HEAD:main"]);
			return sh(other, ["rev-parse", "HEAD"]);
		};
		const COMMIT = "cd /workspace && mkdir -p docs && printf 'The task page.\\n' > docs/conflict.md && git add -A && git commit -qm 'Add docs/conflict.md'";
		const RESOLVE = "cd /workspace && git merge refs/sf/main; printf 'The task page, after main.\\n' > docs/conflict.md && git add -A && git commit -qm 'Merge main'";
		const submission = { title: "Add docs/conflict.md", body: "Adds the page." };
		let phase: "work" | "conflict" = "work";
		script = async turn => {
			if (turn.text?.includes("a conflict session")) phase = "conflict";
			if (phase === "work") {
				if (turn.result?.tool === "bash") {
					theirs = moveMain();
					return { type: "tool_use", name: "submit_work", input: submission };
				}
				if (turn.result?.tool === "submit_work") {
					// The orchestrator fetches main every 200 ms; fetch it now, so the catch-up after this submission finds it moved.
					await orchestrator?.watch();
					return { type: "text", text: turn.result.isError ? "Refused." : "Submitted." };
				}
				if (turn.text?.includes("## Acceptance criteria")) return { type: "tool_use", name: "bash", input: { command: COMMIT } };
				return { type: "text", text: "Nothing to do." };
			}
			if (turn.text?.includes("## Acceptance criteria")) return { type: "tool_use", name: "update_from_main", input: {} };
			if (turn.result?.tool === "update_from_main") return { type: "tool_use", name: "bash", input: { command: RESOLVE } };
			if (turn.result?.tool === "bash") return { type: "tool_use", name: "submit_work", input: { title: "Add docs/conflict.md", body: "Adds the page, merged with main." } };
			if (turn.result?.tool === "submit_work") return { type: "text", text: turn.result.isError ? `Refused: ${turn.result.text}` : "Submitted." };
			return { type: "text", text: "Nothing more." };
		};
		const result = await run(taskId);
		expect(result.outcome).toBe("submitted");
		// The first session's head: the conflict session may already be under way.
		const [first] = recorded("change.submitted", taskId);
		const head = isRecord(first) && typeof first.commit === "string" ? first.commit : "";
		for (let waited = 0; recorded("task.session_ended", taskId).length < 2; waited += 200) {
			if (waited > 300_000) throw new Error(`the conflict session never ended: ${JSON.stringify(taskState(plane.log, plane.approvers, taskId))}`);
			await Bun.sleep(200);
		}
		expect(recorded("change.conflicted", taskId)).toEqual([{ branch, head, main: theirs, reason: "conflict" }]);
		expect(recorded("task.session_started", taskId).map(payload => isRecord(payload) && payload.purpose)).toEqual(["work", "conflict"]);
		expect(recorded("task.session_ended", taskId).map(payload => isRecord(payload) && payload.reason)).toEqual(["submitted", "submitted"]);
		expect(recorded("sandbox.started", taskId).map(payload => isRecord(payload) && payload.purpose)).toEqual(["work", "conflict"]);
		// Filled from the branch's head, with main at refs/sf/main, and told why.
		const prompt = told.find(text => text.includes("a conflict session") && text.includes(branch)) ?? "";
		expect(prompt).toContain(`/workspace is the repository ${REPO}, on the branch ${branch}, at ${head}, as an earlier session of this task pushed it.`);
		expect(prompt).toContain(`main has moved to ${theirs}, and the control plane couldn't bring this task's branch, at ${head}, up to date with it`);
		// The agent's merge of main, resolved, is the branch's head, in the same pull request.
		const resolved = sh(remote, ["rev-parse", `refs/heads/${branch}`]);
		expect(sh(remote, ["rev-list", "--parents", "-n", "1", resolved]).split(" ")).toEqual([resolved, head, theirs]);
		expect(sh(remote, ["show", `${resolved}:docs/conflict.md`])).toBe("The task page, after main.");
		const submitted = recorded("change.submitted", taskId).map(payload => isRecord(payload) && payload.pull_request);
		expect(submitted).toEqual([result.pullRequest, result.pullRequest]);
		expect(containers(taskId)).toBe("");
	}, 600_000);
});
