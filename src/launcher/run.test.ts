import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncChannel } from "../approvals/channel";
import { FakeIssues } from "../approvals/fake-issues";
import { ControlClone } from "../changes/clone";
import type { Publisher } from "../changes/publish";
import { betterleaks, type Scanner } from "../changes/scan";
import { EventLog, type LoggedEvent } from "../event-log/event-log";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import { loadLaneCharters, type LaneCharter } from "../model-proxy/budgets";
import { loadPricePolicy, type Amount } from "../model-proxy/policy";
import { ModelProxy } from "../model-proxy/proxy";
import { loadTaxonomy, type Taxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import type { ControlPlane } from "./launcher";
import type { ScanSummary } from "./rescan";
import {
	FOLLOW_UP,
	RunError,
	TaskFileError,
	TaskRefused,
	checkTask,
	keyCheckFailure,
	lockRuns,
	parseTaskFile,
	runTask,
	summary,
	taskPrompt,
	type CheckOptions,
	type RunOptions,
	type RunResult,
} from "./run";

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the run tests in CI");

const LARGE = { nanoUsd: 1_000_000_000_000, tokens: 1_000_000_000 };
const REPO = "tsontario/straight-facts";

let taxonomy: Taxonomy;
let lanes: ReadonlyMap<string, LaneCharter>;
let models: ReadonlySet<string>;
/** The first model in the real price policy, so no model id is written into source (L-0018). */
let model: string;
let scanner: Scanner;

beforeAll(async () => {
	taxonomy = await loadTaxonomy();
	// The real charters: lane-0002 is open, lane-0001 closed.
	lanes = await loadLaneCharters();
	const policy = await loadPricePolicy();
	models = new Set(policy.models.keys());
	model = [...models][0] ?? "";
	scanner = await betterleaks();
});

/** A task file's text: a valid docs task, with `fields` replacing or adding top-level keys, `[budget]` last. */
function taskToml(fields: Readonly<Record<string, unknown>> = {}, budget = { money_usd: 2, tokens: 2_000_000 }): string {
	const all: Record<string, unknown> = {
		id: "t-docs-0001",
		lane: "lane-0002",
		kind: "docs",
		base: "main",
		model,
		deadline_minutes: 10,
		acceptance: ["docs/hand-run.md exists and says how to run a task by hand"],
		instructions: "Write docs/hand-run.md.\n",
		...fields,
	};
	const lines = Object.entries(all)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
	return `${lines.join("\n")}\n[budget]\nmoney_usd = ${budget.money_usd}\ntokens = ${budget.tokens}\n`;
}

/** Plain git, for building the tests' own repositories. */
function sh(dir: string, args: string[]): string {
	const identity = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com" };
	const result = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...identity } });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

interface Seeded {
	readonly remote: string;
	/** main's one commit. */
	readonly main: string;
	/** A commit only on the branch `side`. */
	readonly side: string;
}

/** A bare repository whose `main` has one commit, and a commit pushed only to `side`. */
function seedRemote(root: string): Seeded {
	const seed = join(root, "seed");
	mkdirSync(seed, { recursive: true });
	sh(seed, ["init", "--quiet", "--initial-branch=main"]);
	writeFileSync(join(seed, "README.md"), "a repository\n");
	sh(seed, ["add", "--all"]);
	sh(seed, ["commit", "--quiet", "-m", "first"]);
	const main = sh(seed, ["rev-parse", "HEAD"]);
	const remote = join(root, "remote.git");
	sh(root, ["clone", "--quiet", "--bare", seed, remote]);
	sh(seed, ["commit", "--quiet", "--allow-empty", "-m", "not on main"]);
	const side = sh(seed, ["rev-parse", "HEAD"]);
	sh(seed, ["push", "--quiet", remote, "HEAD:refs/heads/side"]);
	return { remote, main, side };
}

const ofTask = (log: EventLog, taskId: string): LoggedEvent[] => [...log.read()].filter(event => event.task === taskId);
const payloads = (log: EventLog, type: string, taskId: string): unknown[] => ofTask(log, taskId).filter(event => event.type === type).map(event => event.payload);

