import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { catchUp } from "../changes/catch-up";
import { ControlClone } from "../changes/clone";
import { taskQueue } from "../changes/tool";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog, type LoggedEvent } from "../event-log/event-log";
import { LaunchRefused, type ControlPlane, type RefusalCode, type Session, type StopReason, type TaskSpec } from "../launcher/launcher";
import { RescanUnreadable, type ScanSummary } from "../launcher/rescan";
import type { RunResult } from "../launcher/run-sandbox";
import type { LaneCharter, Window } from "../model-proxy/budgets";
import { loadPricePolicy, type Amount } from "../model-proxy/policy";
import { loadTaxonomy, type Gate, type Taxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import { closingComment } from "./branch-sync";
import type { CheckRun, PullRequestState, PullRequests } from "./github";
import { GATE_LIST, Orchestrator, VERIFIER_FOLLOW_UP, type OrchestratorOptions } from "./orchestrator";
import { FOLLOW_UP } from "./session";
import { taskState } from "./state";
import { verbatimBlocks } from "./verdict";
import { loadVerifierPolicy, verifierModel, type VerifierPolicy } from "./verifier-policy";
import { seedRemote, sh } from "./test-support";

const NANO = 1_000_000_000;
const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);
const REPO = "tsontario/straight-facts";
const BASE = "a".repeat(40);
const START = new Date("2026-12-01T00:00:00Z");
/** Open from before the tests' clock to long after it. */
const OPEN: Window = { start: new Date("2026-11-01T00:00:00Z"), weeks: 52 };
const LARGE: Amount = { nanoUsd: 1_000_000 * NANO, tokens: 1_000_000_000 };
const unused = (): never => {
	throw new Error("not used by the orchestrator's own tests");
};

let taxonomy: Taxonomy;
let verifierPolicy: VerifierPolicy;
beforeAll(async () => {
	taxonomy = await loadTaxonomy();
	verifierPolicy = await loadVerifierPolicy(new Set((await loadPricePolicy()).models.keys()));
});

/**
 * How a fake session's agent behaves once prompted. `broke-exits` and `submit-exits` have
 * their call refused over budget, or their work submitted, and then the sandbox exits by
 * itself, before the prompt settles.
 */
type Agent = "hang" | "submit" | "idle" | "broke" | "broke-exits" | "submit-exits" | ((spec: TaskSpec) => Promise<void>);

/** A session that records what the launcher would, and ends when the test or a stop says. */
interface FakeSession extends Session {
	readonly spec: TaskSpec;
	readonly prompts: string[];
	exit(why: StopReason): void;
}

