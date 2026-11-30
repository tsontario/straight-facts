import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import { TASK_TOKEN_HEADER, TOOLS_PATH } from "../gateway/endpoints";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import type { HostTool } from "../launcher/host-tool";
import { startTaskNetwork, type TaskNetwork } from "../sandbox/network";
import { startSandbox } from "../sandbox/sandbox";
import { isRecord } from "../util/guards";
import { loadPricePolicy } from "./policy";
import { ModelProxy } from "./proxy";

/**
 * The tool route end to end (decision 0006 §2): a sandbox calls its gateway's tool route,
 * which adds the task token and forwards to the control plane's MCP endpoint, which serves
 * the task's tools. A recording hop between the gateway and the endpoint shows what the
 * gateway sends. Required in CI; skipped without Docker.
 */
const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the tool route tests in CI");

const TOKEN = `tok_${crypto.randomUUID().replaceAll("-", "")}`;
const LARGE = { nanoUsd: 1_000_000_000_000, tokens: 1_000_000_000 };

/** Runs in the sandbox: speaks MCP to the tool route, sending credentials of its own, and prints what it got. */
const PROBE = `
const headers = {
	accept: "application/json, text/event-stream",
	"content-type": "application/json",
	authorization: "Bearer held-by-the-sandbox",
	${JSON.stringify(TASK_TOKEN_HEADER)}: "forged-by-the-sandbox",
};
const post = async (message, extra = {}) => {
	const response = await fetch("http://gateway:4081/tools", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(message) });
	const text = await response.text();
	return { status: response.status, body: text === "" ? null : JSON.parse(text) };
};
const version = { "mcp-protocol-version": "2025-11-25" };
console.log(JSON.stringify({
	initialize: await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "1" } } }),
	initialized: await post({ jsonrpc: "2.0", method: "notifications/initialized" }, version),
	list: await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, version),
	call: await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { note: "from the sandbox" } } }, version),
	get: (await fetch("http://gateway:4081/tools")).status,
	model: (await fetch("http://gateway:4081/v1/messages", { method: "POST", headers, body: "{}" })).status,
}));
`;

describe.skipIf(!dockerAvailable)("a tool call from a sandbox", () => {
	const received: { path: string; headers: Record<string, string> }[] = [];
	const runs: unknown[] = [];
	let proxy: ModelProxy | undefined;
	let hop: ReturnType<typeof Bun.serve> | undefined;
	let network: TaskNetwork | undefined;
	let log: EventLog | undefined;
	let dir: string | undefined;
	let sandboxImage: string;
	let counter = 0;

	const echo: HostTool = {
		name: "echo",
		label: "Echo",
		description: "Echoes its note.",
		parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"], additionalProperties: false },
		async run(args) {
			runs.push(args);
			return `echoed ${isRecord(args) ? String(args.note) : ""}`;
		},
	};

	async function probe(): Promise<Record<string, unknown>> {
		if (!network || !dir) throw new Error("no task network");
		counter += 1;
		const proc = startSandbox(sandboxImage, {
			taskId: `tools-${process.pid}-${counter}`,
			laneId: "lane-0001",
			repo: "tsontario/straight-facts",
			network: network.name,
			workspace: dir,
			command: ["bun", "/workspace/probe.mjs"],
			readOnly: [],
		});
		proc.stdin.end();
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new Error(`probe failed: ${stderr}`);
		return JSON.parse(stdout) as Record<string, unknown>;
	}

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "sf-tools-route-"));
		writeFileSync(join(dir, "probe.mjs"), PROBE);
		log = EventLog.open(join(dir, "events.sqlite"));
		const haltDir = join(dir, "halt");
		await writeHaltFile({ log, approvers: new Set(), haltDir });
		const policy = await loadPricePolicy();
		proxy = ModelProxy.start({
			policy: { ...policy, upstream: "http://127.0.0.1:9" },
			log,
			approvers: new Set(["@approver"]),
			key: "unused",
			factoryBudget: LARGE,
			laneBudgets: new Map([["lane-0001", LARGE]]),
			hostname: "127.0.0.1",
			port: 0,
		});
		proxy.registerTask({ token: TOKEN, task: "tools-task", lane: "lane-0001", repo: "tsontario/straight-facts", budget: LARGE, tools: [echo] });
		const endpoint = `http://127.0.0.1:${proxy.port}`;
		// Records each request the gateway sends, then passes it to the endpoint unchanged.
		hop = Bun.serve({
			// Docker Desktop reaches the host's loopback; on Linux the gateway reaches the host's bridge address.
			hostname: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				received.push({ path: url.pathname, headers: Object.fromEntries(request.headers) });
				const headers = new Headers(request.headers);
				headers.delete("host");
				return fetch(`${endpoint}${url.pathname}`, { method: request.method, headers, body: await request.arrayBuffer() });
			},
		});
		sandboxImage = await testImage("sandbox");
		network = await startTaskNetwork(await testImage("gateway"), {
			taskId: `tools-${process.pid}`,
			laneId: "lane-0001",
			repo: "tsontario/straight-facts",
			profile: { name: "none", hosts: [], methods: [], readOnly: [] },
			haltDir,
			model: { proxy: `http://host.docker.internal:${hop.port}`, token: TOKEN },
			// As the launcher configures the gateway of a runtime that takes its tools over MCP.
			tools: true,
		});
	}, 600_000);

	afterAll(async () => {
		await network?.stop();
		hop?.stop(true);
		proxy?.stop();
		log?.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	test("reaches the task's tools with the token the gateway adds, never the sandbox's credentials", async () => {
		const results = await probe();
		expect(results.initialize).toEqual({
			status: 200,
			body: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "straight-facts", version: "1" } } },
		});
		expect(results.initialized).toEqual({ status: 202, body: null });
		expect(results.list).toEqual({
			status: 200,
			body: { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "echo", title: "Echo", description: "Echoes its note.", inputSchema: echo.parameters }] } },
		});
		expect(results.call).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "echoed from the sandbox" }] } } });
		expect(runs).toEqual([{ note: "from the sandbox" }]);
		// The gateway refuses other methods and paths itself.
		expect([results.get, results.model]).toEqual([405, 404]);
		// Everything that reached the control plane went to the MCP endpoint, with the task's
		// token in place of the sandbox's forgery, and without the sandbox's Authorization.
		expect(received.map(request => [request.path, request.headers[TASK_TOKEN_HEADER], request.headers.authorization])).toEqual(
			Array.from({ length: 4 }, () => [TOOLS_PATH, TOKEN, undefined]),
		);
		const decisions = ((await network?.logs()) ?? "").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>);
		expect(decisions.filter(entry => entry.kind === "tools").map(entry => [entry.method, entry.path, entry.decision])).toEqual([
			["POST", TOOLS_PATH, "forwarded"],
			["POST", TOOLS_PATH, "forwarded"],
			["POST", TOOLS_PATH, "forwarded"],
			["POST", TOOLS_PATH, "forwarded"],
			["GET", TOOLS_PATH, "refused"],
			["POST", "/v1/messages", "refused"],
		]);
	}, 120_000);

	test("serves nothing once the task is unregistered", async () => {
		proxy?.unregisterTask(TOKEN);
		const results = await probe();
		const refused = { status: 401, body: { jsonrpc: "2.0", id: null, error: { code: -32000, message: "unknown task" } } };
		expect([results.initialize, results.list, results.call]).toEqual([refused, refused, refused]);
		expect(runs).toHaveLength(1);
	}, 120_000);
});