describe("a task file", () => {
	test("is read into the task it states", () => {
		const task = parseTaskFile(taskToml({ acceptance: ["one", "two"], instructions: "Do it.\nCarefully.\n" }));
		expect({ ...task, source: "" }).toEqual({
			id: "t-docs-0001",
			lane: "lane-0002",
			kind: "docs",
			base: "main",
			model,
			deadlineMinutes: 10,
			budget: { moneyUsd: 2, tokens: 2_000_000 },
			acceptance: ["one", "two"],
			instructions: "Do it.\nCarefully.\n",
			source: "",
		});
		// No criteria is the run's refusal to make (L-0019 §1), not a malformed file.
		expect(parseTaskFile(taskToml({ acceptance: undefined })).acceptance).toEqual([]);
	});

	test("is refused, with every problem at once, if it is malformed or has keys of its own", () => {
		const problems = (text: string): readonly string[] => {
			const error = (() => {
				try {
					parseTaskFile(text);
				} catch (caught) {
					return caught;
				}
			})();
			expect(error).toBeInstanceOf(TaskFileError);
			return (error as TaskFileError).problems;
		};
		expect(problems(taskToml({ priority: 1, id: "T 1", base: "HEAD~1", deadline_minutes: 0, acceptance: ["ok", " "] }))).toEqual([
			"unknown key: priority",
			'id must be lowercase letters, digits and hyphens, at most 63: "T 1"',
			'base must be "main" or a full commit id: "HEAD~1"',
			"deadline_minutes must be a whole number of minutes from 1 to 34560",
			"acceptance must be a list of non-empty strings",
		]);
		// Keys after [budget] belong to it, in TOML: said so, not taken as the task's.
		const late = `${taskToml({ instructions: undefined })}instructions = "Do it."\nretries = 2\n`;
		expect(problems(late)).toEqual(["instructions must be a non-empty string", "instructions is inside [budget]: put [budget] after every other key", "unknown key: budget.retries"]);
		expect(problems(taskToml().replace("money_usd = 2\n", "money_usd = -1\n"))).toEqual(["budget.money_usd must be a positive number of US dollars"]);
		expect(problems("id = ")[0]).toStartWith("TOML Parse error");
	});

	test("becomes one prompt: the fixed preamble, the instructions, and the criteria numbered, verbatim", () => {
		const task = parseTaskFile(taskToml({ acceptance: ["first `thing`", "second"], instructions: "Do it.\n" }));
		const prompt = taskPrompt(task, REPO, "a".repeat(40));
		expect(prompt).toStartWith(`You are working on one task in a sandbox. /workspace is the repository ${REPO}, on the branch sf/t-docs-0001, at commit ${"a".repeat(40)} of its main branch.`);
		expect(prompt).toContain("call submit_work with a title and a body");
		expect(prompt).toContain("request_approval is your only route to anything reserved");
		expect(prompt).toEndWith("## Instructions\n\nDo it.\n\n## Acceptance criteria\n\n1. first `thing`\n2. second");
	});
});

describe("a failed key check", () => {
	test("sends the operator to the keychain only when Anthropic refuses the key", () => {
		for (const status of [401, 403] as const) expect(keyCheckFailure(status, "m")).toContain("keychain item straight-facts/anthropic");
		// Anthropic overloaded, rate-limiting or failing says nothing about the key.
		for (const status of [404, 429, 500, 529, "unreachable"] as const) expect(keyCheckFailure(status, "m")).not.toContain("keychain");
		expect(keyCheckFailure(404, "claude-x")).toContain("model claude-x");
	});
});