describe("the orchestrator, with sessions of its own making", () => {
	let dir: string;
	let log: EventLog;
	let clock: Date;
	let plane: ControlPlane;
	/** Every launch asked for, in order. */
	let launches: TaskSpec[];
	/** The latest session of each task. */
	let sessions: Map<string, FakeSession>;
	/** What each task's agent does; `hang` by default. */
	let agents: Map<string, Agent>;
	/** Launches that fail, by task: with an error, or refused with a code. */
	let failing: Map<string, RefusalCode | undefined>;
	let removed: string[];
	/** Each head's check runs, as GitHub Actions reports them. */
	let checks: Map<string, CheckRun[]>;
	/** The comments posted on pull requests, in order. */
	let comments: { readonly pullRequest: string; readonly body: string; readonly id: number; readonly url: string }[];
	/** Each pull request's state on GitHub, open unless set; and every pull request whose state was read, in order. */
	let pullStates: Map<string, PullRequestState>;
	let stateReads: string[];
	/** How many closing comments GitHub refuses before it takes one. */
	let refusedClosings: number;
	/** While set, every read of a pull request's state begun waits for it. */
	let slowState: Promise<void> | undefined;
	/** While set, every read of a pull request's state fails, as when GitHub is down, once the event loop has turned. */
	let unreadable: boolean;
	/** Every orchestrator a test made, stopped after it. */
	let made: Orchestrator[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-orchestrator-"));
		clock = START;
		log = EventLog.open(join(dir, "events.sqlite"), { now: () => clock });
		launches = [];
		sessions = new Map();
		agents = new Map();
		failing = new Map();
		removed = [];
		checks = new Map();
		comments = [];
		pullStates = new Map();
		stateReads = [];
		refusedClosings = 0;
		slowState = undefined;
		unreadable = false;
		sessionCatchUps = [];
		checkReads = [];
		made = [];
		plane = {
			log,
			approvers: APPROVERS,
			haltDir: join(dir, "halt"),
			proxy: { registerTask: unused, unregisterTask: unused, raiseTaskBudget: unused },
			proxyUrl: "http://host.docker.internal:1",
			images: { sandbox: "ghcr.io/x/sandbox@sha256:aa", gateway: "ghcr.io/x/gateway@sha256:bb" },
			rescanReport: unused,
			clone: unused,
			publisher: { push: unused, pullRequest: unused, endedPullRequest: unused },
			scanner: { commits: unused, text: async text => !text.includes("SECRET-MARKER") },
			approvals: { open: unused, commentsSince: unused, comment: unused, issue: unused, reply: unused, close: unused },
		};
	});

	afterEach(async () => {
		// The gate waits poll the log: stop them before it closes.
		for (const orchestrator of made) orchestrator.interrupt();
		await settle();
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const lanes = (changes: Readonly<Record<string, Partial<LaneCharter>>> = {}): ReadonlyMap<string, LaneCharter> =>
		new Map([
			["lane-0001", { open: false, priority: 1, budget: LARGE, window: OPEN, ...changes["lane-0001"] }],
			["lane-0002", { open: true, priority: 2, budget: LARGE, window: OPEN, ...changes["lane-0002"] }],
			["lane-0003", { open: true, priority: 3, budget: LARGE, window: OPEN, ...changes["lane-0003"] }],
		]);

	const record = (type: string, task: string | undefined, payload: JsonValue, lane = "lane-0002", actor = "control-plane"): LoggedEvent =>
		log.append({ type, actor, payload, ...(task === undefined ? {} : { task, lane }) });

	function fake(spec: TaskSpec): FakeSession {
		const ended = Promise.withResolvers<StopReason>();
		let done = false;
		const prompts: string[] = [];
		const exit = (why: StopReason): void => {
			if (done) return;
			done = true;
			record("sandbox.stopped", spec.taskId, { reason: why, exit_code: 0, wall_ms: 0 }, spec.laneId);
			ended.resolve(why);
		};
		const prompt = async (message: string): Promise<{ status: "completed" }> => {
			prompts.push(message);
			const agent = agents.get(spec.taskId) ?? "hang";
			if (typeof agent === "function") {
				await agent(spec);
				return { status: "completed" };
			}
			if (agent === "hang") await new Promise<never>(() => {});
			if (agent === "submit" || agent === "submit-exits") record("change.submitted", spec.taskId, { commit: "c".repeat(40), pull_request: `https://example.invalid/pull/${spec.taskId}` }, spec.laneId);
			if (agent === "broke" || agent === "broke-exits") record("model.refused", spec.taskId, { code: "over_budget", count: 1 }, spec.laneId);
			if (agent === "broke-exits" || agent === "submit-exits") {
				exit("exited");
				await new Promise<never>(() => {});
			}
			return { status: "completed" };
		};
		record("sandbox.started", spec.taskId, { purpose: spec.purpose, minutes: spec.minutes }, spec.laneId);
		return {
			spec,
			prompts,
			exit,
			rpc: { ready: async () => {}, setHostTools: async () => {}, prompt, followUp: async () => {}, idle: async () => {}, close: async () => {} },
			prompt,
			stop: async () => {
				exit("stopped");
				return ended.promise;
			},
			checkApprovals: async () => {},
			// As the launcher's does, in the task's queue; the fake sandbox is handed nothing back.
			catchUp: () => {
				sessionCatchUps.push(spec.taskId);
				const task = { taskId: spec.taskId, laneId: spec.laneId, repo: spec.repo, base: spec.base, kind: spec.kind };
				return (spec.queue ?? taskQueue())(async () => catchUp({ log, approvers: APPROVERS, task, clone: await plane.clone(spec.repo), publisher: plane.publisher }));
			},
			filled: spec.verifier === undefined ? { from: "base", head: spec.base } : { from: "branch", head: spec.verifier.head, main: "d".repeat(40) },
			ended: ended.promise,
		};
	}

	/** Resolves once the task's next launch has its session, or has failed. */
	const waiters = new Map<string, () => void>();
	const launched = (task: string): Promise<void> => new Promise(resolve => waiters.set(task, resolve));
	/** The tasks whose running session the orchestrator caught up through, in order. */
	let sessionCatchUps: string[] = [];
	/** The heads whose check runs were read, in order. */
	let checkReads: string[] = [];

	function orchestrator(options: Partial<OrchestratorOptions> = {}): Orchestrator {
		const pullRequests: PullRequests = {
			checkRuns: async head => {
				checkReads.push(head);
				return checks.get(head) ?? [];
			},
			text: async () => ({ title: "Add the docs", body: "PR-BODY-MARKER: the docs say how to run a task." }),
			state: async pullRequest => {
				stateReads.push(pullRequest);
				await slowState;
				if (unreadable) {
					// A turn of the event loop first, as a real request takes, so a loop of reads shows as many reads rather than hanging the test.
					await settle();
					throw new Error("GitHub answered HTTP 502");
				}
				return pullStates.get(pullRequest) ?? { state: "open" };
			},
			comment: async (pullRequest, body) => {
				if (refusedClosings > 0 && body.startsWith("The factory closed task")) {
					refusedClosings -= 1;
					throw new Error("GitHub answered HTTP 502");
				}
				const posted = { pullRequest, body, id: comments.length + 1, url: `https://example.invalid/comment/${comments.length + 1}` };
				comments.push(posted);
				return posted;
			},
			commentBody: async id => comments.find(comment => comment.id === id)?.body,
		};
		const gate = (id: string): Gate => taxonomy.gates.get(id) ?? unused();
		const created = new Orchestrator({
			plane,
			verifier: verifierPolicy,
			pullRequests: () => pullRequests,
			gatesOf: async () => ({ ci: [gate("secret-scan"), gate("checks")], manual: [gate("independent-verifier")] }),
			gatePollMs: 1,
			lanes: lanes(),
			factory: { budget: LARGE, window: OPEN },
			limits: { sessions: 3, sessionsPerLane: 2 },
			taxonomy,
			workspaces: join(dir, "workspaces"),
			now: () => clock,
			removeContainers: async (task, match) => void removed.push(match === undefined ? task : `${task}*`),
			launch: async spec => {
				launches.push(spec);
				try {
					if (failing.has(spec.taskId)) {
						const code = failing.get(spec.taskId);
						throw code === undefined ? new Error("the runtime didn't start") : new LaunchRefused(code, "refused");
					}
					const session = fake(spec);
					sessions.set(spec.taskId, session);
					return session;
				} finally {
					waiters.get(spec.taskId)?.();
				}
			},
			...options,
		});
		made.push(created);
		return created;
	}

	/** Records a task as an approver would: a docs task, with `budget` dollars and tokens, and `minutes`. */
	function task(id: string, lane = "lane-0002", budget = { money_usd: 2, tokens: 2_000_000 }, minutes = 10, model = "some-model"): void {
		record(
			"task.recorded",
			id,
			{ repo: REPO, kind: "docs", base: BASE, model, budget, deadline_minutes: minutes, acceptance: ["it is done"], instructions: "Do it.\n" },
			lane,
			"@approver",
		);
	}

	/** Lets every session end and its records land: everything after a fake session ends is promise callbacks. */
	const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
	/** Starts the queue's next sessions and waits until each listed task's launch has its session. */
	async function pass(o: Orchestrator, ...starting: string[]): Promise<void> {
		const ready = starting.map(launched);
		o.pass();
		await Promise.all(ready);
		await settle();
	}
	async function end(id: string, why: StopReason = "exited"): Promise<void> {
		sessions.get(id)?.exit(why);
		await settle();
		await settle();
	}
	/** Ends a running session as submitted: the control plane records the submission, then the sandbox stops. */
	async function submit(id: string): Promise<void> {
		record("change.submitted", id, { commit: "c".repeat(40), pull_request: `https://example.invalid/pull/${id}` }, sessions.get(id)?.spec.laneId);
		await end(id, "stopped");
	}

	const ofTask = (id: string, type: string): Record<string, JsonValue>[] =>
		[...log.readTask(id)].filter(event => event.type === type && event.actor === "control-plane" && isRecord(event.payload)).map(event => event.payload as Record<string, JsonValue>);
	const started = (): string[] => [...log.read()].filter(event => event.type === "task.session_started").map(event => event.task ?? "");
	const state = (id: string): unknown => taskState(log, APPROVERS, id);

	test("runs a task's session: started with its number, purpose and minutes, ended submitted, the task left awaiting its gates", async () => {
		task("t-a");
		agents.set("t-a", "submit");
		const o = orchestrator();
		await pass(o, "t-a");
		await settle();
		expect(ofTask("t-a", "task.session_started")).toEqual([{ role: "doer", session: 1, purpose: "work", minutes: 10 }]);
		expect(launches.map(spec => [spec.taskId, spec.laneId, spec.repo, spec.base, spec.model, spec.purpose, spec.minutes, spec.budget, spec.kind.name])).toEqual([
			["t-a", "lane-0002", REPO, BASE, "some-model", "work", 10, { nanoUsd: 2 * NANO, tokens: 2_000_000 }, "docs"],
		]);
		// The prompt is the task's, and the agent submitted at once: no follow-up.
		expect(sessions.get("t-a")?.prompts).toHaveLength(1);
		expect(sessions.get("t-a")?.prompts[0]).toEndWith("## Instructions\n\nDo it.\n\n## Acceptance criteria\n\n1. it is done");
		expect(ofTask("t-a", "task.session_ended")).toEqual([{ role: "doer", session: 1, reason: "submitted", pull_request: "https://example.invalid/pull/t-a", minutes: 0, follow_ups: 0 }]);
		expect(state("t-a")).toEqual({ state: "submitted" });
		expect(o.running).toEqual([]);
		// Nothing more starts for it.
		o.pass();
		expect(started()).toEqual(["t-a"]);
	});

	test("launches a task's session with the criteria its record serves, for its pull request's Serves lines, and none for a record without them", async () => {
		record("task.recorded", "t-serves", { repo: REPO, kind: "docs", base: BASE, model: "some-model", budget: { money_usd: 2, tokens: 2_000_000 }, deadline_minutes: 10, acceptance: ["it is done"], serves: [2, 4], instructions: "Do it.\n" }, "lane-0002", "@approver");
		task("t-upkeep");
		agents.set("t-serves", "submit");
		agents.set("t-upkeep", "submit");
		const o = orchestrator();
		await pass(o, "t-serves", "t-upkeep");
		await settle();
		expect(launches.map(spec => [spec.taskId, spec.serves])).toEqual([
			["t-serves", [2, 4]],
			["t-upkeep", []],
		]);
	});

	test("closes a task whose agent stops without submitting after one follow-up, or whose last call was refused over budget", async () => {
		task("t-quiet");
		task("t-broke");
		agents.set("t-quiet", "idle");
		agents.set("t-broke", "broke");
		const o = orchestrator();
		await pass(o, "t-quiet", "t-broke");
		await settle();
		expect(sessions.get("t-quiet")?.prompts.filter(prompt => prompt === FOLLOW_UP)).toHaveLength(1);
		expect(ofTask("t-quiet", "task.session_ended").map(payload => [payload.reason, payload.follow_ups])).toEqual([["no_submission", 1]]);
		expect(state("t-quiet")).toEqual({ state: "closed", outcome: "not_done", reason: "no_submission" });
		expect(state("t-broke")).toEqual({ state: "closed", outcome: "not_done", reason: "budget" });
	});

	test("ends a session whose sandbox exited after its last call was refused over budget as budget, and one that exited after submitting as submitted", async () => {
		task("t-broke");
		task("t-done", "lane-0003");
		agents.set("t-broke", "broke-exits");
		agents.set("t-done", "submit-exits");
		const o = orchestrator();
		await pass(o, "t-broke", "t-done");
		await settle();
		await settle();
		expect(ofTask("t-broke", "task.session_ended").map(payload => payload.reason)).toEqual(["budget"]);
		expect(state("t-broke")).toEqual({ state: "closed", outcome: "not_done", reason: "budget" });
		expect(ofTask("t-done", "task.session_ended").map(payload => [payload.reason, payload.pull_request])).toEqual([["submitted", "https://example.invalid/pull/t-done"]]);
		expect(state("t-done")).toEqual({ state: "submitted" });
	});

	test("holds a task under a halt, and starts it once the halt is lifted", async () => {
		task("t-a");
		record("halt.raised", undefined, { scope: "lane:lane-0002", reason: "test" }, undefined, "@approver");
		const o = orchestrator();
		o.pass();
		o.pass();
		expect(started()).toEqual([]);
		expect(ofTask("t-a", "task.held")).toEqual([{ code: "halted" }]);
		expect(state("t-a")).toEqual({ state: "held", code: "halted" });
		// A halt of the repository holds it too; one lifted by someone not on the roster lifts nothing.
		record("halt.raised", undefined, { scope: `repo:${REPO}`, reason: "test" }, undefined, "@approver");
		record("halt.lifted", undefined, { scope: "lane:lane-0002" }, undefined, "@approver");
		record("halt.lifted", undefined, { scope: `repo:${REPO}` }, undefined, "@someone");
		o.pass();
		expect(started()).toEqual([]);
		record("halt.lifted", undefined, { scope: `repo:${REPO}` }, undefined, "@approver");
		await pass(o, "t-a");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-a"]);
		expect(ofTask("t-a", "task.held")).toEqual([{ code: "halted" }]);
		expect(state("t-a")).toEqual({ state: "working" });
	});

	test("ends a session a halt stopped as halted, and closes its task rather than resume it", async () => {
		task("t-a");
		const o = orchestrator();
		await pass(o, "t-a");
		record("halt.raised", undefined, { scope: "factory", reason: "test" }, undefined, "@approver");
		await end("t-a", "halted");
		expect(ofTask("t-a", "task.session_ended").map(payload => payload.reason)).toEqual(["halted"]);
		expect(state("t-a")).toEqual({ state: "closed", outcome: "not_done", reason: "halted" });
	});

	test("holds a task its lane's spent budget can't fund, and one the factory's can't, interrupting once per budget", async () => {
		const spend = (task: string, lane: string, usd: number): void => {
			record("model.reserved", task, { reservation: `r-${task}`, reserved_nano_usd: usd * NANO, reserved_tokens: 1 }, lane);
		};
		task("t-lane");
		task("t-lane-2");
		task("t-factory", "lane-0003");
		// Lane-0002 has $10 and has spent $9; the factory has $20 and has spent $19.
		spend("spender", "lane-0002", 9);
		spend("other", "lane-0003", 10);
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 10 * NANO, tokens: LARGE.tokens } } }), factory: { budget: { nanoUsd: 20 * NANO, tokens: LARGE.tokens }, window: OPEN } });
		o.pass();
		o.pass();
		expect(started()).toEqual([]);
		expect(ofTask("t-lane", "task.held")).toEqual([{ code: "lane_budget" }]);
		expect(ofTask("t-lane-2", "task.held")).toEqual([{ code: "lane_budget" }]);
		expect(ofTask("t-factory", "task.held")).toEqual([{ code: "factory_budget" }]);
		const interruptions = [...log.read()].filter(event => event.type === "interruption.pending").map(event => event.payload);
		expect(structuredClone(interruptions)).toEqual([
			{
				category: "budget_hold",
				reference: "lane:lane-0002",
				decision: expect.stringContaining("lane-0002's budget"),
				options: expect.any(Array),
				recommendation: expect.any(String),
				evidence: { remaining: { money_usd: 1, tokens: LARGE.tokens - 1 }, held: ["t-lane"] },
			},
			{
				category: "budget_hold",
				reference: "factory",
				decision: expect.stringContaining("the factory's budget"),
				options: expect.any(Array),
				recommendation: expect.any(String),
				evidence: { remaining: { money_usd: 1, tokens: LARGE.tokens - 2 }, held: ["t-factory"] },
			},
		]);
		// Once an approver raises the budgets, which the next orchestrator reads when it starts, they go.
		const raised = orchestrator();
		await pass(raised, "t-lane", "t-lane-2", "t-factory");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-lane", "t-lane-2", "t-factory"]);
	});

	test("counts the unspent budgets of running sessions: a task that fits what is spent waits until a running one ends", async () => {
		// $5 in the lane: a $3 task runs; a second $3 task would fit the spend alone, but not beside it.
		task("t-first", "lane-0002", { money_usd: 3, tokens: 1000 });
		task("t-second", "lane-0002", { money_usd: 3, tokens: 1000 });
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 5 * NANO, tokens: LARGE.tokens } } }) });
		await pass(o, "t-first");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-first"]);
		expect(ofTask("t-second", "task.held")).toEqual([{ code: "lane_budget" }]);
		// What the first task spends counts once, not twice: $1 spent leaves it $2 unspent.
		record("model.reserved", "t-first", { reservation: "r-1", reserved_nano_usd: 1 * NANO, reserved_tokens: 10 });
		o.pass();
		expect(started()).toEqual(["t-first"]);
		await submit("t-first");
		await pass(o, "t-second");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-first", "t-second"]);
		// Its own budget plus an approved raise is what the session registers.
		task("t-raised", "lane-0003", { money_usd: 1, tokens: 1000 });
		record("reserved.taken", "t-raised", { request: "q", comment: 1, approver: "@approver", action: { kind: "budget_raise", money_usd: 2, tokens: 500 } }, "lane-0003");
		// A raise someone else claims for the task raises nothing.
		record("reserved.taken", "t-raised", { request: "f", comment: 2, approver: "@approver", action: { kind: "budget_raise", money_usd: 100, tokens: 100 } }, "lane-0003", "@someone");
		await pass(o, "t-raised");
		expect(launches.at(-1)?.budget).toEqual({ nanoUsd: 3 * NANO, tokens: 1500 });
	});

	test("counts a raise approved while a session runs against its lane's budget", async () => {
		// $5 in the lane: a $2 task runs, and an approver raises it by $2 while it does: $1 is left.
		task("t-running", "lane-0002", { money_usd: 2, tokens: 1000 });
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 5 * NANO, tokens: LARGE.tokens } } }) });
		await pass(o, "t-running");
		record("reserved.taken", "t-running", { request: "q", comment: 1, approver: "@approver", action: { kind: "budget_raise", money_usd: 2, tokens: 0 } });
		task("t-next", "lane-0002", { money_usd: 2, tokens: 1000 });
		o.pass();
		expect(started()).toEqual(["t-running"]);
		expect(ofTask("t-next", "task.held")).toEqual([{ code: "lane_budget" }]);
	});

	test("counts a running session that spent past its budget as having nothing unspent, not as freeing budget", async () => {
		// $5 in the lane: a $1 task runs and has spent $3, which leaves the lane $2, not $4.
		task("t-running", "lane-0002", { money_usd: 1, tokens: 1000 });
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 5 * NANO, tokens: LARGE.tokens } } }) });
		await pass(o, "t-running");
		record("model.reserved", "t-running", { reservation: "r", reserved_nano_usd: 3 * NANO, reserved_tokens: 10 });
		task("t-next", "lane-0002", { money_usd: 3, tokens: 1000 });
		o.pass();
		expect(started()).toEqual(["t-running"]);
		expect(ofTask("t-next", "task.held")).toEqual([{ code: "lane_budget" }]);
	});

	test("holds a task whose tokens don't fit, whatever its money", async () => {
		// 1,500 tokens in the lane, of which a running session may use 1,000: 500 are left.
		task("t-running", "lane-0002", { money_usd: 0.01, tokens: 1000 });
		task("t-next", "lane-0002", { money_usd: 0.01, tokens: 1000 });
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: LARGE.nanoUsd, tokens: 1500 } } }) });
		await pass(o, "t-running");
		expect(started()).toEqual(["t-running"]);
		expect(ofTask("t-next", "task.held")).toEqual([{ code: "lane_budget" }]);
	});

	test("counts every lane's running sessions against the factory's budget, and a running session's spend once", async () => {
		// $6 in the factory: a $3 task runs in lane-0003, and its spend so far moves from what it may spend to what is spent.
		task("t-running", "lane-0003", { money_usd: 3, tokens: 1000 });
		const o = orchestrator({ factory: { budget: { nanoUsd: 6 * NANO, tokens: LARGE.tokens }, window: OPEN } });
		await pass(o, "t-running");
		record("model.reserved", "t-running", { reservation: "r-1", reserved_nano_usd: 1 * NANO, reserved_tokens: 10 }, "lane-0003");
		// $6 less $1 spent and $2 unspent leaves $3: a $3 task of another lane fits, and then not a cent is left.
		task("t-fits", "lane-0002", { money_usd: 3, tokens: 1000 });
		await pass(o, "t-fits");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-running", "t-fits"]);
		task("t-over", "lane-0002", { money_usd: 0.01, tokens: 1 });
		o.pass();
		expect(started()).toEqual(["t-running", "t-fits"]);
		expect(ofTask("t-over", "task.held")).toEqual([{ code: "factory_budget" }]);
	});

	test("closes queued tasks and stops running ones once their lane's or the factory's window has closed", async () => {
		const laneEnds: Window = { start: new Date("2026-11-30T00:00:00Z"), weeks: 1 };
		task("t-running");
		task("t-queued");
		task("t-other", "lane-0003");
		const o = orchestrator({ lanes: lanes({ "lane-0002": { window: laneEnds } }), limits: { sessions: 3, sessionsPerLane: 1 } });
		await pass(o, "t-running", "t-other");
		expect([...o.running].sort()).toEqual(["t-other", "t-running"]);
		clock = new Date("2026-12-07T00:00:00Z");
		o.pass();
		await settle();
		await settle();
		expect(ofTask("t-running", "task.session_ended").map(payload => payload.reason)).toEqual(["lane_window"]);
		expect(ofTask("t-running", "sandbox.stopped").map(payload => payload.reason)).toEqual(["stopped"]);
		expect(state("t-running")).toEqual({ state: "closed", outcome: "not_done", reason: "lane_window" });
		expect(state("t-queued")).toEqual({ state: "closed", outcome: "not_done", reason: "lane_window" });
		expect(o.running).toEqual(["t-other"]);
		// The factory's window closes every lane's.
		const factory = orchestrator({ factory: { budget: LARGE, window: laneEnds } });
		task("t-late", "lane-0003");
		factory.pass();
		await settle();
		expect(state("t-late")).toEqual({ state: "closed", outcome: "not_done", reason: "factory_window" });
		expect(launches.map(spec => spec.taskId).sort()).toEqual(["t-other", "t-running"]);
	});

	test("runs only tasks an approver recorded with deadline minutes: not another's record, nor an older hand run's", async () => {
		const payload = { repo: REPO, kind: "docs", base: BASE, model: "m", budget: { money_usd: 1, tokens: 1 }, deadline_minutes: 5, acceptance: ["x"], instructions: "x" };
		record("task.recorded", "t-someone", payload, "lane-0002", "@someone");
		const { deadline_minutes: _, ...older } = payload;
		record("task.recorded", "t-hand", { ...older, deadline: "2026-11-30T12:00:00.000Z" }, "lane-0002", "@approver");
		task("t-real");
		const o = orchestrator();
		await pass(o, "t-real");
		expect(launches.map(spec => spec.taskId)).toEqual(["t-real"]);
		expect([...log.read()].filter(event => event.task === "t-hand" || event.task === "t-someone").map(event => event.type)).toEqual(["task.recorded", "task.recorded"]);
	});

	test("closes a task whose lane has no open charter, or whose kind is no longer declared", () => {
		task("t-closed-lane", "lane-0001");
		task("t-gone-lane", "lane-0009");
		record("task.recorded", "t-kind", { repo: REPO, kind: "no-such-kind", base: BASE, model: "m", budget: { money_usd: 1, tokens: 1 }, deadline_minutes: 5, acceptance: ["x"], instructions: "x" }, "lane-0002", "@approver");
		orchestrator().pass();
		expect(state("t-closed-lane")).toEqual({ state: "closed", outcome: "not_done", reason: "no_lane" });
		expect(state("t-gone-lane")).toEqual({ state: "closed", outcome: "not_done", reason: "no_lane" });
		expect(state("t-kind")).toEqual({ state: "closed", outcome: "not_done", reason: "undeclared_kind" });
		expect(started()).toEqual([]);
	});

	test("starts the highest-priority lane's oldest task first, and keeps to the limits on sessions and sessions per lane", async () => {
		task("t-low-1", "lane-0003");
		task("t-low-2", "lane-0003");
		task("t-high-1");
		task("t-high-2");
		task("t-high-3");
		const o = orchestrator();
		await pass(o, "t-high-1", "t-high-2", "t-low-1");
		// Two of lane-0002's, its limit, then lane-0003's oldest: three in all.
		expect(started()).toEqual(["t-high-1", "t-high-2", "t-low-1"]);
		expect(state("t-high-3")).toEqual({ state: "queued" });
		expect(state("t-low-2")).toEqual({ state: "queued" });
		// A lane-0003 session ending frees a slot, but lane-0002 is at its limit: lane-0003's next goes.
		await submit("t-low-1");
		await pass(o, "t-low-2");
		expect(started()).toEqual(["t-high-1", "t-high-2", "t-low-1", "t-low-2"]);
		// A lane-0002 session ending lets lane-0002's third start.
		await submit("t-high-1");
		await pass(o, "t-high-3");
		expect(started().at(-1)).toBe("t-high-3");
		expect([...o.running].sort()).toEqual(["t-high-2", "t-high-3", "t-low-2"]);
	});

	test("gives a second session only the minutes the first left, and closes a task with none left as deadline", async () => {
		task("t-a", "lane-0002", undefined, 10);
		const o = orchestrator();
		await pass(o, "t-a");
		// The runtime exits by itself four minutes in: a failure, retried with the six minutes left.
		clock = new Date(START.getTime() + 4 * 60_000);
		await end("t-a");
		expect(ofTask("t-a", "task.session_ended").map(payload => [payload.reason, payload.minutes])).toEqual([["failed", 4]]);
		// Time queued between the sessions uses none.
		clock = new Date(START.getTime() + 30 * 60_000);
		await pass(o, "t-a");
		expect(ofTask("t-a", "task.session_started")).toEqual([
			{ role: "doer", session: 1, purpose: "work", minutes: 10 },
			{ role: "doer", session: 2, purpose: "retry", minutes: 6 },
		]);
		expect(launches.map(spec => [spec.purpose, spec.minutes])).toEqual([
			["work", 10],
			["retry", 6],
		]);
		expect(sessions.get("t-a")?.prompts[0]).toContain("This is session 2 of the task, a retry session.");
		// Both sessions share the task's one queue of submissions, deliveries and catch-ups.
		expect(launches[0]?.queue).toBeFunction();
		expect(launches[1]?.queue).toBe(launches[0]?.queue);
		// The second uses its six and fails too: a retry is left, but no minutes.
		clock = new Date(START.getTime() + 36 * 60_000);
		await end("t-a");
		expect(ofTask("t-a", "task.session_ended").map(payload => [payload.reason, payload.minutes])).toEqual([
			["failed", 4],
			["failed", 6],
		]);
		expect(state("t-a")).toEqual({ state: "queued" });
		o.pass();
		expect(state("t-a")).toEqual({ state: "closed", outcome: "not_done", reason: "deadline" });
		expect(started()).toEqual(["t-a", "t-a"]);
	});

	test("closes a task whose launch the launcher refused for a halt or the deadline, without retrying it, and keeps one refused for its images", async () => {
		task("t-halted");
		task("t-late");
		task("t-flagged");
		failing.set("t-halted", "halted");
		failing.set("t-late", "deadline");
		failing.set("t-flagged", "image_flagged");
		const o = orchestrator({ limits: { sessions: 3, sessionsPerLane: 3 } });
		await pass(o, "t-halted", "t-late", "t-flagged");
		await settle();
		expect(state("t-halted")).toEqual({ state: "closed", outcome: "not_done", reason: "halted" });
		expect(state("t-late")).toEqual({ state: "closed", outcome: "not_done", reason: "deadline" });
		// Flagged images are the infrastructure's state: the task waits, with no retry spent.
		expect(ofTask("t-flagged", "task.session_ended").map(payload => payload.reason)).toEqual(["image_flagged"]);
		expect(state("t-flagged")).toEqual({ state: "queued" });
	});

	test("retries a session whose launch failed, at most twice, then closes the task as failed", async () => {
		task("t-a");
		failing.set("t-a", undefined);
		const o = orchestrator();
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const next = launched("t-a");
			// Past each retry's delay.
			clock = new Date(START.getTime() + attempt * 10 * 60_000);
			o.pass();
			await next;
			await settle();
			await settle();
		}
		expect(ofTask("t-a", "task.session_started").map(payload => payload.purpose)).toEqual(["work", "retry", "retry"]);
		expect(ofTask("t-a", "task.session_ended").map(payload => [payload.reason, payload.minutes])).toEqual([
			["failed", 0],
			["failed", 0],
			["failed", 0],
		]);
		expect(state("t-a")).toEqual({ state: "closed", outcome: "not_done", reason: "failed" });
		o.pass();
		expect(started()).toHaveLength(3);
	});

	test("closes a task whose unspent budget has money left but no tokens before its next session, as budget", async () => {
		task("t-tokens");
		failing.set("t-tokens", undefined);
		const o = orchestrator();
		await pass(o, "t-tokens");
		await settle();
		// Its first session spent all of its tokens, and next to none of its money.
		record("model.reserved", "t-tokens", { reservation: "r", reserved_nano_usd: 1, reserved_tokens: 2_000_000 });
		// Past the retry's delay.
		clock = new Date(START.getTime() + 10 * 60_000);
		o.pass();
		await settle();
		expect(state("t-tokens")).toEqual({ state: "closed", outcome: "not_done", reason: "budget" });
		expect(started()).toEqual(["t-tokens"]);
	});

	test("waits a minute, then five, before retrying a failed session, so a passing failure doesn't close the task", async () => {
		task("t-a");
		agents.set("t-a", "submit");
		failing.set("t-a", undefined);
		const o = orchestrator();
		const at = (seconds: number): Date => new Date(START.getTime() + seconds * 1000);
		const sessionsOf = (): number => ofTask("t-a", "task.session_started").length;
		await pass(o, "t-a");
		await settle();
		expect(sessionsOf()).toBe(1);
		// Not at once, nor within the minute.
		o.pass();
		clock = at(59);
		o.pass();
		expect(sessionsOf()).toBe(1);
		clock = at(61);
		await pass(o, "t-a");
		await settle();
		expect(sessionsOf()).toBe(2);
		// The second failure waits five minutes from its end.
		clock = at(61 + 4 * 60);
		o.pass();
		expect(sessionsOf()).toBe(2);
		expect(state("t-a")).toEqual({ state: "queued" });
		// The failure has cleared by then: the third session runs and submits.
		failing.delete("t-a");
		clock = at(62 + 5 * 60);
		await pass(o, "t-a");
		await settle();
		expect(ofTask("t-a", "task.session_ended").map(payload => payload.reason)).toEqual(["failed", "failed", "submitted"]);
		expect(state("t-a")).toEqual({ state: "submitted" });
	});

	test("starts nothing while the latest rescan report doesn't clear the images, spending no retry, and starts again once one does", async () => {
		const clean: ScanSummary = {
			scannedAt: new Date().toISOString(),
			images: (["sandbox", "gateway"] as const).map(image => ({ image, reference: plane.images[image], pinnedAt: new Date().toISOString(), critical: [] })),
		};
		let report: ScanSummary | undefined;
		task("t-a");
		const o = orchestrator({ plane: { ...plane, rescanReport: async () => report } });
		// No report, as when GitHub can't be reached: no session starts, the task stays queued, and the approvers hear of it once.
		await o.refreshImages();
		o.pass();
		await o.refreshImages();
		o.pass();
		expect(started()).toEqual([]);
		expect(state("t-a")).toEqual({ state: "queued" });
		const interruptions = [...log.read()].filter(event => event.type === "interruption.pending").map(event => (isRecord(event.payload) ? [event.payload.category, event.payload.flag] : []));
		expect(interruptions).toEqual([
			["image_flagged", "missing"],
			["image_flagged", "missing"],
		]);
		// The report clears them; launches the launcher still refuses for flagged images spend no retry.
		report = clean;
		failing.set("t-a", "image_flagged");
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			await o.refreshImages();
			await pass(o, "t-a");
			await settle();
			// Each such refusal stops further starts until the report is read again.
			o.pass();
			expect(ofTask("t-a", "task.session_started")).toHaveLength(attempt);
		}
		expect(ofTask("t-a", "task.session_ended").map(payload => payload.reason)).toEqual(["image_flagged", "image_flagged", "image_flagged"]);
		expect(state("t-a")).toEqual({ state: "queued" });
		// A real failure after them is the task's first: it is retried, not closed.
		failing.set("t-a", undefined);
		await o.refreshImages();
		await pass(o, "t-a");
		await settle();
		expect(ofTask("t-a", "task.session_ended").at(-1)?.reason).toBe("failed");
		expect(state("t-a")).toEqual({ state: "queued" });
		failing.delete("t-a");
		clock = new Date(clock.getTime() + 2 * 60_000);
		await o.refreshImages();
		await pass(o, "t-a");
		expect(state("t-a")).toEqual({ state: "working" });
	});

	/** A report on both images the sessions run, scanned now, finding `critical` in the sandbox image. */
	const report = (critical: readonly string[] = []): ScanSummary => ({
		scannedAt: new Date().toISOString(),
		images: (["sandbox", "gateway"] as const).map(image => ({ image, reference: plane.images[image], pinnedAt: new Date().toISOString(), critical: image === "sandbox" ? critical : [] })),
	});
	const imageInterruptions = (): unknown[] =>
		[...log.read()].filter(event => event.type === "interruption.pending").map(event => (isRecord(event.payload) ? [event.payload.flag, event.payload.reference] : []));

	test("interrupts once per hold of the images: a hold after the images were cleared interrupts again", async () => {
		let latest = report(["CVE-1"]);
		const o = orchestrator({ plane: { ...plane, rescanReport: async () => latest } });
		await o.refreshImages();
		await o.refreshImages();
		expect(imageInterruptions()).toEqual([["critical", plane.images.sandbox]]);
		latest = report();
		await o.refreshImages();
		await o.refreshImages();
		expect([...log.read()].filter(event => event.type === "images.cleared").map(event => [event.actor, event.payload])).toEqual([["control-plane", { sandbox: plane.images.sandbox, gateway: plane.images.gateway }]]);
		// The same finding on the same pins, later: the approvers hear of it again.
		latest = report(["CVE-1"]);
		await o.refreshImages();
		expect(imageInterruptions()).toEqual([
			["critical", plane.images.sandbox],
			["critical", plane.images.sandbox],
		]);
	});

	test("holds tasks while the rescan report can't be read, and tells the approvers only once that has lasted ten minutes", async () => {
		let unreadable = true;
		const o = orchestrator({
			plane: {
				...plane,
				rescanReport: async () => {
					if (unreadable) throw new RescanUnreadable("GitHub can't be reached");
					return report();
				},
			},
		});
		task("t-a");
		await o.refreshImages();
		o.pass();
		clock = new Date(START.getTime() + 9 * 60_000);
		await o.refreshImages();
		o.pass();
		// A passing failure: held, and nothing said, nor any image claimed to be missing.
		expect(started()).toEqual([]);
		expect(imageInterruptions()).toEqual([]);
		// It clears: the task starts.
		unreadable = false;
		await o.refreshImages();
		await pass(o, "t-a");
		expect(started()).toEqual(["t-a"]);
		// A lasting failure, counted from its own first check: one interruption, with its own flag.
		unreadable = true;
		clock = new Date(START.getTime() + 20 * 60_000);
		await o.refreshImages();
		clock = new Date(START.getTime() + 29 * 60_000);
		await o.refreshImages();
		expect(imageInterruptions()).toEqual([]);
		clock = new Date(START.getTime() + 30 * 60_000);
		await o.refreshImages();
		clock = new Date(START.getTime() + 45 * 60_000);
		await o.refreshImages();
		const interruptions = [...log.read()].filter(event => event.type === "interruption.pending").map(event => event.payload);
		expect(structuredClone(interruptions)).toEqual([
			{
				category: "image_flagged",
				reference: "rescan.yml",
				flag: "unreadable",
				decision: expect.stringContaining("hasn't been able to look for the rescan's report for 10 minutes"),
				options: expect.any(Array),
				recommendation: expect.any(String),
				evidence: { unreadable_minutes: 10 },
			},
		]);
		// The report clears, then is unreadable for ten minutes again: a new outage, told again.
		unreadable = false;
		await o.refreshImages();
		unreadable = true;
		clock = new Date(START.getTime() + 50 * 60_000);
		await o.refreshImages();
		clock = new Date(START.getTime() + 60 * 60_000);
		await o.refreshImages();
		expect(imageInterruptions()).toEqual([
			["unreadable", "rescan.yml"],
			["unreadable", "rescan.yml"],
		]);
	});

	test("reads the report again while tasks are held for the images, and starts them once a later read clears them", async () => {
		let reads = 0;
		const o = orchestrator({
			plane: {
				...plane,
				rescanReport: async () => {
					reads += 1;
					return report(reads === 1 ? ["CVE-1"] : []);
				},
			},
			pollMs: 5,
			imagesMs: 0,
			approvalsMs: 60_000,
		});
		// The first read flags the images, so the task is held from the start; only the
		// orchestrator's own reads while it waits can clear them.
		await o.refreshImages();
		task("t-a");
		const running = o.run();
		// The orchestrator reads on its own clock, so this waits on the clock, up to a bound.
		for (let waited = 0; taskState(log, APPROVERS, "t-a")?.state !== "working"; waited += 10) {
			if (waited > 5_000) throw new Error(`the held task never started; ${reads} reads`);
			await Bun.sleep(10);
		}
		expect(reads).toBeGreaterThanOrEqual(2);
		expect([...log.read()].filter(event => event.type === "images.cleared")).toHaveLength(1);
		o.interrupt();
		o.interrupt();
		await running;
	});

	test("reads the rescan report only while a task waits to start, and goes on passing while a read is under way", async () => {
		let reads = 0;
		const read = Promise.withResolvers<void>();
		const slow = Promise.withResolvers<ScanSummary>();
		const o = orchestrator({
			plane: {
				...plane,
				rescanReport: () => {
					reads += 1;
					read.resolve();
					return slow.promise;
				},
			},
			pollMs: 5,
			imagesMs: 0,
			approvalsMs: 60_000,
		});
		const running = o.run();
		// The orchestrator looks at its empty queue on its own clock, so this waits on the clock:
		// many passes go by, and none reads the report.
		await Bun.sleep(100);
		expect(reads).toBe(0);
		task("t-a");
		await read.promise;
		// While that read hangs, passes still run: a task of a closed lane is closed.
		task("t-late", "lane-0001");
		for (let waited = 0; taskState(log, APPROVERS, "t-late")?.state !== "closed"; waited += 10) {
			if (waited > 5_000) throw new Error("no pass ran while the read was under way");
			await Bun.sleep(10);
		}
		expect(reads).toBe(1);
		slow.resolve(report());
		o.interrupt();
		o.interrupt();
		await running;
	});

	test("restarts after a crash: records each lost session, charging its minutes only to its last own event, and retries its task", async () => {
		// A session the crashed orchestrator ran: its sandbox started, then two model calls.
		task("t-lost", "lane-0002", undefined, 10);
		record("task.session_started", "t-lost", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("sandbox.started", "t-lost", {});
		clock = new Date(START.getTime() + 2 * 60_000);
		record("model.reserved", "t-lost", { reservation: "r", reserved_nano_usd: 1, reserved_tokens: 1 });
		clock = new Date(START.getTime() + 3 * 60_000);
		record("model.call", "t-lost", { reservation: "r", cost_nano_usd: 1, tokens: 1 });
		// During the outage, the approver tries the id again, and an approver's reply and the
		// control plane's catch-up name the task: none of it is the session's own.
		clock = new Date(START.getTime() + 20 * 60_000);
		record("task.refused", "t-lost", { code: "reused_id" });
		record("change.synced", "t-lost", { commit: "d".repeat(40) });
		// A session the log shows ended is not lost.
		task("t-done");
		record("task.session_started", "t-done", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("change.submitted", "t-done", { commit: "c".repeat(40), pull_request: "https://example.invalid/pull/1" });
		record("task.session_ended", "t-done", { role: "doer", session: 1, reason: "submitted", pull_request: "https://example.invalid/pull/1", minutes: 1, follow_ups: 0 });
		// The restart, after a pause.
		clock = new Date(START.getTime() + 30 * 60_000);
		const o = orchestrator();
		const before = [...log.read()].length;
		await o.recover();
		expect(removed).toEqual(["t-lost"]);
		expect([...log.read()].slice(before).map(event => [event.task, event.type, event.payload])).toEqual([
			["t-lost", "sandbox.stopped", { reason: "lost", exit_code: null, wall_ms: 30 * 60_000 }],
			["t-lost", "task.session_ended", { role: "doer", session: 1, reason: "lost", pull_request: null, minutes: 3, follow_ups: 0 }],
		]);
		expect(state("t-lost")).toEqual({ state: "queued" });
		// A retry waits a minute after the lost session's end.
		o.pass();
		expect(ofTask("t-lost", "task.session_started")).toHaveLength(1);
		clock = new Date(START.getTime() + 31 * 60_000);
		await pass(o, "t-lost");
		expect(launches.map(spec => [spec.taskId, spec.purpose, spec.minutes])).toEqual([["t-lost", "retry", 7]]);
	});

	test("restarts a lost session that never made a call with no minutes charged, and leaves one that submitted submitted", async () => {
		task("t-silent");
		record("task.session_started", "t-silent", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("sandbox.started", "t-silent", {});
		task("t-submitted");
		record("task.session_started", "t-submitted", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("sandbox.started", "t-submitted", {});
		clock = new Date(START.getTime() + 5 * 60_000);
		record("change.submitted", "t-submitted", { commit: "c".repeat(40), pull_request: "https://example.invalid/pull/9" });
		// A session whose sandbox stopped before the crash is charged to its stop.
		task("t-stopped");
		record("task.session_started", "t-stopped", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("sandbox.started", "t-stopped", {});
		clock = new Date(START.getTime() + 5.5 * 60_000);
		record("model.call", "t-stopped", { reservation: "s", cost_nano_usd: 1, tokens: 1 });
		clock = new Date(START.getTime() + 6 * 60_000);
		record("sandbox.stopped", "t-stopped", { reason: "exited", exit_code: 1, wall_ms: 60_000 });
		// A reservation is the session's own too: the model call it made was under way.
		task("t-reserved");
		record("task.session_started", "t-reserved", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("sandbox.started", "t-reserved", {});
		clock = new Date(START.getTime() + 8 * 60_000);
		record("model.reserved", "t-reserved", { reservation: "t", reserved_nano_usd: 1, reserved_tokens: 1 });
		clock = new Date(START.getTime() + 60 * 60_000);
		await orchestrator().recover();
		const ended = (id: string): unknown[] => ofTask(id, "task.session_ended").map(payload => [payload.reason, payload.minutes, payload.pull_request]);
		expect(ended("t-silent")).toEqual([["lost", 0, null]]);
		expect(ended("t-submitted")).toEqual([["lost", 5, "https://example.invalid/pull/9"]]);
		expect(ended("t-stopped")).toEqual([["lost", 1, null]]);
		expect(ended("t-reserved")).toEqual([["lost", 2, null]]);
		expect(ofTask("t-stopped", "sandbox.stopped")).toHaveLength(1);
		expect(state("t-silent")).toEqual({ state: "queued" });
		expect(state("t-submitted")).toEqual({ state: "submitted" });
	});

	test("closes a lost task as failed once its two retries are spent", async () => {
		task("t-a");
		for (const [number, purpose] of [
			[1, "work"],
			[2, "retry"],
			[3, "retry"],
		] as const) {
			record("task.session_started", "t-a", { role: "doer", session: number, purpose, minutes: 1 });
			if (number < 3) record("task.session_ended", "t-a", { role: "doer", session: number, reason: "failed", pull_request: null, minutes: 0, follow_ups: 0 });
		}
		await orchestrator().recover();
		expect(state("t-a")).toEqual({ state: "closed", outcome: "not_done", reason: "failed" });
	});

	test("stops starting sessions at the first interrupt and lets the running end; stops them at the second, each ending interrupted", async () => {
		task("t-running");
		task("t-waiting", "lane-0002");
		const o = orchestrator({ limits: { sessions: 1, sessionsPerLane: 1 } });
		await pass(o, "t-running");
		let drained = false;
		void o.drained.then(() => (drained = true));
		expect(o.interrupt()).toBe("stopping");
		// A queued task doesn't count as waiting to start, so nothing reads the rescan report.
		expect(o.pass()).toBe(false);
		await end("t-running", "exited");
		o.pass();
		// The session ended by itself and its task is queued for a retry, but nothing starts.
		expect(started()).toEqual(["t-running"]);
		expect(state("t-waiting")).toEqual({ state: "queued" });
		expect(drained).toBe(true);

		// The second interrupt stops a running session, even one whose launch is under way.
		task("t-launching", "lane-0003");
		const gate = Promise.withResolvers<void>();
		const slow = orchestrator({
			launch: async spec => {
				launches.push(spec);
				await gate.promise;
				const session = fake(spec);
				sessions.set(spec.taskId, session);
				return session;
			},
		});
		slow.pass();
		await settle();
		expect(slow.running).toContain("t-launching");
		expect(slow.interrupt()).toBe("stopping");
		expect(slow.interrupt()).toBe("stopped");
		gate.resolve();
		await slow.drained;
		await settle();
		expect(ofTask("t-launching", "task.session_ended").map(payload => payload.reason)).toEqual(["interrupted"]);
		expect(ofTask("t-launching", "sandbox.stopped").map(payload => payload.reason)).toEqual(["stopped"]);
		expect(state("t-launching")).toEqual({ state: "closed", outcome: "not_done", reason: "interrupted" });
	});

	// Gates and verification (decision 0007 §4, build step 3).

	const HEAD_1 = "1".repeat(40);
	const HEAD_2 = "2".repeat(40);
	const PR = "https://example.invalid/pull/1";
	const checkRun = (name: string, conclusion: string | null, id = 1): CheckRun => ({ id, name, status: conclusion === null ? "in_progress" : "completed", conclusion });
	const passingChecks = (head: string): void => void checks.set(head, [checkRun("secret-scan", "success"), checkRun("checks", "success", 2)]);
	/** A doer that submits the next of `heads` each session. */
	const submitting =
		(...heads: string[]) =>
		async (spec: TaskSpec): Promise<void> => {
			const head = heads.shift();
			if (head !== undefined) record("change.submitted", spec.taskId, { commit: head, pull_request: PR }, spec.laneId);
		};
	/** A verifier that records a verdict: `values` for the criteria, `gate` for the independent-verifier gate, each reason marked with `mark`. */
	const judging =
		(values: readonly string[], gate: string, mark: string) =>
		async (spec: TaskSpec): Promise<void> => {
			const tool = spec.verifier?.tools.find(candidate => candidate.name === "submit_verdict");
			if (tool === undefined) throw new Error("no submit_verdict");
			await tool.run(
				{
					criteria: values.map((value, index) => ({ criterion: index + 1, value, reasons: `${mark} criterion ${index + 1}`, evidence: `${mark} evidence ${index + 1}` })),
					gates: [{ gate: "independent-verifier", value: gate, reasons: `${mark} gate`, evidence: `${mark} gate evidence` }],
				},
				new AbortController().signal,
			);
		};
	/** Passes over the queue, letting the gate waits poll, until `done` holds. */
	async function until(o: Orchestrator, done: () => boolean): Promise<void> {
		for (let tries = 0; tries < 300 && !done(); tries += 1) {
			o.pass();
			// The gate waits poll on real timers, every `gatePollMs`; a fake clock would stop them.
			await Bun.sleep(2);
		}
		if (!done()) throw new Error("the orchestrator never got there");
	}
	const verifications = (): TaskSpec[] => launches.filter(spec => spec.purpose === "verification");
	const stateOf = (id: string): string | undefined => taskState(log, APPROVERS, id)?.state;
	const doerSessions = (id: string): Record<string, JsonValue>[] => ofTask(id, "task.session_started");
	/** A comment's text outside its verbatim blocks: the control plane's own words. */
	const outsideBlocks = (body: string): string => {
		let rest = body;
		for (const block of verbatimBlocks(body)) rest = rest.replace(block, "");
		return rest;
	};

	test("a failing ci gate keeps a task from being done and starts no verifier; its one rework session is told the gate, and a second failure closes the task", async () => {
		task("t-g");
		agents.set("t-g", submitting(HEAD_1, HEAD_2));
		checks.set(HEAD_1, [checkRun("secret-scan", "success"), checkRun("checks", "failure", 2)]);
		checks.set(HEAD_2, [checkRun("secret-scan", "success"), checkRun("checks", "cancelled", 2)]);
		const o = orchestrator();
		await until(o, () => doerSessions("t-g").length === 2);
		expect(ofTask("t-g", "gate.result").slice(0, 2)).toEqual([
			{ head: HEAD_1, gate: "secret-scan", result: "passed", conclusion: "success" },
			{ head: HEAD_1, gate: "checks", result: "failed", conclusion: "failure" },
		]);
		expect(doerSessions("t-g").map(session => session.purpose)).toEqual(["work", "rework"]);
		const note = sessions.get("t-g")?.prompts[0] ?? "";
		expect(note).toContain("a rework session");
		expect(note).toContain("- checks: failed (failure)");
		expect(note).not.toContain("secret-scan:");
		await until(o, () => stateOf("t-g") === "closed");
		expect(state("t-g")).toEqual({ state: "closed", outcome: "not_done", reason: "gates" });
		// No verifier started, and nothing was ever done.
		expect(verifications()).toEqual([]);
		expect(ofTask("t-g", "verification.started")).toEqual([]);
		expect(ofTask("t-g", "task.verified")).toEqual([]);
	});

	test("records a ci gate whose check run hasn't concluded after the fixed wait as timed_out, which fails the task's gates", async () => {
		task("t-slow");
		agents.set("t-slow", submitting(HEAD_1));
		checks.set(HEAD_1, [checkRun("secret-scan", "success"), checkRun("checks", null, 2)]);
		const o = orchestrator({ gateWaitMs: 60_000 });
		await until(o, () => ofTask("t-slow", "gate.result").length === 1);
		expect(state("t-slow")).toEqual({ state: "gating" });
		clock = new Date(clock.getTime() + 61_000);
		await until(o, () => ofTask("t-slow", "gate.result").length === 2);
		expect(ofTask("t-slow", "gate.result")[1]).toEqual({ head: HEAD_1, gate: "checks", result: "timed_out", conclusion: null });
		await until(o, () => doerSessions("t-slow").length === 2);
		expect(doerSessions("t-slow")[1]?.purpose).toBe("rework");
		expect(verifications()).toEqual([]);
	});

	test("a failing verdict keeps a task from being done; after its rework, a passing verdict on the current head makes it done, each comment showing its reasons only in verbatim blocks and listing every earlier verdict", async () => {
		task("t-v");
		agents.set("t-v", submitting(HEAD_1, HEAD_2));
		passingChecks(HEAD_1);
		passingChecks(HEAD_2);
		agents.set("t-v--v1", judging(["not_met"], "failed", "FIRST-REASON"));
		agents.set("t-v--v2", judging(["met"], "passed", "SECOND-REASON"));
		const o = orchestrator();
		await until(o, () => ofTask("t-v", "verification.ended").length === 1);
		expect(ofTask("t-v", "verification.verdict")[0]?.outcome).toBe("fail");
		expect(ofTask("t-v", "task.verified")).toEqual([]);
		expect(state("t-v")).toEqual({ state: "verifying" });
		await until(o, () => stateOf("t-v") === "done");

		// The verifier was started by the orchestrator, on another model, under its own id, with its own budget and minutes.
		const model = verifierModel(verifierPolicy, "some-model");
		expect(verifications().map(spec => [spec.taskId, spec.laneId, spec.model, spec.budget, spec.minutes, spec.verifier?.task, spec.verifier?.head, spec.verifier?.tools.map(tool => tool.name)])).toEqual([
			["t-v--v1", "lane-0002", model, verifierPolicy.budget, verifierPolicy.sessionMinutes, "t-v", HEAD_1, ["run", "submit_verdict"]],
			["t-v--v2", "lane-0002", model, verifierPolicy.budget, verifierPolicy.sessionMinutes, "t-v", HEAD_2, ["run", "submit_verdict"]],
		]);
		expect(ofTask("t-v", "verification.started").map(payload => [payload.verification, payload.session, payload.head, payload.model])).toEqual([
			[1, "t-v--v1", HEAD_1, model],
			[2, "t-v--v2", HEAD_2, model],
		]);
		// The rework session's note gives the verifier's reasons, labelled as the verifier's.
		expect(doerSessions("t-v").map(session => session.purpose)).toEqual(["work", "rework"]);
		const rework = sessions.get("t-v")?.prompts[0] ?? "";
		expect(rework).toContain("What follows is the verifier's");
		expect(verbatimBlocks(rework)).toContain("FIRST-REASON criterion 1");

		// The second verifier got the first verdict, with its reasons.
		const second = sessions.get("t-v--v2")?.prompts[0] ?? "";
		expect(second).toContain(`Verification 1, on ${HEAD_1}: fail (https://example.invalid/comment/1).`);
		expect(verbatimBlocks(second)).toContain("FIRST-REASON criterion 1");

		// Each comment shows the reasons only in verbatim blocks, and lists every earlier verdict.
		expect(comments.map(comment => comment.pullRequest)).toEqual([PR, PR]);
		for (const [index, comment] of comments.entries()) {
			const mark = index === 0 ? "FIRST-REASON" : "SECOND-REASON";
			expect(verbatimBlocks(comment.body)).toEqual([`${mark} criterion 1`, `${mark} evidence 1`, `${mark} gate`, `${mark} gate evidence`]);
			expect(outsideBlocks(comment.body)).not.toContain(mark);
		}
		expect(comments[0]?.body).toContain("#### Earlier verdicts on this task\n\nNone.");
		expect(comments[1]?.body).toContain(`- Verification 1, on \`${HEAD_1}\`: fail, https://example.invalid/comment/1`);
		const verdicts = ofTask("t-v", "verification.verdict");
		expect(verdicts.map(verdict => [verdict.head, verdict.criteria, verdict.gates, verdict.outcome, verdict.comment, verdict.earlier])).toEqual([
			[HEAD_1, ["not_met"], [{ gate: "independent-verifier", value: "failed" }], "fail", "https://example.invalid/comment/1", []],
			[HEAD_2, ["met"], [{ gate: "independent-verifier", value: "passed" }], "pass", "https://example.invalid/comment/2", [{ verification: 1, outcome: "fail", head: HEAD_1, comment: "https://example.invalid/comment/1" }]],
		]);
		expect(verdicts.every(verdict => typeof verdict.reasons_sha256 === "string" && /^[0-9a-f]{64}$/.test(verdict.reasons_sha256))).toBe(true);
		// The verdict's words stay out of the log.
		expect(JSON.stringify([...log.read()].map(event => event.payload))).not.toMatch(/FIRST-REASON|SECOND-REASON/);
		expect(ofTask("t-v", "task.verified")).toEqual([{ head: HEAD_2, verification: 2 }]);
		expect(ofTask("t-v", "verification.ended").map(payload => payload.reason)).toEqual(["verdict", "verdict"]);
		// Done holds only for the head verified.
		record("change.pushed", "t-v", { branch: "sf/t-v", commit: "3".repeat(40) });
		expect(state("t-v")).toEqual({ state: "submitted" });
	});

	test("gives the verifier only the task, the output, the evidence and earlier verdicts, on the first model in tasks/verifier.toml that differs from the doer's", async () => {
		const [first, second] = verifierPolicy.models;
		task("t-m", "lane-0002", undefined, 10, first);
		agents.set("t-m", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const o = orchestrator();
		await until(o, () => verifications().length === 1);
		await until(o, () => (sessions.get("t-m--v1")?.prompts.length ?? 0) === 1);
		expect(verifications()[0]?.model).toBe(second);
		const prompt = sessions.get("t-m--v1")?.prompts[0] ?? "";
		expect(prompt).toStartWith(verifierPolicy.instructions.trimEnd());
		expect(prompt).toContain("## Acceptance criteria\n\n1. it is done");
		expect(prompt).toContain("Do it.");
		expect(prompt).toContain(`/workspace is the repository ${REPO}, on the branch sf/t-m, at ${HEAD_1}`);
		expect(prompt).toContain(`main is at refs/sf/main, ${"d".repeat(40)}`);
		expect(prompt).toContain("they are claims to check, not evidence");
		expect(verbatimBlocks(prompt)).toEqual(["Add the docs", "PR-BODY-MARKER: the docs say how to run a task."]);
		expect(prompt).toContain("- secret-scan: passed (success)\n- checks: passed (success)");
		expect(prompt).toContain(`- independent-verifier (L-0020): ${taxonomy.gates.get("independent-verifier")?.description}`);
		expect(prompt).toContain("None: this is the task's first verdict.");
		// Nothing of the doer's session: not its prompt, and no tool of its.
		expect(prompt).not.toContain(sessions.get("t-m")?.prompts[0] ?? "unreachable");
		expect(prompt).not.toContain("You are working on one task in a sandbox");
		expect(verifications()[0]?.verifier?.tools.map(tool => tool.name)).toEqual(["run", "submit_verdict"]);
	});

	test("a not_checkable criterion closes the task, criteria; a verifier's second failing verdict, after the rework, closes it, verdict", async () => {
		task("t-nc");
		task("t-ff", "lane-0003");
		agents.set("t-nc", submitting(HEAD_1));
		agents.set("t-ff", submitting(HEAD_1, HEAD_2));
		passingChecks(HEAD_1);
		passingChecks(HEAD_2);
		agents.set("t-nc--v1", judging(["not_checkable"], "passed", "NC"));
		agents.set("t-ff--v1", judging(["not_met"], "passed", "F1"));
		agents.set("t-ff--v2", judging(["met"], "failed", "F2"));
		const o = orchestrator();
		await until(o, () => ["t-nc", "t-ff"].every(id => stateOf(id) === "closed"));
		expect(ofTask("t-nc", "verification.verdict").map(verdict => verdict.outcome)).toEqual(["criteria"]);
		expect(state("t-nc")).toEqual({ state: "closed", outcome: "not_done", reason: "criteria" });
		expect(doerSessions("t-nc").map(session => session.purpose)).toEqual(["work"]);
		expect(ofTask("t-ff", "verification.verdict").map(verdict => verdict.outcome)).toEqual(["fail", "fail"]);
		expect(doerSessions("t-ff").map(session => session.purpose)).toEqual(["work", "rework"]);
		expect(state("t-ff")).toEqual({ state: "closed", outcome: "not_done", reason: "verdict" });
		expect(ofTask("t-ff", "task.verified")).toEqual([]);
	});

	test("holds a verification its lane's budget can't fund, at the verifier's cap, and starts none", async () => {
		// The doer's $2 fits the lane's $4; the verifier's cap doesn't.
		expect(verifierPolicy.budget.nanoUsd).toBeGreaterThan(4 * NANO);
		task("t-poor");
		agents.set("t-poor", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 4 * NANO, tokens: LARGE.tokens } } }) });
		await until(o, () => ofTask("t-poor", "task.held").length === 1);
		expect(ofTask("t-poor", "task.held")).toEqual([{ code: "lane_budget" }]);
		expect(state("t-poor")).toEqual({ state: "held", code: "lane_budget" });
		o.pass();
		expect(verifications()).toEqual([]);
		expect(ofTask("t-poor", "verification.started")).toEqual([]);
		expect([...log.read()].filter(event => event.type === "interruption.pending").map(event => isRecord(event.payload) && event.payload.category)).toEqual(["budget_hold"]);
	});

	test("a halt during a verification holds it; after the lift it starts again, as a new verifier session on the same head", async () => {
		task("t-h");
		agents.set("t-h", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const o = orchestrator();
		await until(o, () => sessions.has("t-h--v1"));
		record("halt.raised", undefined, { scope: "lane:lane-0002", reason: "test" }, undefined, "@approver");
		sessions.get("t-h--v1")?.exit("halted");
		await until(o, () => ofTask("t-h", "verification.ended").length === 1);
		expect(ofTask("t-h", "verification.ended").map(payload => payload.reason)).toEqual(["halted"]);
		expect(state("t-h")).toEqual({ state: "held", code: "halted" });
		o.pass();
		await settle();
		expect(verifications().map(spec => spec.taskId)).toEqual(["t-h--v1"]);
		record("halt.lifted", undefined, { scope: "lane:lane-0002" }, undefined, "@approver");
		await until(o, () => verifications().length === 2);
		expect(verifications().map(spec => [spec.taskId, spec.verifier?.head])).toEqual([
			["t-h--v1", HEAD_1],
			["t-h--v2", HEAD_1],
		]);
		expect(state("t-h")).toEqual({ state: "verifying" });
		// The task was never closed, nor done.
		expect(ofTask("t-h", "task.closed")).toEqual([]);
	});

	test("a halt holds a gate wait, and the gates are read again after the lift", async () => {
		task("t-gh");
		agents.set("t-gh", submitting(HEAD_1));
		checks.set(HEAD_1, [checkRun("secret-scan", "success")]);
		const o = orchestrator();
		await until(o, () => ofTask("t-gh", "gate.result").length === 1);
		record("halt.raised", undefined, { scope: "lane:lane-0002", reason: "test" }, undefined, "@approver");
		await until(o, () => ofTask("t-gh", "task.held").length === 1);
		expect(state("t-gh")).toEqual({ state: "held", code: "halted" });
		passingChecks(HEAD_1);
		o.pass();
		await Bun.sleep(20);
		expect(ofTask("t-gh", "gate.result")).toHaveLength(1);
		record("halt.lifted", undefined, { scope: "lane:lane-0002" }, undefined, "@approver");
		await until(o, () => verifications().length === 1);
		expect(ofTask("t-gh", "gate.result").map(result => result.gate)).toEqual(["secret-scan", "secret-scan", "checks"]);
	});

	test("closes a task whose verifier ends twice without a verdict, after one follow-up", async () => {
		task("t-silent");
		agents.set("t-silent", submitting(HEAD_1));
		agents.set("t-silent--v1", "idle");
		passingChecks(HEAD_1);
		const o = orchestrator();
		await until(o, () => stateOf("t-silent") === "closed");
		expect(sessions.get("t-silent--v1")?.prompts.filter(prompt => prompt === VERIFIER_FOLLOW_UP)).toHaveLength(1);
		expect(ofTask("t-silent", "verification.ended").map(payload => payload.reason)).toEqual(["no_verdict"]);
		expect(state("t-silent")).toEqual({ state: "closed", outcome: "not_done", reason: "verifier_no_verdict" });
	});

	test("restarts after a crash: a lost verification's sandboxes, and every run's by its id's prefix, are removed and recorded stopped, and it starts again on the same head", async () => {
		task("t-lost");
		record("task.session_started", "t-lost", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("change.submitted", "t-lost", { commit: HEAD_1, pull_request: PR });
		record("task.session_ended", "t-lost", { role: "doer", session: 1, reason: "submitted", pull_request: PR, minutes: 1, follow_ups: 0 });
		record("gate.result", "t-lost", { head: HEAD_1, gate: "secret-scan", result: "passed", conclusion: "success" });
		record("verification.started", "t-lost", { verification: 1, session: "t-lost--v1", head: HEAD_1, model: "m" });
		record("sandbox.started", "t-lost--v1", {});
		record("sandbox.started", "t-lost--v1--r1", {});
		clock = new Date(clock.getTime() + 120_000);
		const o = orchestrator();
		await o.recover();
		// The runs' by prefix: a run's gateway and networks exist before its `sandbox.started` is recorded.
		expect(removed).toEqual(["t-lost--v1", "t-lost--v1--r*"]);
		expect(ofTask("t-lost--v1", "sandbox.stopped")).toEqual([{ reason: "lost", exit_code: null, wall_ms: 120_000 }]);
		expect(ofTask("t-lost--v1--r1", "sandbox.stopped")).toEqual([{ reason: "lost", exit_code: null, wall_ms: 120_000 }]);
		expect(ofTask("t-lost", "verification.ended")).toEqual([{ verification: 1, session: "t-lost--v1", reason: "lost", minutes: 0, run_minutes: 0, runs: 0 }]);
		// A retry waits a minute after the loss, as a doer session's does.
		o.pass();
		await settle();
		expect(verifications()).toEqual([]);
		clock = new Date(clock.getTime() + 61_000);
		await until(o, () => verifications().length === 1);
		expect(verifications().map(spec => [spec.taskId, spec.verifier?.head])).toEqual([["t-lost--v2", HEAD_1]]);
	});

	test("a retry of a rework session whose launch failed is told what failed, and still counts as the rework", async () => {
		task("t-rr");
		agents.set("t-rr", submitting(HEAD_1));
		passingChecks(HEAD_1);
		// The verifier fails the head; the rework's launch then fails once.
		agents.set("t-rr--v1", async spec => {
			await judging(["not_met"], "failed", "RR-REASON")(spec);
			failing.set("t-rr", undefined);
		});
		const o = orchestrator();
		await until(o, () => ofTask("t-rr", "task.session_ended").length === 2);
		expect(ofTask("t-rr", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "failed"]);
		failing.delete("t-rr");
		clock = new Date(clock.getTime() + 61_000);
		await until(o, () => doerSessions("t-rr").length === 3 && (sessions.get("t-rr")?.prompts.length ?? 0) > 0);
		expect(doerSessions("t-rr").map(session => session.purpose)).toEqual(["work", "rework", "retry"]);
		const note = sessions.get("t-rr")?.prompts[0] ?? "";
		expect(note).toContain("a retry session");
		expect(note).toContain("What follows is the verifier's");
		expect(verbatimBlocks(note)).toContain("RR-REASON criterion 1");
		expect(note).toContain("This session retries the task's only rework session");
	});

	test("ends a gate wait whose gates can't be worked out once the wait has passed, as a timed-out gate, and starts the rework", async () => {
		task("t-gl");
		agents.set("t-gl", submitting(HEAD_1));
		let asked = 0;
		const o = orchestrator({
			gatesOf: () => {
				asked += 1;
				return Promise.reject(new Error("sf/t-gl is gone"));
			},
			gateWaitMs: 60_000,
		});
		// Asked again and again within the wait, with nothing recorded.
		await until(o, () => asked >= 5);
		expect(ofTask("t-gl", "gate.result")).toEqual([]);
		clock = new Date(clock.getTime() + 61_000);
		await until(o, () => ofTask("t-gl", "gate.result").length === 1);
		expect(ofTask("t-gl", "gate.result")).toEqual([{ head: HEAD_1, gate: GATE_LIST, result: "timed_out", conclusion: null }]);
		await until(o, () => doerSessions("t-gl").length === 2);
		expect(doerSessions("t-gl")[1]?.purpose).toBe("rework");
		await until(o, () => (sessions.get("t-gl")?.prompts.length ?? 0) > 0);
		expect(sessions.get("t-gl")?.prompts[0]).toContain(`- ${GATE_LIST}: timed_out`);
		expect(verifications()).toEqual([]);
	});

	test("counts a running verifier's cap against its lane's budget: a task that fits only without it is held", async () => {
		const cap = verifierPolicy.budget.nanoUsd;
		task("t-cap");
		agents.set("t-cap", submitting(HEAD_1));
		passingChecks(HEAD_1);
		// The lane funds the verifier's cap and a dollar more: not the next task's $2 while the verifier runs.
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: cap + NANO, tokens: LARGE.tokens } } }) });
		await until(o, () => sessions.has("t-cap--v1"));
		task("t-next");
		o.pass();
		await settle();
		expect(ofTask("t-next", "task.held")).toEqual([{ code: "lane_budget" }]);
		expect(doerSessions("t-next")).toEqual([]);
	});

	test("holds a verification the factory's budget can't fund, at the verifier's cap, and starts none", async () => {
		expect(verifierPolicy.budget.nanoUsd).toBeGreaterThan(4 * NANO);
		task("t-fpoor");
		agents.set("t-fpoor", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const o = orchestrator({ factory: { budget: { nanoUsd: 4 * NANO, tokens: LARGE.tokens }, window: OPEN } });
		await until(o, () => ofTask("t-fpoor", "task.held").length === 1);
		expect(ofTask("t-fpoor", "task.held")).toEqual([{ code: "factory_budget" }]);
		o.pass();
		expect(verifications()).toEqual([]);
		expect(ofTask("t-fpoor", "verification.started")).toEqual([]);
	});

	test("stops a run under way when its verification ends", async () => {
		task("t-run");
		agents.set("t-run", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const signals: AbortSignal[] = [];
		const stopped: RunResult = { exitCode: null, timedOut: false, stopped: "aborted", output: "", outputBytes: 0, cut: false, wallMs: 0, cleanedUp: true };
		// The verifier starts a run, doesn't wait for it, and records its verdict.
		agents.set("t-run--v1", async spec => {
			const run = spec.verifier?.tools.find(tool => tool.name === "run");
			if (run === undefined) throw new Error("no run");
			void run.run({ command: "sleep 1000" }, new AbortController().signal).catch(() => {});
			await judging(["met"], "passed", "RUN")(spec);
		});
		const o = orchestrator({
			runSandbox: spec => {
				if (spec.signal === undefined) throw new Error("a run without a signal");
				signals.push(spec.signal);
				const signal = spec.signal;
				const { promise, resolve } = Promise.withResolvers<RunResult>();
				signal.addEventListener("abort", () => resolve(stopped), { once: true });
				return promise;
			},
		});
		await until(o, () => ofTask("t-run", "verification.ended").length === 1);
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(true);
	});

	// A pull request's merge or close, read whatever its task is doing (decision 0007 §5).

	test("reads a task's pull request before its next step: one closed since its session submitted closes the task, closed, and its gates are never read", async () => {
		task("t-gone");
		agents.set("t-gone", submitting(HEAD_1));
		passingChecks(HEAD_1);
		// An approver closes the pull request, and no watch has read it since.
		pullStates.set(PR, { state: "closed" });
		const o = orchestrator();
		await until(o, () => stateOf("t-gone") === "closed");
		expect(ofTask("t-gone", "change.closed")).toEqual([{ pull_request: PR }]);
		expect(ofTask("t-gone", "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: PR }]);
		for (let tries = 0; tries < 10; tries += 1) {
			o.pass();
			await Bun.sleep(2);
		}
		expect([checkReads, verifications(), stateReads]).toEqual([[], [], [PR]]);
	});

	test("asks GitHub for a task's pull request before its next step again only after a minute when it can't answer, rather than over and over", async () => {
		task("t-outage");
		record("task.session_started", "t-outage", { role: "doer", session: 1, purpose: "work", minutes: 10 });
		record("change.submitted", "t-outage", { commit: HEAD_1, pull_request: PR });
		record("task.session_ended", "t-outage", { role: "doer", session: 1, reason: "submitted", pull_request: PR, minutes: 1, follow_ups: 0 });
		unreadable = true;
		const hour = 60 * 60_000;
		const o = orchestrator({ pollMs: hour, mainPollMs: 60_000, approvalsMs: hour, imagesMs: hour });
		const running = o.run();
		// The watch's read and the one before the task's gate wait fail. Nothing asks again, however many turns the event loop takes.
		for (let turn = 0; turn < 1000 && stateReads.length < 2; turn += 1) await settle();
		for (let turn = 0; turn < 50; turn += 1) await settle();
		o.pass();
		for (let turn = 0; turn < 5; turn += 1) await settle();
		expect([stateReads.length, checkReads]).toEqual([2, []]);
		// A minute on, GitHub answers: the read is made again, and the gate wait starts.
		unreadable = false;
		clock = new Date(START.getTime() + 60_000);
		o.pass();
		for (let turn = 0; turn < 1000 && checkReads.length === 0; turn += 1) await settle();
		expect(checkReads).not.toEqual([]);
		expect(stateReads).toHaveLength(3);
		o.interrupt();
		await running;
	});

	test("reads the pull request again after each step: one closed while a rework session ran, which failed, gets no retry", async () => {
		task("t-retry-gone");
		let runs = 0;
		// The work session submits a head whose gates fail; the rework session hangs until its sandbox exits.
		agents.set("t-retry-gone", async spec => {
			runs += 1;
			if (runs > 1) await new Promise<never>(() => {});
			record("change.submitted", spec.taskId, { commit: HEAD_1, pull_request: PR }, spec.laneId);
		});
		checks.set(HEAD_1, [checkRun("secret-scan", "success"), checkRun("checks", "failure", 2)]);
		const o = orchestrator();
		await until(o, () => sessions.get("t-retry-gone")?.spec.purpose === "rework");
		pullStates.set(PR, { state: "closed" });
		await end("t-retry-gone");
		// Past the retry's delay.
		clock = new Date(START.getTime() + 10 * 60_000);
		await until(o, () => stateOf("t-retry-gone") === "closed");
		expect(ofTask("t-retry-gone", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "failed"]);
		expect(ofTask("t-retry-gone", "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: PR }]);
		expect(doerSessions("t-retry-gone")).toHaveLength(2);
	});

	test("reads the pull request again after a gate wait or a verification: one closed during either starts neither a rework nor another verification", async () => {
		task("t-gates-gone");
		agents.set("t-gates-gone", submitting(HEAD_1));
		task("t-check-gone", "lane-0003");
		agents.set("t-check-gone", async spec => void record("change.submitted", spec.taskId, { commit: HEAD_2, pull_request: `${PR}0` }, spec.laneId));
		passingChecks(HEAD_2);
		const o = orchestrator();
		// t-gates-gone's gates haven't concluded; t-check-gone's verifier runs, and hangs.
		await until(o, () => checkReads.includes(HEAD_1) && sessions.has("t-check-gone--v1"));
		pullStates.set(PR, { state: "closed" });
		pullStates.set(`${PR}0`, { state: "closed" });
		// A gate fails, which would start a rework; the verifier's sandbox exits, which would start another verification after the delay.
		checks.set(HEAD_1, [checkRun("secret-scan", "success"), checkRun("checks", "failure", 2)]);
		await end("t-check-gone--v1");
		clock = new Date(START.getTime() + 10 * 60_000);
		await until(o, () => stateOf("t-gates-gone") === "closed" && stateOf("t-check-gone") === "closed");
		expect([doerSessions("t-gates-gone").length, doerSessions("t-check-gone").length, verifications().map(spec => spec.taskId)]).toEqual([1, 1, ["t-check-gone--v1"]]);
		expect(ofTask("t-check-gone", "verification.ended").map(payload => payload.reason)).toEqual(["failed"]);
		for (const [id, pr] of [
			["t-gates-gone", PR],
			["t-check-gone", `${PR}0`],
		] as const) {
			expect(ofTask(id, "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: pr }]);
		}
	});

	test("records a pull request closed while its task's gates are read, whose reads began before the wait, once, and ends the wait", async () => {
		task("t-race");
		agents.set("t-race", submitting(HEAD_1));
		const o = orchestrator();
		await until(o, () => stateOf("t-race") === "submitted");
		// GitHub is slow to answer two watches' reads; meanwhile the task's gate wait starts.
		const answer = Promise.withResolvers<void>();
		slowState = answer.promise;
		const watching = [o.watch(), o.watch()];
		slowState = undefined;
		await until(o, () => checkReads.length > 0);
		pullStates.set(PR, { state: "closed" });
		answer.resolve();
		await Promise.all(watching);
		expect(state("t-race")).toEqual({ state: "closed", outcome: "not_done", reason: "closed" });
		expect([ofTask("t-race", "change.closed"), ofTask("t-race", "task.closed")]).toEqual([[{ pull_request: PR }], [{ outcome: "not_done", reason: "closed", pull_request: PR }]]);
		// The gate wait polls the check runs on real timers, every millisecond: once ended, it reads them no more.
		await Bun.sleep(20);
		const reads = checkReads.length;
		await Bun.sleep(20);
		expect(checkReads).toHaveLength(reads);
		expect(ofTask("t-race", "gate.result")).toEqual([]);
	});

	test("stops a task's verifier once its pull request is merged, and closes the task, merged", async () => {
		task("t-judged");
		agents.set("t-judged", submitting(HEAD_1));
		passingChecks(HEAD_1);
		const o = orchestrator();
		await until(o, () => sessions.has("t-judged--v1"));
		pullStates.set(PR, { state: "merged", mergeCommit: null });
		await o.watch();
		expect(state("t-judged")).toEqual({ state: "closed", outcome: "merged" });
		await until(o, () => ofTask("t-judged", "verification.ended").length === 1);
		expect(ofTask("t-judged", "verification.ended")[0]?.reason).toBe("closed");
		expect(ofTask("t-judged", "verification.verdict")).toEqual([]);
	});

	// Branch sync (decision 0007 §5, build step 4; decision 0003 step 4), on a real repository.

	/** These tests run real git, which a loaded CI runner can slow well past the default five seconds. */
	const GIT_TIMEOUT_MS = 30_000;
	/** The task repository's remote, and main's first commit, which the tasks start from. */
	let remote: string;
	let first: string;
	/** How often the control plane opened its clone: for `watch()`'s fetch of main, and for each catch-up with no session. */
	let clones = 0;
	const prOf = (id: string): string => `https://example.invalid/pull/${id}`;
	const headOf = (id: string): string => sh(remote, ["rev-parse", `refs/heads/sf/${id}`]);
	/** Gives the control plane a clone of a real remote, and the push a submission and a catch-up make. Call before making the orchestrator. */
	function withRepository(): void {
		({ remote, main: first } = seedRemote(dir));
		clones = 0;
		const clone = join(dir, "clone.git");
		plane = {
			...plane,
			clone: () => {
				clones += 1;
				return ControlClone.open(clone, remote);
			},
			publisher: {
				async push(target, commit, branch) {
					await target.run(["push", "--quiet", target.remote, `${commit}:refs/heads/${branch}`]);
				},
				pullRequest: unused,
				endedPullRequest: unused,
			},
		};
	}
	/** Records a docs task on the repository, from main's first commit. */
	function repoTask(id: string, minutes = 10): void {
		const budget = { money_usd: 2, tokens: 2_000_000 };
		record("task.recorded", id, { repo: REPO, kind: "docs", base: first, model: "some-model", budget, deadline_minutes: minutes, acceptance: ["it is done"], instructions: "Do it.\n" }, "lane-0002", "@approver");
	}
	/** A clone of the remote, on the task's branch if it was pushed, else on main's first commit. */
	function checkout(id: string): string {
		const work = mkdtempSync(join(dir, "work-"));
		sh(dir, ["clone", "--quiet", remote, work]);
		const pushed = sh(remote, ["branch", "--list", `sf/${id}`]) !== "";
		sh(work, ["checkout", "--quiet", "-B", "task", pushed ? `origin/sf/${id}` : first]);
		return work;
	}
	/** Writes `files` in `work`, commits them, and pushes the commit to `branch`; returns it. */
	function commitAndPush(work: string, files: Readonly<Record<string, string>>, branch: string): string {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(work, path)), { recursive: true });
			writeFileSync(join(work, path), content);
		}
		sh(work, ["add", "--all"]);
		sh(work, ["commit", "--quiet", "-m", "a change"]);
		sh(work, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
		return sh(work, ["rev-parse", "HEAD"]);
	}
	/** Moves main on the remote, as another task's merged pull request would. */
	function moveMain(files: Readonly<Record<string, string>>): string {
		const work = mkdtempSync(join(dir, "main-"));
		sh(dir, ["clone", "--quiet", remote, work]);
		return commitAndPush(work, files, "main");
	}
	/**
	 * A doer that commits `files` on the task's branch, pushes them and submits them to the
	 * task's pull request. Its head's gates pass, or, with `pending`, GitHub reports none of
	 * its check runs yet.
	 */
	const pushing =
		(files: Readonly<Record<string, string>>, pending = false) =>
		async (spec: TaskSpec): Promise<void> => {
			const head = commitAndPush(checkout(spec.taskId), files, `sf/${spec.taskId}`);
			if (!pending) passingChecks(head);
			record("change.submitted", spec.taskId, { branch: `sf/${spec.taskId}`, commit: head, pull_request: prOf(spec.taskId) }, spec.laneId);
		};
	/** A conflict session's doer: merges main into the branch, resolves the conflict with `files`, and submits to the same pull request. */
	const resolving =
		(files: Readonly<Record<string, string>>) =>
		async (spec: TaskSpec): Promise<void> => {
			const work = checkout(spec.taskId);
			// It conflicts: the merge stops for the resolution.
			const identity = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com" };
			const merge = Bun.spawnSync(["git", "-C", work, "merge", "--quiet", "origin/main"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...identity }, stdout: "ignore", stderr: "ignore" });
			if (merge.exitCode !== 1) throw new Error(`the merge didn't stop for a conflict: exit ${merge.exitCode}`);
			const head = commitAndPush(work, files, `sf/${spec.taskId}`);
			passingChecks(head);
			record("change.submitted", spec.taskId, { branch: `sf/${spec.taskId}`, commit: head, pull_request: prOf(spec.taskId) }, spec.laneId);
		};
	/**
	 * Passes over the queue until `done` holds. Catch-ups run real git in subprocesses, and
	 * the gate waits poll on real timers, so the wait is real time: a fake clock would stop them.
	 */
	async function eventually(o: Orchestrator, done: () => boolean): Promise<void> {
		for (let tries = 0; tries < 2000 && !done(); tries += 1) {
			o.pass();
			await Bun.sleep(5);
		}
		if (!done()) throw new Error("the orchestrator never got there");
	}
	/** Passes over the queue for 200 milliseconds of real time, which a catch-up on this small repository needs, for what mustn't happen to have its chance. */
	async function passes(o: Orchestrator): Promise<void> {
		for (let tries = 0; tries < 40; tries += 1) {
			o.pass();
			await Bun.sleep(5);
		}
	}
	/** Runs a task until it is done: `agent` submits, its gates pass, and its first verifier passes it. Returns the head verified. */
	async function finish(o: Orchestrator, id: string, agent: Agent): Promise<string> {
		agents.set(id, agent);
		agents.set(`${id}--v1`, judging(["met"], "passed", "PASS"));
		await eventually(o, () => stateOf(id) === "done");
		return headOf(id);
	}

	test("a task branch behind main is caught up with no session running; a clean catch-up of a verified head keeps the task done once its ci gates pass again, along a chain of catch-ups", async () => {
		withRepository();
		repoTask("t-behind");
		const o = orchestrator();
		const head = await finish(o, "t-behind", pushing({ "docs/behind.md": "The task's page.\n" }));
		const theirs = moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await eventually(o, () => ofTask("t-behind", "change.synced").length === 1);
		const merge = headOf("t-behind");
		expect(ofTask("t-behind", "change.synced")).toEqual([{ branch: "sf/t-behind", commit: merge, main: theirs, head }]);
		// The control plane's merge of main into the verified head, with no session: only the work session and its verifier ever launched.
		expect(sh(remote, ["rev-list", "--parents", "-n", "1", merge]).split(" ")).toEqual([merge, head, theirs]);
		expect(launches.map(spec => spec.taskId)).toEqual(["t-behind", "t-behind--v1"]);
		// The merge awaits its gates; once they pass on it, the task is done again, on the first verdict.
		expect(stateOf("t-behind")).toBe("submitted");
		passingChecks(merge);
		await eventually(o, () => stateOf("t-behind") === "done");
		expect(ofTask("t-behind", "gate.result").filter(result => result.head === merge).map(result => [result.gate, result.result])).toEqual([
			["secret-scan", "passed"],
			["checks", "passed"],
		]);
		expect(ofTask("t-behind", "task.verified")).toEqual([
			{ head, verification: 1 },
			{ head: merge, verification: 1 },
		]);
		// main moves again: the catch-up of the merge carries the verdict on.
		const again = moveMain({ "docs/third.md": "A third page.\n" });
		await o.watch();
		await eventually(o, () => ofTask("t-behind", "change.synced").length === 2);
		const second = headOf("t-behind");
		expect(ofTask("t-behind", "change.synced")[1]).toEqual({ branch: "sf/t-behind", commit: second, main: again, head: merge });
		passingChecks(second);
		await eventually(o, () => ofTask("t-behind", "task.verified").length === 3);
		expect(ofTask("t-behind", "task.verified")[2]).toEqual({ head: second, verification: 1 });
		expect(stateOf("t-behind")).toBe("done");
		expect(verifications()).toHaveLength(1);
		expect(launches.map(spec => spec.taskId)).toEqual(["t-behind", "t-behind--v1"]);
	}, GIT_TIMEOUT_MS);

	test("a catch-up waits while the task is gating or verifying, and runs after the verdict", async () => {
		withRepository();
		repoTask("t-wait");
		agents.set("t-wait", pushing({ "docs/wait.md": "The task's page.\n" }, true));
		const verdict = Promise.withResolvers<void>();
		agents.set("t-wait--v1", async spec => {
			await verdict.promise;
			await judging(["met"], "passed", "LATE")(spec);
		});
		const o = orchestrator();
		// Its gates are read, and none has concluded yet.
		await eventually(o, () => checkReads.length > 0);
		const head = headOf("t-wait");
		expect(stateOf("t-wait")).toBe("submitted");
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await passes(o);
		expect([ofTask("t-wait", "change.synced"), headOf("t-wait")]).toEqual([[], head]);
		// One has concluded: the task is gating, and the catch-up still waits.
		checks.set(head, [checkRun("secret-scan", "success"), checkRun("checks", null, 2)]);
		await eventually(o, () => stateOf("t-wait") === "gating");
		await passes(o);
		expect([ofTask("t-wait", "change.synced"), headOf("t-wait")]).toEqual([[], head]);
		// A restarted orchestrator finds the task gating, before it reads its gates again: the catch-up waits there too.
		o.interrupt();
		await settle();
		const restarted = orchestrator();
		await restarted.watch();
		await passes(restarted);
		expect([ofTask("t-wait", "change.synced"), headOf("t-wait")]).toEqual([[], head]);
		// Its gates pass: the verifier starts on the same head, and the catch-up still waits.
		passingChecks(head);
		await eventually(restarted, () => sessions.has("t-wait--v1"));
		await restarted.watch();
		await passes(restarted);
		expect(stateOf("t-wait")).toBe("verifying");
		expect([ofTask("t-wait", "change.synced"), headOf("t-wait")]).toEqual([[], head]);
		verdict.resolve();
		await eventually(restarted, () => ofTask("t-wait", "change.synced").length === 1);
		const seq = (type: string): number => [...log.readTask("t-wait")].find(event => event.type === type)?.seq ?? 0;
		expect(seq("verification.verdict")).toBeLessThan(seq("task.verified"));
		expect(seq("task.verified")).toBeLessThan(seq("change.synced"));
		expect(ofTask("t-wait", "change.synced")[0]?.head).toBe(head);
		passingChecks(headOf("t-wait"));
		await eventually(restarted, () => stateOf("t-wait") === "done");
	}, GIT_TIMEOUT_MS);

	test("a catch-up waits while a verification its lane can't fund is held", async () => {
		withRepository();
		repoTask("t-held");
		agents.set("t-held", pushing({ "docs/held.md": "The task's page.\n" }));
		const o = orchestrator({ lanes: lanes({ "lane-0002": { budget: { nanoUsd: 4 * NANO, tokens: LARGE.tokens } } }) });
		await eventually(o, () => ofTask("t-held", "task.held").length === 1);
		expect(state("t-held")).toEqual({ state: "held", code: "lane_budget" });
		const head = headOf("t-held");
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await passes(o);
		expect([ofTask("t-held", "change.synced"), headOf("t-held")]).toEqual([[], head]);
	}, GIT_TIMEOUT_MS);

	test("a catch-up that failed is tried again once a minute has passed", async () => {
		withRepository();
		repoTask("t-retry");
		// The remote refuses the catch-up's first push.
		let refused = 0;
		const { push } = plane.publisher;
		plane = {
			...plane,
			publisher: {
				...plane.publisher,
				async push(target, commit, branch) {
					if (refused === 0) {
						refused += 1;
						throw new Error("the remote refused the push");
					}
					await push(target, commit, branch);
				},
			},
		};
		const o = orchestrator();
		const head = await finish(o, "t-retry", pushing({ "docs/retry.md": "The task's page.\n" }));
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await eventually(o, () => refused === 1);
		await passes(o);
		expect([ofTask("t-retry", "change.synced"), headOf("t-retry")]).toEqual([[], head]);
		clock = new Date(clock.getTime() + 61_000);
		await eventually(o, () => ofTask("t-retry", "change.synced").length === 1);
		expect(ofTask("t-retry", "change.synced")[0]?.head).toBe(head);
	}, GIT_TIMEOUT_MS);

	test("a conflict session whose submission still lacks main is caught up through the running session, and its task gets another conflict session", async () => {
		withRepository();
		repoTask("t-again");
		const o = orchestrator();
		await finish(o, "t-again", pushing({ "docs/again.md": "The task's line.\n" }));
		const theirs = moveMain({ "docs/again.md": "Main's line.\n" });
		// The conflict session submits a change that doesn't merge main, and keeps running.
		const stays = Promise.withResolvers<void>();
		agents.set("t-again", async spec => {
			await pushing({ "docs/again.md": "The task's line, again.\n" })(spec);
			await stays.promise;
		});
		await o.watch();
		await eventually(o, () => ofTask("t-again", "change.conflicted").length === 2);
		const second = headOf("t-again");
		expect(sessionCatchUps).toEqual(["t-again"]);
		expect(ofTask("t-again", "change.conflicted")[1]).toEqual({ branch: "sf/t-again", head: second, main: theirs, reason: "conflict" });
		expect(stateOf("t-again")).toBe("working");
		// It ends, submitted: its task gets another conflict session, and isn't closed.
		agents.set("t-again", "hang");
		stays.resolve();
		await eventually(o, () => doerSessions("t-again").length === 3);
		expect(doerSessions("t-again").map(session => session.purpose)).toEqual(["work", "conflict", "conflict"]);
		expect(ofTask("t-again", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "submitted"]);
		expect(ofTask("t-again", "task.closed")).toEqual([]);
	}, GIT_TIMEOUT_MS);

	test("tries no catch-up while a halt covers the task, and catches it up once the halt is lifted", async () => {
		withRepository();
		repoTask("t-halted");
		const o = orchestrator();
		const head = await finish(o, "t-halted", pushing({ "docs/halted.md": "The task's page.\n" }));
		record("halt.raised", undefined, { scope: "lane:lane-0002", reason: "test" }, undefined, "@approver");
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		const opened = clones;
		await passes(o);
		// Not even started: a catch-up with no session would open the clone.
		expect([clones, ofTask("t-halted", "change.synced"), headOf("t-halted")]).toEqual([opened, [], head]);
		record("halt.lifted", undefined, { scope: "lane:lane-0002" }, undefined, "@approver");
		await eventually(o, () => ofTask("t-halted", "change.synced").length === 1);
	}, GIT_TIMEOUT_MS);

	test("a catch-up waits while the task's session is being launched, then goes through it", async () => {
		withRepository();
		repoTask("t-launch");
		const gate = Promise.withResolvers<void>();
		let held = false;
		const o = orchestrator({
			launch: async spec => {
				// The conflict session's launch takes a while.
				if (spec.purpose === "conflict") {
					held = true;
					await gate.promise;
				}
				launches.push(spec);
				const session = fake(spec);
				sessions.set(spec.taskId, session);
				return session;
			},
		});
		const head = await finish(o, "t-launch", pushing({ "docs/launch.md": "The task's line.\n" }));
		agents.set("t-launch", "hang");
		moveMain({ "docs/launch.md": "Main's line.\n" });
		await o.watch();
		await eventually(o, () => held);
		// main moves again while the launch is under way.
		const again = moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await passes(o);
		expect([ofTask("t-launch", "change.conflicted").length, ofTask("t-launch", "change.synced"), sessionCatchUps]).toEqual([1, [], []]);
		// Launched: the catch-up goes through the session, and finds the head conflicted with the new main.
		gate.resolve();
		await eventually(o, () => ofTask("t-launch", "change.conflicted").length === 2);
		expect(sessionCatchUps).toEqual(["t-launch"]);
		expect(ofTask("t-launch", "change.conflicted")[1]).toEqual({ branch: "sf/t-launch", head, main: again, reason: "conflict" });
	}, GIT_TIMEOUT_MS);

	test("a conflicted branch gets a conflict session, from the branch head, which merges main and submits to the same pull request; the agent's resolution needs a new verdict", async () => {
		withRepository();
		repoTask("t-c");
		const o = orchestrator();
		const head = await finish(o, "t-c", pushing({ "docs/shared.md": "The task's line.\n" }));
		const theirs = moveMain({ "docs/shared.md": "Main's line.\n" });
		agents.set("t-c", resolving({ "docs/shared.md": "The task's line, after main's.\n" }));
		agents.set("t-c--v2", judging(["met"], "passed", "RESOLVED"));
		await o.watch();
		await eventually(o, () => doerSessions("t-c").length === 2);
		expect(ofTask("t-c", "change.conflicted")).toEqual([{ branch: "sf/t-c", head, main: theirs, reason: "conflict" }]);
		expect(ofTask("t-c", "change.synced")).toEqual([]);
		// A new session of the same task, which the launcher fills from the branch's head, with main at refs/sf/main.
		expect(doerSessions("t-c")[1]).toEqual({ role: "doer", session: 2, purpose: "conflict", minutes: 10 });
		expect(launches.filter(spec => spec.taskId === "t-c").map(spec => [spec.purpose, spec.base])).toEqual([
			["work", first],
			["conflict", first],
		]);
		await eventually(o, () => ofTask("t-c", "task.verified").length === 2);
		const note = sessions.get("t-c")?.prompts[0] ?? "";
		expect(note).toContain("This is session 2 of the task, a conflict session. The task's branch conflicts with main.");
		expect(note).toContain(`main has moved to ${theirs}, and the control plane couldn't bring this task's branch, at ${head}, up to date with it: merging main into it conflicts.`);
		expect(note).toContain("Call update_from_main");
		expect(note).toContain("call submit_work");
		// Its merge contains main, and went to the same branch and pull request.
		const resolved = headOf("t-c");
		expect(() => sh(remote, ["merge-base", "--is-ancestor", theirs, resolved])).not.toThrow();
		expect(ofTask("t-c", "change.submitted").map(payload => [payload.branch, payload.pull_request])).toEqual([
			["sf/t-c", prOf("t-c")],
			["sf/t-c", prOf("t-c")],
		]);
		// The agent's resolution was gated and verified again: a verdict doesn't carry to an agent's commit.
		expect(verifications().map(spec => [spec.taskId, spec.verifier?.head])).toEqual([
			["t-c--v1", head],
			["t-c--v2", resolved],
		]);
		expect(ofTask("t-c", "task.verified")).toEqual([
			{ head, verification: 1 },
			{ head: resolved, verification: 2 },
		]);
		expect(stateOf("t-c")).toBe("done");
	}, GIT_TIMEOUT_MS);

	test("a conflicted branch with no minutes or budget left closes instead; a not-done task's pull request gets the closing comment, stays open, and is no longer caught up", async () => {
		withRepository();
		repoTask("t-late");
		const o = orchestrator();
		// Its first session uses all ten of its minutes.
		const late = await finish(o, "t-late", async spec => {
			await pushing({ "docs/late.md": "The task's line.\n" })(spec);
			clock = new Date(clock.getTime() + 10 * 60_000);
		});
		repoTask("t-broke");
		const broke = await finish(o, "t-broke", pushing({ "docs/broke.md": "The task's line.\n" }));
		// Its budget is spent.
		record("model.reserved", "t-broke", { reservation: "r-broke", reserved_nano_usd: 2 * NANO, reserved_tokens: 1 });
		// A task still open, whose branch main's moves don't conflict with.
		repoTask("t-open");
		await finish(o, "t-open", pushing({ "docs/open.md": "The task's line.\n" }));
		moveMain({ "docs/late.md": "Main's line.\n", "docs/broke.md": "Main's line.\n" });
		await o.watch();
		await eventually(o, () => stateOf("t-late") === "closed" && stateOf("t-broke") === "closed");
		// The open task is caught up cleanly, and done again once its gates pass on the merge.
		await eventually(o, () => ofTask("t-open", "change.synced").length === 1);
		passingChecks(headOf("t-open"));
		await eventually(o, () => stateOf("t-open") === "done");
		expect(ofTask("t-late", "change.conflicted")).toHaveLength(1);
		expect(ofTask("t-late", "task.closed")).toEqual([{ outcome: "not_done", reason: "deadline", pull_request: prOf("t-late") }]);
		expect(ofTask("t-broke", "task.closed")).toEqual([{ outcome: "not_done", reason: "budget", pull_request: prOf("t-broke") }]);
		// No conflict session started.
		expect([doerSessions("t-late").length, doerSessions("t-broke").length]).toEqual([1, 1]);
		// Each pull request gets the closing comment, once.
		await eventually(o, () => ofTask("t-late", "change.commented").length === 1 && ofTask("t-broke", "change.commented").length === 1);
		for (const [id, reason] of [
			["t-late", "deadline"],
			["t-broke", "budget"],
		] as const) {
			const closing = comments.filter(comment => comment.pullRequest === prOf(id) && comment.body === closingComment(id, reason));
			expect(closing).toHaveLength(1);
			expect(ofTask(id, "change.commented")).toEqual([{ pull_request: prOf(id), comment: closing[0]?.url ?? "", comment_id: closing[0]?.id ?? 0 }]);
		}
		expect(closingComment("t-late", "deadline")).toContain("This pull request stays open");
		// Nothing closes the pull requests, whose state is still read; main moves on cleanly, and the open task's branch is caught up, but neither of theirs.
		moveMain({ "docs/fourth.md": "A fourth page.\n" });
		await o.watch();
		await eventually(o, () => ofTask("t-open", "change.synced").length === 2);
		await o.watch();
		await passes(o);
		expect([headOf("t-late"), headOf("t-broke")]).toEqual([late, broke]);
		for (const id of ["t-late", "t-broke"]) {
			expect(ofTask(id, "change.synced")).toEqual([]);
			expect(ofTask(id, "change.conflicted")).toHaveLength(1);
			expect(ofTask(id, "change.closed")).toEqual([]);
			expect(ofTask(id, "change.commented")).toHaveLength(1);
			expect(stateReads.filter(read => read === prOf(id)).length).toBeGreaterThanOrEqual(2);
		}
	}, GIT_TIMEOUT_MS);

	test("a merged or closed pull request is recorded, and catch-ups stop", async () => {
		withRepository();
		const o = orchestrator();
		repoTask("t-merged");
		const merged = await finish(o, "t-merged", pushing({ "docs/merged.md": "Merged.\n" }));
		repoTask("t-closed");
		const closed = await finish(o, "t-closed", pushing({ "docs/closed.md": "Closed.\n" }));
		// A task closed not done, whose pull request an approver merges anyway.
		repoTask("t-gave-up");
		agents.set("t-gave-up", pushing({ "docs/gave-up.md": "Gave up.\n" }));
		agents.set("t-gave-up--v1", judging(["not_checkable"], "passed", "NC"));
		await eventually(o, () => stateOf("t-gave-up") === "closed" && ofTask("t-gave-up", "change.commented").length === 1);
		const squash = "f".repeat(40);
		pullStates.set(prOf("t-merged"), { state: "merged", mergeCommit: squash });
		pullStates.set(prOf("t-closed"), { state: "closed" });
		pullStates.set(prOf("t-gave-up"), { state: "merged", mergeCommit: squash });
		await o.watch();
		expect(ofTask("t-merged", "change.merged")).toEqual([{ pull_request: prOf("t-merged"), merge_commit: squash }]);
		expect(ofTask("t-merged", "task.closed")).toEqual([{ outcome: "merged" }]);
		expect(state("t-merged")).toEqual({ state: "closed", outcome: "merged" });
		expect(ofTask("t-closed", "change.closed")).toEqual([{ pull_request: prOf("t-closed") }]);
		expect(ofTask("t-closed", "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: prOf("t-closed") }]);
		expect(state("t-closed")).toEqual({ state: "closed", outcome: "not_done", reason: "closed" });
		// A closed pull request gets no closing comment.
		expect(ofTask("t-closed", "change.commented")).toEqual([]);
		// The merge of a task already closed is recorded; the task stays closed as it was.
		expect(ofTask("t-gave-up", "change.merged")).toEqual([{ pull_request: prOf("t-gave-up"), merge_commit: squash }]);
		expect(ofTask("t-gave-up", "task.closed")).toEqual([{ outcome: "not_done", reason: "criteria", pull_request: prOf("t-gave-up") }]);
		expect(state("t-gave-up")).toEqual({ state: "closed", outcome: "not_done", reason: "criteria" });
		// Catch-ups stop, and so do the reads.
		const reads = stateReads.length;
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		await passes(o);
		expect([headOf("t-merged"), headOf("t-closed")]).toEqual([merged, closed]);
		for (const id of ["t-merged", "t-closed", "t-gave-up"]) expect(ofTask(id, "change.synced")).toEqual([]);
		expect(stateReads).toHaveLength(reads);
	}, GIT_TIMEOUT_MS);

	test("a pull request merged while its task's conflict session runs is recorded at once: the task closes, merged, and the session is stopped", async () => {
		withRepository();
		repoTask("t-busy");
		const o = orchestrator();
		await finish(o, "t-busy", pushing({ "docs/busy.md": "Busy.\n" }));
		// A conflict session runs, and hangs.
		agents.set("t-busy", "hang");
		moveMain({ "docs/busy.md": "Main's line.\n" });
		await o.watch();
		await eventually(o, () => sessions.get("t-busy")?.spec.purpose === "conflict");
		pullStates.set(prOf("t-busy"), { state: "merged", mergeCommit: null });
		await o.watch();
		expect(ofTask("t-busy", "change.merged")).toEqual([{ pull_request: prOf("t-busy"), merge_commit: null }]);
		expect(state("t-busy")).toEqual({ state: "closed", outcome: "merged" });
		await eventually(o, () => ofTask("t-busy", "task.session_ended").length === 2);
		expect(ofTask("t-busy", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "closed"]);
		await passes(o);
		expect(doerSessions("t-busy")).toHaveLength(2);
		expect(ofTask("t-busy", "task.closed")).toEqual([{ outcome: "merged" }]);
	}, GIT_TIMEOUT_MS);

	test("a pull request closed during a conflict session whose resolution was refused closes the task, closed, with no second pull request, gates or verification", async () => {
		withRepository();
		repoTask("t-probe");
		const o = orchestrator();
		await finish(o, "t-probe", pushing({ "docs/probe.md": "The task's line.\n" }));
		moveMain({ "docs/probe.md": "Main's line.\n" });
		// An approver closes the pull request while the conflict session works; submit_work refuses its resolution, and its turns end without a submission.
		agents.set("t-probe", async spec => {
			pullStates.set(prOf(spec.taskId), { state: "closed" });
			record("change.refused", spec.taskId, { code: "pull_request_ended" }, spec.laneId);
		});
		await o.watch();
		await eventually(o, () => stateOf("t-probe") === "closed");
		expect(ofTask("t-probe", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "no_submission"]);
		expect(ofTask("t-probe", "change.closed")).toEqual([{ pull_request: prOf("t-probe") }]);
		expect(ofTask("t-probe", "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: prOf("t-probe") }]);
		await o.watch();
		await passes(o);
		expect([ofTask("t-probe", "change.submitted").length, doerSessions("t-probe").length, verifications().length]).toEqual([1, 2, 1]);
		expect(comments.filter(comment => comment.body.startsWith("The factory closed task"))).toEqual([]);
	}, GIT_TIMEOUT_MS);

	test("a catch-up that finds main moved again since the watch runs once, not again until the next watch, and the task's conflict session starts", async () => {
		withRepository();
		repoTask("t-moved");
		const o = orchestrator();
		const head = await finish(o, "t-moved", pushing({ "docs/moved.md": "The task's line.\n" }));
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		// main moves again, in a way that conflicts with the branch, before the catch-up fetches it.
		const theirs = moveMain({ "docs/moved.md": "Main's line.\n" });
		const opened = clones;
		agents.set("t-moved", "hang");
		await eventually(o, () => doerSessions("t-moved").length === 2);
		await passes(o);
		// One catch-up, with no session, opened the clone; none went through the conflict session.
		expect([clones - opened, sessionCatchUps]).toEqual([1, []]);
		expect(ofTask("t-moved", "change.conflicted")).toEqual([{ branch: "sf/t-moved", head, main: theirs, reason: "conflict" }]);
		expect(doerSessions("t-moved")[1]?.purpose).toBe("conflict");
	}, GIT_TIMEOUT_MS);

	test("reads the pull request again after a catch-up: one closed while it ran starts no retry of the task's conflict session", async () => {
		withRepository();
		repoTask("t-caught");
		const o = orchestrator();
		await finish(o, "t-caught", pushing({ "docs/caught.md": "The task's line.\n" }));
		moveMain({ "docs/caught.md": "Main's line.\n" });
		agents.set("t-caught", "hang");
		await o.watch();
		await eventually(o, () => sessions.get("t-caught")?.spec.purpose === "conflict");
		// The conflict session fails; its retry waits out its delay, its pull request read open.
		await end("t-caught");
		const reads = stateReads.length;
		await eventually(o, () => stateReads.length > reads);
		await settle();
		// main moves again; the watch reads the pull request open, and an approver closes it before the catch-up.
		moveMain({ "docs/other.md": "Another task's page.\n" });
		await o.watch();
		pullStates.set(prOf("t-caught"), { state: "closed" });
		await eventually(o, () => ofTask("t-caught", "change.conflicted").length === 2);
		clock = new Date(clock.getTime() + 10 * 60_000);
		await eventually(o, () => stateOf("t-caught") === "closed");
		expect(ofTask("t-caught", "task.session_ended").map(payload => payload.reason)).toEqual(["submitted", "failed"]);
		expect(ofTask("t-caught", "task.closed")).toEqual([{ outcome: "not_done", reason: "closed", pull_request: prOf("t-caught") }]);
	}, GIT_TIMEOUT_MS);

	test("fetches no main for a repository whose only open pull requests are closed tasks', and still reads them", async () => {
		withRepository();
		repoTask("t-only");
		agents.set("t-only", pushing({ "docs/only.md": "Only.\n" }));
		agents.set("t-only--v1", judging(["not_checkable"], "passed", "NC"));
		const o = orchestrator();
		await eventually(o, () => stateOf("t-only") === "closed");
		const [opened, reads] = [clones, stateReads.length];
		await o.watch();
		expect([clones - opened, stateReads.length - reads]).toEqual([0, 1]);
	}, GIT_TIMEOUT_MS);

	test("posts no closing comment GitHub refused once the pull request has been merged or closed", async () => {
		withRepository();
		repoTask("t-ended");
		agents.set("t-ended", pushing({ "docs/ended.md": "Ended.\n" }));
		agents.set("t-ended--v1", judging(["not_checkable"], "passed", "NC"));
		refusedClosings = 1;
		const o = orchestrator();
		await eventually(o, () => stateOf("t-ended") === "closed" && refusedClosings === 0);
		await settle();
		pullStates.set(prOf("t-ended"), { state: "closed" });
		await o.watch();
		await o.watch();
		expect(ofTask("t-ended", "change.closed")).toEqual([{ pull_request: prOf("t-ended") }]);
		expect(comments.filter(comment => comment.body === closingComment("t-ended", "criteria"))).toEqual([]);
		expect(ofTask("t-ended", "change.commented")).toEqual([]);
	}, GIT_TIMEOUT_MS);

	test("posts a closing comment GitHub refused at the next watch, once", async () => {
		withRepository();
		repoTask("t-refused");
		agents.set("t-refused", pushing({ "docs/refused.md": "Refused.\n" }));
		agents.set("t-refused--v1", judging(["not_checkable"], "passed", "NC"));
		// The verdict's comment is posted; the closing comment is refused once.
		refusedClosings = 1;
		const o = orchestrator();
		await eventually(o, () => stateOf("t-refused") === "closed" && refusedClosings === 0);
		await settle();
		expect(ofTask("t-refused", "change.commented")).toEqual([]);
		await o.watch();
		await o.watch();
		const closing = comments.filter(comment => comment.body === closingComment("t-refused", "criteria"));
		expect(closing.map(comment => comment.pullRequest)).toEqual([prOf("t-refused")]);
		expect(ofTask("t-refused", "change.commented")).toEqual([{ pull_request: prOf("t-refused"), comment: closing[0]?.url ?? "", comment_id: closing[0]?.id ?? 0 }]);
	}, GIT_TIMEOUT_MS);
});
