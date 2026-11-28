import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type LoggedEvent } from "../event-log/event-log";
import { TASK_TOKEN_HEADER } from "../gateway/endpoints";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import { loadPricePolicy } from "../model-proxy/policy";
import { ModelProxy, type ProxyTask } from "../model-proxy/proxy";
import { isRecord } from "../util/guards";
import { LaunchError, LaunchRefused, launchTask, type ControlPlane, type TaskSpec } from "./launcher";
import type { ScanSummary } from "./rescan";

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the launcher tests in CI");

const LARGE = { nanoUsd: 1_000_000_000_000, tokens: 1_000_000_000 };
const references = { sandbox: "ghcr.io/x/sandbox@sha256:aa", gateway: "ghcr.io/x/gateway@sha256:bb" };

function cleanReport(images: Readonly<Record<"sandbox" | "gateway", string>>, pinnedAt: string): ScanSummary {
	return {
		scannedAt: new Date().toISOString(),
		images: (["sandbox", "gateway"] as const).map(image => ({ image, reference: images[image], pinnedAt, critical: [] })),
	};
}

const payloads = (log: EventLog, type: string): unknown[] => [...log.read()].filter(event => event.type === type).map(event => event.payload);

describe("refusing a task before anything starts", () => {
	let dir: string;
	let log: EventLog;
	let registered: ProxyTask[];
	let reads: number;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-launch-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		registered = [];
		reads = 0;
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function plane(report: ScanSummary | undefined): ControlPlane {
		return {
			log,
			approvers: new Set(["@approver"]),
			haltDir: join(dir, "halt"),
			proxy: { registerTask: task => registered.push(task), unregisterTask: () => {} },
			proxyUrl: "http://host.docker.internal:1",
			images: references,
			rescanReport: async () => {
				reads += 1;
				return report;
			},
		};
	}

	const spec: TaskSpec = {
		taskId: "t-1",
		laneId: "lane-0001",
		repo: "tsontario/straight-facts",
		workspace: "/tmp/w",
		profile: { name: "none", hosts: [], methods: [], readOnly: [] },
		model: "some-model",
		budget: LARGE,
		deadline: new Date(Date.now() + 3_600_000),
	};

	test("refuses a task a halt covers, without reading the rescan or registering a token", async () => {
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "repo:tsontario/straight-facts", reason: "test" } });
		const refused = await launchTask(plane(cleanReport(references, new Date().toISOString())), spec).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(LaunchRefused);
		expect((refused as LaunchRefused).code).toBe("halted");
		expect([reads, registered.length]).toEqual([0, 0]);
		expect(payloads(log, "launch.refused")).toEqual([{ code: "halted" }]);
	});

	test("refuses a task the latest rescan doesn't clear, and records one interruption per image digest", async () => {
		const first = await launchTask(plane(undefined), spec).catch((error: unknown) => error);
		expect(first).toBeInstanceOf(LaunchRefused);
		expect((first as LaunchRefused).code).toBe("image_flagged");
		// The same digests flagged again, now as critical: refused and recorded, but not interrupted twice.
		const critical: ScanSummary = { ...cleanReport(references, new Date().toISOString()) };
		const flagged = { ...critical, images: critical.images.map(image => ({ ...image, critical: image.image === "gateway" ? ["CVE-1"] : [] })) };
		await launchTask(plane(flagged), spec).catch(() => {});
		expect(registered).toEqual([]);
		const refusals = payloads(log, "launch.refused");
		expect(refusals).toEqual([
			{
				code: "image_flagged",
				images: [
					{ image: "sandbox", reference: references.sandbox, flag: "missing", critical: [] },
					{ image: "gateway", reference: references.gateway, flag: "missing", critical: [] },
				],
			},
			{ code: "image_flagged", images: [{ image: "gateway", reference: references.gateway, flag: "critical", critical: ["CVE-1"] }] },
		]);
		const interruptions = payloads(log, "interruption.pending");
		expect(interruptions.map(payload => (isRecord(payload) ? [payload.category, payload.reference] : []))).toEqual([
			["image_flagged", references.sandbox],
			["image_flagged", references.gateway],
		]);
		// Each states the decision, the options, a recommendation and the evidence (L-0032 §3).
		for (const payload of interruptions) expect(payload).toMatchObject({ decision: expect.any(String), options: expect.any(Array), recommendation: expect.any(String), evidence: expect.any(Object) });
	});

	test("refuses a malformed task before checking anything", async () => {
		for (const bad of [{ ...spec, model: "anthropic/x" }, { ...spec, taskId: "T 1" }, { ...spec, deadline: new Date(Date.now() - 1) }]) {
			const error = await launchTask(plane(undefined), bad).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(LaunchRefused);
		}
		expect(await launchTask(plane(undefined), { ...spec, model: "anthropic/x" }).catch((caught: unknown) => caught)).toBeInstanceOf(LaunchError);
		expect([reads, [...log.read()].length]).toEqual([0, 0]);
	});
});

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe.skipIf(!dockerAvailable)("a session started by the launcher", () => {
	let dir: string | undefined;
	let log: EventLog | undefined;
	let upstream: ReturnType<typeof Bun.serve> | undefined;
	let proxy: ModelProxy | undefined;
	let plane: ControlPlane;
	let model: string;
	const tokens: string[] = [];

	beforeAll(async () => {
		upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				const path = new URL(request.url).pathname;
				const body = await request.text();
				if (path === "/v1/messages/count_tokens") return Response.json({ input_tokens: 2000 });
				const requested = (JSON.parse(body) as { model: string }).model;
				const usage = { input_tokens: 1800, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
				return new Response(
					sse("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: requested, content: [], usage } }) +
						sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
						sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello from upstream" } }) +
						sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
						sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
						sse("message_stop", { type: "message_stop" }),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const policy = await loadPricePolicy();
		// The first model in the real policy, so no model id is written into source (L-0018).
		model = [...policy.models.keys()][0] ?? "";
		dir = mkdtempSync(join(tmpdir(), "sf-launch-docker-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		const approvers = new Set(["@approver"]);
		const haltDir = join(dir, "halt");
		await writeHaltFile({ log, approvers, haltDir });
		const started = ModelProxy.start({
			policy: { ...policy, upstream: `http://127.0.0.1:${upstream.port}` },
			log,
			approvers,
			key: "sk-the-real-key-only-the-control-plane-holds",
			factoryBudget: LARGE,
			laneBudgets: new Map([["lane-0001", LARGE]]),
			// Docker Desktop reaches the host's loopback; on Linux the gateway reaches the host's bridge address.
			hostname: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0",
			port: 0,
		});
		proxy = started;
		const images = { sandbox: await testImage("sandbox"), gateway: await testImage("gateway") };
		// Pinned 40 days ago: stale, which is recorded, and the task still starts.
		const report = cleanReport(images, new Date(Date.now() - 40 * 86_400_000).toISOString());
		plane = {
			log,
			approvers,
			haltDir,
			proxy: {
				registerTask: task => {
					tokens.push(task.token);
					started.registerTask(task);
				},
				unregisterTask: token => started.unregisterTask(token),
			},
			proxyUrl: `http://host.docker.internal:${started.port}`,
			images,
			rescanReport: async () => report,
		};
	}, 600_000);

	afterAll(() => {
		proxy?.stop();
		upstream?.stop(true);
		log?.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function spec(taskId: string, deadline: Date): TaskSpec {
		const workspace = mkdtempSync(join(dir ?? tmpdir(), "ws-"));
		return {
			taskId,
			laneId: "lane-0001",
			repo: "tsontario/straight-facts",
			workspace,
			profile: { name: "none", hosts: [], methods: [], readOnly: [] },
			model,
			budget: LARGE,
			deadline,
		};
	}

	/** Runs a shell command inside the sandbox through omp's RPC `bash` command. */
	async function inSandbox(session: { rpc: { command(type: string, fields?: Record<string, unknown>): Promise<unknown> } }, command: string): Promise<string> {
		const result = await session.rpc.command("bash", { command });
		return isRecord(result) && typeof result.output === "string" ? result.output : "";
	}

	test("runs omp in the sandbox with no host credentials, no task token, and omp's memory and web search off", async () => {
		const taskId = `launch-${process.pid}`;
		const session = await launchTask(plane, spec(taskId, new Date(Date.now() + 600_000)));
		try {
			const token = tokens.at(-1) ?? "";
			expect(token.length).toBeGreaterThanOrEqual(32);
			expect(await session.prompt("Say hi")).toEqual({ status: "completed" });
			expect(await session.rpc.command("get_last_assistant_text")).toEqual({ text: "hello from upstream" });

			// The token is the gateway's alone: not in the sandbox's environment, files or container settings.
			const env = await inSandbox(session, "env; tr '\\0' '\\n' < /proc/1/environ");
			expect(env).not.toContain(token);
			expect(env).not.toMatch(/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|GH_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK|DOCKER_HOST)=/m);
			const files = await inSandbox(session, `grep -rlsF -- '${token}' /etc /tmp /workspace /home; echo searched`);
			expect(files.trim()).toBe("searched");
			const inspect = Bun.spawnSync(["docker", "inspect", `sf-sandbox-${taskId}`]).stdout.toString();
			expect(inspect).toContain(`sf-sandbox-${taskId}`);
			expect(inspect).not.toContain(token);
			// Nothing of the host's: no Docker socket, no SSH agent, no omp or git credentials of its own.
			expect(await inSandbox(session, "ls -a /var/run/docker.sock /run/docker.sock /tmp/.ssh /tmp/.gitconfig /tmp/.git-credentials 2>&1 | grep -vc 'No such file'")).toBe("0\n");

			expect(await inSandbox(session, "omp config get memory.backend; omp config get web_search.enabled")).toBe("off\nfalse\n");
			const state = await session.rpc.command("get_state");
			const tools = isRecord(state) && Array.isArray(state.dumpTools) ? state.dumpTools.map(tool => (isRecord(tool) ? tool.name : tool)) : [];
			expect(tools).toContain("bash");
			expect(tools).not.toContain("web_search");
			expect(tools).not.toContain("fetch");
		} finally {
			expect(await session.stop()).toBe("stopped");
		}
		const forTask = (type: string): LoggedEvent[] => [...(log?.read() ?? [])].filter(event => event.type === type && event.task === taskId);
		expect(forTask("sandbox.started")).toHaveLength(1);
		expect(forTask("sandbox.stopped").map(event => event.payload)).toEqual([{ reason: "stopped", exit_code: expect.any(Number), wall_ms: expect.any(Number) }]);
		expect(forTask("model.call")).toHaveLength(1);
		expect(forTask("image.pin_stale").map(event => (isRecord(event.payload) ? event.payload.image : undefined))).toEqual(["sandbox", "gateway"]);
		// No task's containers are left behind, and its token no longer opens the model proxy (L-0024 §4).
		expect(Bun.spawnSync(["docker", "ps", "-aq", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim()).toBe("");
		const afterwards = await fetch(`http://127.0.0.1:${proxy?.port}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json", [TASK_TOKEN_HEADER]: tokens.at(-1) ?? "" },
			body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
		});
		expect(afterwards.status).toBe(401);
	}, 300_000);

	test("kills a task at its deadline", async () => {
		const taskId = `deadline-${process.pid}`;
		// The deadline is wall-clock time by definition, so this test waits on the clock.
		const session = await launchTask(plane, spec(taskId, new Date(Date.now() + 5_000)));
		expect(await session.ended).toBe("deadline");
		const stopped = [...(log?.read() ?? [])].filter(event => event.type === "sandbox.stopped" && event.task === taskId).map(event => event.payload);
		expect(stopped).toEqual([{ reason: "deadline", exit_code: expect.any(Number), wall_ms: expect.any(Number) }]);
		expect(Bun.spawnSync(["docker", "ps", "-aq", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim()).toBe("");
	}, 120_000);
});