describe("checking a task before anything runs", () => {
	let dir: string;
	let log: EventLog;
	let launches: number;
	let seeded: Seeded;
	let plane: ControlPlane;
	let checks: CheckOptions;
	let runs: RunOptions;
	/** Called where a launch would begin to read the rescan report; by default, nothing. */
	let onLaunch: () => void;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-run-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		launches = 0;
		onLaunch = () => {};
		seeded = seedRemote(dir);
		/** Anything past the run's own steps: reaching it is a launch, which fails here. */
		const launched = (): never => {
			launches += 1;
			throw new Error("launched");
		};
		plane = {
			log,
			approvers: new Set(["@approver"]),
			haltDir: join(dir, "halt"),
			proxy: { registerTask: launched, unregisterTask: launched, raiseTaskBudget: launched },
			proxyUrl: "http://host.docker.internal:1",
			images: { sandbox: "ghcr.io/x/sandbox@sha256:aa", gateway: "ghcr.io/x/gateway@sha256:bb" },
			rescanReport: async () => {
				onLaunch();
				return launched();
			},
			clone: () => ControlClone.open(join(dir, "clone.git"), seeded.remote),
			publisher: { push: launched, pullRequest: launched },
			scanner,
			approvals: { open: launched, commentsSince: launched, comment: launched, issue: launched, reply: launched, close: launched },
		};
		checks = { by: "@approver", repo: REPO, taxonomy, lanes, models };
		runs = { workspaces: join(dir, "workspaces") };
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Checks a task, and runs it if it passes. */
	const checkAndRun = async (fields: Readonly<Record<string, unknown>> = {}, options: RunOptions = runs): Promise<RunResult> =>
		runTask(plane, await checkTask(plane, parseTaskFile(taskToml(fields)), checks), options);

	test("refuses each task the laws or the record forbid, recording only the refusal, and launching nothing", async () => {
		// A secret, put together here so this file holds none.
		const secret = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
		const cases: [string, Readonly<Record<string, unknown>>, () => void][] = [
			["no_criteria", { acceptance: [] }, () => {}],
			["no_criteria", { acceptance: undefined }, () => {}],
			["undeclared_kind", { kind: "anything" }, () => {}],
			// A closed lane's charter, and no charter at all.
			["no_lane", { lane: "lane-0001" }, () => {}],
			["no_lane", { lane: "lane-9999" }, () => {}],
			["unknown_model", { model: "no-such-model" }, () => {}],
			["secret", { instructions: `Use ${secret} to publish.` }, () => {}],
			["base_not_on_main", { base: seeded.side }, () => {}],
			["base_not_on_main", { base: "b".repeat(40) }, () => {}],
			["halted", {}, () => log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0002", reason: "test" } })],
		];
		for (const [code, fields, before] of cases) {
			before();
			const seen = [...log.read()].length;
			const refused = await checkAndRun(fields).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(TaskRefused);
			expect((refused as TaskRefused).code).toBe(code as TaskRefused["code"]);
			const added = [...log.read()].slice(seen);
			expect(added.map(event => [event.type, event.actor, event.task, event.payload])).toEqual([["task.refused", "control-plane", "t-docs-0001", { code }]]);
		}
		expect(launches).toBe(0);
	});

	test("lets a task through without recording anything, so its id stays free until the run records it", async () => {
		const checked = await checkTask(plane, parseTaskFile(taskToml()), checks);
		expect([checked.base, checked.kind.name, checked.by, checked.repo]).toEqual([seeded.main, "docs", "@approver", REPO]);
		expect([...log.read()]).toEqual([]);
		// Say the keychain refused the model proxy here: the same task passes again.
		await checkTask(plane, parseTaskFile(taskToml()), checks);
		expect([...log.read()]).toEqual([]);
	});

	test("refuses a task id recorded before, whoever recorded it, but not one only refused before", async () => {
		const reused = "t-reused";
		log.append({ type: "task.recorded", actor: "@approver", task: reused, lane: "lane-0002", payload: {} });
		const refused = await checkAndRun({ id: reused }).catch((error: unknown) => error);
		expect((refused as TaskRefused).code).toBe("reused_id");
		// Refused before for another reason: its id is still free, and the run gets as far as launching.
		await checkAndRun({ id: "t-fresh", kind: "anything" }).catch(() => {});
		const ran = await checkAndRun({ id: "t-fresh" });
		expect(launches).toBe(1);
		expect(ran.reason).toBe("failed");
		expect(payloads(log, "task.recorded", "t-fresh")).toHaveLength(1);
		expect(payloads(log, "task.run_ended", "t-fresh")).toEqual([{ reason: "failed", pull_request: null, follow_ups: 0 }]);
	});

	test("refuses, recording only the refusal, a task whose id another run recorded after the task was checked", async () => {
		const checked = await checkTask(plane, parseTaskFile(taskToml()), checks);
		log.append({ type: "task.recorded", actor: "@approver", task: "t-docs-0001", lane: "lane-0002", payload: {} });
		const seen = [...log.read()].length;
		const refused = await runTask(plane, checked, runs).catch((error: unknown) => error);
		expect((refused as TaskRefused).code).toBe("reused_id");
		expect([...log.read()].slice(seen).map(event => [event.type, event.payload])).toEqual([["task.refused", { code: "reused_id" }]]);
		expect(launches).toBe(0);
	});

	test("lets one run hold the machine-wide lock at a time, whatever its task, and frees it on release", () => {
		const locks = join(dir, "runs");
		const path = join(locks, "active.lock");
		const release = lockRuns(locks, "t-docs-0001");
		for (const other of ["t-docs-0001", "t-other"]) {
			const held = (() => {
				try {
					lockRuns(locks, other);
				} catch (caught) {
					return caught;
				}
			})();
			expect(held).toBeInstanceOf(RunError);
			expect((held as RunError).message).toBe(`another run, of task t-docs-0001, holds ${path}; if no run is going, remove that file`);
		}
		// The refused attempts left the first lock as it was, and made no per-task lock.
		expect(readdirSync(locks)).toEqual(["active.lock"]);
		release();
		lockRuns(locks, "t-other")();
		expect(readdirSync(locks)).toEqual([]);
	});

	test("writes the process id and the task id to the lock file", () => {
		const locks = join(dir, "runs");
		const release = lockRuns(locks, "t-docs-0001");
		expect(readFileSync(join(locks, "active.lock"), "utf8")).toBe(`${process.pid}\nt-docs-0001\n`);
		release();
	});

	test("records nothing for an operator who is not on the roster", async () => {
		for (const by of ["@someone-else", "control-plane"]) {
			const error = await checkTask(plane, parseTaskFile(taskToml()), { ...checks, by }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(RunError);
		}
		expect([...log.read()]).toEqual([]);
		expect(launches).toBe(0);
	});

	test("records nothing for a run interrupted before its task is recorded, and ends one interrupted during its launch as interrupted", async () => {
		const before = new AbortController();
		before.abort();
		expect(await checkAndRun({ id: "t-early" }, { ...runs, signal: before.signal }).catch((error: unknown) => error)).toBeInstanceOf(RunError);
		expect([...log.read()]).toEqual([]);
		expect(launches).toBe(0);

		// Interrupted while the launch is under way: the launch ends (here it fails), and so does the run.
		const during = new AbortController();
		onLaunch = () => during.abort();
		const result = await checkAndRun({ id: "t-during" }, { ...runs, signal: during.signal });
		expect(result.reason).toBe("interrupted");
		expect(summary(result)).toStartWith("task t-during: interrupted\n");
		expect(ofTask(log, "t-during").map(event => event.type)).toEqual(["task.recorded", "task.run_ended"]);
		expect(payloads(log, "task.run_ended", "t-during")).toEqual([{ reason: "interrupted", pull_request: null, follow_ups: 0 }]);
	});
});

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

const COMMIT_DOCS = "cd /workspace && mkdir -p docs && printf 'Run a task by hand with bun src/launcher/run.ts.\\n' > docs/hand-run.md && git add -A && git commit -qm 'Add docs/hand-run.md'";
const SUBMISSION = { title: "Add docs/hand-run.md", body: "Says how to run a task by hand." };

/** An agent that commits the docs and submits them once `start` matches what it is told; it says `rest` otherwise. */
function committer(start: (text: string) => boolean): (turn: Turn) => Block {
	return turn => {
		if (turn.result?.tool === "bash") return { type: "tool_use", name: "submit_work", input: SUBMISSION };
		if (turn.result?.tool === "submit_work") return { type: "text", text: turn.result.isError ? "Refused." : "Submitted." };
		if (turn.text !== undefined && start(turn.text)) return { type: "tool_use", name: "bash", input: { command: COMMIT_DOCS } };
		return { type: "text", text: "Nothing to do." };
	};
}

describe.skipIf(!dockerAvailable)("a task run by hand through the containment", () => {
	let dir: string | undefined;
	let log: EventLog | undefined;
	let upstream: ReturnType<typeof Bun.serve> | undefined;
	let proxy: ModelProxy | undefined;
	let plane: ControlPlane;
	let checks: CheckOptions;
	let runs: RunOptions;
	let remote: string;
	let main: string;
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
		dir = mkdtempSync(join(tmpdir(), "sf-run-docker-"));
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
		const report: ScanSummary = { scannedAt: new Date().toISOString(), images: (["sandbox", "gateway"] as const).map(image => ({ image, reference: images[image], pinnedAt: new Date().toISOString(), critical: [] })) };
		const publisher: Publisher = {
			async push(target, commit, branch) {
				await target.run(["push", "--quiet", target.remote, `${commit}:refs/heads/${branch}`]);
			},
			pullRequest: async () => `https://example.invalid/pull/${(pullRequests += 1)}`,
		};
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
			clone: repo => ControlClone.open(join(dir ?? tmpdir(), "clones", `${repo}.git`), remote),
			publisher,
			scanner,
			approvals: issues,
		};
		checks = { by: "@approver", repo: REPO, taxonomy, lanes, models };
		runs = { workspaces: join(dir, "workspaces"), pollMs: 200 };
	}, 600_000);

	afterAll(() => {
		proxy?.stop();
		upstream?.stop(true);
		log?.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const events = (taskId: string): LoggedEvent[] => (log ? ofTask(log, taskId) : []);
	const recorded = (type: string, taskId: string): unknown[] => (log ? payloads(log, type, taskId) : []);
	const containers = (taskId: string): string => Bun.spawnSync(["docker", "ps", "-aq", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim();
	/** Checks and runs a docs task, by default with a budget that covers the most a call could cost, which the model proxy reserves before each call. */
	const run = async (taskId: string, budget = { money_usd: 1000, tokens: 1_000_000_000 }, extra: Omit<RunOptions, "workspaces"> = {}): Promise<RunResult> =>
		runTask(plane, await checkTask(plane, parseTaskFile(taskToml({ id: taskId }, budget)), checks), { ...runs, ...extra });
	/** One pass of the approvals channel, as `bun src/approvals/cli.ts watch` makes. */
	const sync = (): Promise<void> =>
		syncChannel({
			log: plane.log,
			approvers: plane.approvers,
			issues,
			halt: { log: plane.log, approvers: plane.approvers, haltDir: plane.haltDir },
			onError: (_, error) => {
				throw error;
			},
		});

	test("records the task, gives the agent its prompt, and ends once the agent has committed and submitted", async () => {
		const taskId = `hand-submit-${process.pid}`;
		script = committer(text => text.includes("## Acceptance criteria"));
		const result = await run(taskId);
		expect(structuredClone(result)).toEqual({ taskId, reason: "submitted", pullRequest: "https://example.invalid/pull/1", followUps: 0, spend: expect.any(Object), refusals: [], endedOverBudget: false });
		expect(result.spend.tokens).toBeGreaterThan(0);
		expect(summary(result)).toStartWith(`task ${taskId}: submitted\npull request: https://example.invalid/pull/1\nspend: $`);

		// The task was recorded, as the operator's, before its sandbox started; the run's end after it stopped.
		const types = events(taskId).map(event => event.type);
		expect(types.indexOf("task.recorded")).toBeLessThan(types.indexOf("sandbox.started"));
		expect(types.indexOf("sandbox.stopped")).toBeLessThan(types.indexOf("task.run_ended"));
		const record = events(taskId).find(event => event.type === "task.recorded");
		expect(record?.actor).toBe("@approver");
		expect(structuredClone(record?.payload)).toEqual({
			repo: REPO,
			kind: "docs",
			base: main,
			model,
			budget: { money_usd: 1000, tokens: 1_000_000_000 },
			deadline: expect.any(String),
			acceptance: ["docs/hand-run.md exists and says how to run a task by hand"],
			instructions: "Write docs/hand-run.md.\n",
		});
		expect(told.some(text => text.includes(`/workspace is the repository ${REPO}, on the branch sf/${taskId}, at commit ${main}`) && text.includes("1. docs/hand-run.md exists"))).toBe(true);
		expect(recorded("task.run_ended", taskId)).toEqual([{ reason: "submitted", pull_request: "https://example.invalid/pull/1", follow_ups: 0 }]);
		expect(recorded("sandbox.stopped", taskId)).toEqual([{ reason: "stopped", exit_code: expect.any(Number), wall_ms: expect.any(Number) }]);
		// The work is on the task's branch, and the session and its sandbox are gone.
		expect(sh(remote, ["show", `refs/heads/sf/${taskId}:docs/hand-run.md`])).toBe("Run a task by hand with bun src/launcher/run.ts.");
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("sends one follow-up when the agent's turn ends without a submission, then ends the run as not submitted", async () => {
		const taskId = `hand-silent-${process.pid}`;
		script = turn => {
			// A submission someone other than the control plane claims for the task, once it is recorded, counts for nothing.
			if (turn.text?.includes("## Acceptance criteria")) {
				plane.log.append({ type: "change.submitted", actor: "@someone", task: taskId, lane: "lane-0002", payload: { pull_request: "https://example.invalid/forged" } });
			}
			return { type: "text", text: "I would rather not." };
		};
		const before = told.length;
		const result = await run(taskId);
		expect(result.reason).toBe("no_submission");
		expect(result.followUps).toBe(1);
		expect(result.pullRequest).toBeUndefined();
		expect(result.endedOverBudget).toBe(false);
		expect(told.slice(before).filter(text => text.includes(FOLLOW_UP))).toHaveLength(1);
		expect(recorded("task.run_ended", taskId)).toEqual([{ reason: "no_submission", pull_request: null, follow_ups: 1 }]);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("waits while the agent's approval request is open, and goes on once the approved action is carried out", async () => {
		const taskId = `hand-approval-${process.pid}`;
		const request = { decision: "Raise the budget?", options: ["Raise it", "Leave it"], recommendation: "Raise it.", evidence: "The task needs it.", action: { kind: "budget_raise", money_usd: 1, tokens: 1000 } };
		const commit = committer(text => text.includes("Approved by @approver"));
		script = turn => {
			if (turn.text?.includes("## Acceptance criteria")) return { type: "tool_use", name: "request_approval", input: request };
			if (turn.result?.tool === "request_approval") return { type: "text", text: "Waiting for the approvers." };
			return commit(turn);
		};
		const before = told.length;
		let settled = false;
		const said: string[] = [];
		const running = run(taskId, undefined, { say: line => said.push(line) }).finally(() => (settled = true));
		for (let waited = 0; recorded("approval.requested", taskId).length === 0; waited += 100) {
			if (waited > 120_000) throw new Error("the agent never asked");
			await Bun.sleep(100);
		}
		// Many polls go by: the request is open, so the run neither ends nor follows up. The run
		// polls a real session on the clock, so this waits on the clock.
		await Bun.sleep(3_000);
		expect(settled).toBe(false);
		expect(told.slice(before).some(text => text.includes(FOLLOW_UP))).toBe(false);

		const [asked] = recorded("approval.requested", taskId);
		const issue = isRecord(asked) ? Number(asked.issue) : 0;
		// Said once, however many polls went by.
		expect(said).toEqual([`run: waiting on approvals issue #${issue} (is \`bun src/approvals/cli.ts watch\` running?)`]);
		const until = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
		issues.add(issue, "@approver", `/approve until ${until}`);
		await sync();
		const result = await running;
		expect([result.reason, result.followUps]).toEqual(["submitted", 0]);
		expect(raises).toEqual([{ task: taskId, add: { nanoUsd: 1_000_000_000, tokens: 1000 } }]);
		expect(recorded("reserved.taken", taskId)).toHaveLength(1);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("stops the session when the run is interrupted, ends the run as interrupted, and leaves no containers", async () => {
		const taskId = `hand-interrupt-${process.pid}`;
		const controller = new AbortController();
		// The agent keeps working; the operator interrupts once it has been given its task.
		script = turn => {
			if (turn.text?.includes("## Acceptance criteria")) controller.abort();
			return { type: "tool_use", name: "bash", input: { command: "sleep 2" } };
		};
		const result = await run(taskId, undefined, { signal: controller.signal });
		expect([result.reason, result.followUps]).toEqual(["interrupted", 0]);
		expect(summary(result)).toStartWith(`task ${taskId}: interrupted\n`);
		expect(recorded("task.run_ended", taskId)).toEqual([{ reason: "interrupted", pull_request: null, follow_ups: 0 }]);
		expect(recorded("sandbox.stopped", taskId)).toEqual([{ reason: "stopped", exit_code: expect.any(Number), wall_ms: expect.any(Number) }]);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("doesn't end the run while the agent is being told of a decision, after its follow-up is spent", async () => {
		const taskId = `hand-refused-${process.pid}`;
		const request = { decision: "Raise the budget?", options: ["Raise it", "Leave it"], recommendation: "Raise it.", evidence: "The task needs it.", action: { kind: "budget_raise", money_usd: 1, tokens: 1000 } };
		const commit = committer(text => text.includes("was refused by @approver"));
		script = async turn => {
			if (turn.text?.includes("## Acceptance criteria")) return { type: "text", text: "Thinking it over." };
			if (turn.text?.includes(FOLLOW_UP)) return { type: "tool_use", name: "request_approval", input: request };
			if (turn.result?.tool === "request_approval") {
				// The approver refuses while the agent's turn is ending: the request is decided, so
				// nothing is open, and the follow-up is spent. The agent must still hear of it.
				issues.add(Number(/#(\d+)/.exec(turn.result.text)?.[1]), "@approver", "/refuse");
				await sync();
				return { type: "text", text: "Asked." };
			}
			return commit(turn);
		};
		const before = told.length;
		const result = await run(taskId);
		expect([result.reason, result.followUps]).toEqual(["submitted", 1]);
		expect(told.slice(before).filter(text => text.includes("was refused by @approver"))).toHaveLength(1);
		expect(recorded("task.run_ended", taskId)).toEqual([{ reason: "submitted", pull_request: expect.any(String), follow_ups: 1 }]);
		expect(containers(taskId)).toBe("");
	}, 300_000);

	test("says plainly when the run ended because the model proxy refused the agent's calls over budget", async () => {
		const taskId = `hand-broke-${process.pid}`;
		script = committer(text => text.includes("## Acceptance criteria"));
		// Less than one call reserves: omp asks for 128,000 output tokens a call.
		const result = await run(taskId, { money_usd: 2, tokens: 2_000_000 });
		expect([result.reason, result.endedOverBudget]).toEqual(["no_submission", true]);
		expect(result.refusals).toContainEqual({ type: "model.refused", code: "over_budget" });
		expect(result.spend).toEqual({ nanoUsd: 0, tokens: 0 });
		expect(summary(result)).toContain("\nover budget: the model proxy refused the agent's last call, because a budget");
		expect(containers(taskId)).toBe("");
	}, 300_000);
});
