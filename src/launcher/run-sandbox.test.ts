import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import { EventLog } from "../event-log/event-log";
import { MODEL_PORT, TOOLS_PORT } from "../gateway/endpoints";
import { raiseHalt, writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import { removeTaskContainers } from "../orchestrator/restart";
import { startTaskNetwork } from "../sandbox/network";
import { dockerClientEnv } from "../sandbox/sandbox";
import type { NetworkProfile } from "../tasks/taxonomy";
import { LaunchRefused, type ControlPlane } from "./launcher";
import { runInSandbox, type RunResult, type RunSpec } from "./run-sandbox";

/**
 * These tests run real containers. In CI they are required (decision 0002, step 1); on a
 * machine without Docker they are skipped, never silently in CI.
 */
const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the run sandbox tests in CI");

/** The runner takes no model proxy, so it has no way to register a token for a run. */
const takesNoProxy: "proxy" extends keyof Parameters<typeof runInSandbox>[0] ? never : true = true;

/** A kind's verifier network: the npm endpoint and nothing else. */
const PROFILE: NetworkProfile = { name: "package-registries", hosts: [], methods: [], readOnly: ["registry.npmjs.org"] };
const REPO = "tsontario/straight-facts";

function docker(args: string[]): string {
	return Bun.spawnSync(["docker", ...args], { env: dockerClientEnv() }).stdout.toString();
}

/** Every container and network labelled with the run's id, running or not. */
function leftOf(runId: string): string[] {
	const label = `label=straight-facts.task=${runId}`;
	return [...docker(["ps", "--all", "--quiet", "--filter", label]).split("\n"), ...docker(["network", "ls", "--quiet", "--filter", label]).split("\n")].filter(Boolean);
}

describe.skipIf(!dockerAvailable)("a run sandbox", () => {
	let dir = "";
	let log: EventLog;
	let plane: Pick<ControlPlane, "log" | "approvers" | "haltDir" | "images">;
	let copies = "";
	const runIds: string[] = [];
	const approvers = new Set(["@approver"]);

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "sf-run-sandbox-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		const haltDir = join(dir, "halt");
		await writeHaltFile({ log, approvers, haltDir });
		copies = join(dir, "copies");
		mkdirSync(copies);
		plane = { log, approvers, haltDir, images: { sandbox: await testImage("sandbox"), gateway: await testImage("gateway") } };
	}, 600_000);

	afterAll(() => {
		// Whatever a failed test left of its own runs, and only of those.
		for (const runId of runIds) {
			const label = `label=straight-facts.task=${runId}`;
			for (const id of docker(["ps", "--all", "--quiet", "--filter", label]).split("\n").filter(Boolean)) docker(["rm", "--force", id]);
			for (const id of docker(["network", "ls", "--quiet", "--filter", label]).split("\n").filter(Boolean)) docker(["network", "rm", id]);
		}
		log?.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	/** A run id of this test process's own, and the verifier's workspace, holding `files`. */
	function setUp(name: string, files: Record<string, string> = {}): { runId: string; workspace: string } {
		const runId = `run-${process.pid}-${name}--v1--r1`;
		runIds.push(runId);
		const workspace = mkdtempSync(join(dir, "verifier-"));
		for (const [path, content] of Object.entries(files)) writeFileSync(join(workspace, path), content);
		return { runId, workspace };
	}

	function spec(runId: string, workspace: string, command: string, extra: Partial<RunSpec> = {}): RunSpec {
		return { runId, laneId: "lane-0001", repo: REPO, profile: PROFILE, workspace, copies, command, timeoutMs: 60_000, outputBytes: 65_536, ...extra };
	}

	function recorded(type: string, runId: string): JsonValue[] {
		return [...log.read()].filter(event => event.type === type && event.task === runId).map(event => event.payload);
	}

	/** Nothing of the run is left: no container, no network, no copy. */
	function expectNothingLeft(runId: string): void {
		expect(leftOf(runId)).toEqual([]);
		expect(readdirSync(copies).filter(name => name.startsWith(runId))).toEqual([]);
	}

	test("reaches no model route and no tool route, and holds no token", async () => {
		expect(takesNoProxy).toBe(true);
		const { runId, workspace } = setUp("routes");
		// As a doer's test might: call the model route and the tool route, then the forward proxy,
		// which answers 405 under a profile with no methods, so the gateway itself is there.
		const probe = [
			`http://gateway:${MODEL_PORT}/v1/messages`,
			`http://gateway:${TOOLS_PORT}/tools`,
			"http://example.com/",
		]
			.map(url => `try { console.log('${url}', (await fetch('${url}', { method: 'POST', body: '{}', signal: AbortSignal.timeout(5000) })).status) } catch (error) { console.log('${url}', 'failed', error.code ?? error.name) }`)
			.join("; ");
		const result = await runInSandbox(plane, spec(runId, workspace, `bun -e "${probe}"; echo ---; env`));
		const [probes = "", env = ""] = result.output.split("---\n");
		expect(probes.trim().split("\n")).toEqual([
			`http://gateway:${MODEL_PORT}/v1/messages failed ECONNREFUSED`,
			`http://gateway:${TOOLS_PORT}/tools failed ECONNREFUSED`,
			"http://example.com/ 405",
		]);
		const variables = env.trim().split("\n");
		expect(variables.length).toBeGreaterThan(5);
		expect(variables.filter(line => /TOKEN|ANTHROPIC|GH_|GITHUB/i.test(line.slice(0, line.indexOf("="))))).toEqual([]);
		// Nothing shaped like a task token (32 random bytes, base64url) in any value.
		expect(variables.filter(line => /[A-Za-z0-9_-]{40,}/.test(line.slice(line.indexOf("=") + 1)))).toEqual([]);
		expect(result.exitCode).toBe(0);
		expectNothingLeft(runId);
	}, 180_000);

	test("runs on a copy of the verifier's workspace as it stands, and nothing it writes comes back", async () => {
		const { runId, workspace } = setUp("copy", { "probe.txt": "the verifier's probe\n" });
		mkdirSync(join(workspace, "src"));
		writeFileSync(join(workspace, "src", "mutant.ts"), "export const mutated = true;\n");
		// The run writes files, nests directories deeper than the host's paths reach, takes every
		// permission off one of them, and the write permission off every directory in its copy.
		const deep = "p=deep; for i in $(seq 1 60); do p=$p/aaaaaaaaaaaaaaaaaaaaaaaaa; done; mkdir -p $p && touch $p/f && chmod 000 deep/aaaaaaaaaaaaaaaaaaaaaaaaa";
		const command = `cat probe.txt src/mutant.ts && echo run > made-by-run.txt && echo changed > probe.txt && ${deep} && chmod -R a-w /workspace 2>/dev/null; echo done`;
		const result = await runInSandbox(plane, spec(runId, workspace, command));
		expect(result).toEqual({
			exitCode: 0,
			timedOut: false,
			stopped: undefined,
			output: "the verifier's probe\nexport const mutated = true;\ndone\n",
			outputBytes: 55,
			cut: false,
			wallMs: expect.any(Number),
			cleanedUp: true,
		});
		expect(existsSync(join(workspace, "made-by-run.txt"))).toBe(false);
		expect(await Bun.file(join(workspace, "probe.txt")).text()).toBe("the verifier's probe\n");
		expect(recorded("sandbox.started", runId)).toEqual([{ purpose: "run", sandbox: plane.images.sandbox, gateway: plane.images.gateway, minutes: 1 }]);
		expect(recorded("sandbox.stopped", runId)).toEqual([{ reason: "exited", exit_code: 0, wall_ms: result.wallMs }]);
		expectNothingLeft(runId);
	}, 180_000);

	test("returns a failing command's exit code and its stderr with its stdout", async () => {
		const { runId, workspace } = setUp("fails");
		const result = await runInSandbox(plane, spec(runId, workspace, "echo out; echo err >&2; exit 3"));
		expect(result.exitCode).toBe(3);
		expect(result.output.split("\n").sort()).toEqual(["", "err", "out"]);
		expect(recorded("sandbox.stopped", runId)).toEqual([{ reason: "exited", exit_code: 3, wall_ms: result.wallMs }]);
		expectNothingLeft(runId);
	}, 180_000);

	test("is killed at its time limit", async () => {
		const { runId, workspace } = setUp("deadline");
		const result = await runInSandbox(plane, spec(runId, workspace, "echo started; sleep 60", { timeoutMs: 3000 }));
		expect(result).toEqual({ exitCode: null, timedOut: true, stopped: "timed_out", output: "started\n", outputBytes: 8, cut: false, wallMs: expect.any(Number), cleanedUp: true });
		expect(result.wallMs).toBeGreaterThanOrEqual(3000);
		expect(result.wallMs).toBeLessThan(30_000);
		expect(recorded("sandbox.started", runId)).toEqual([{ purpose: "run", sandbox: plane.images.sandbox, gateway: plane.images.gateway, minutes: 0.05 }]);
		expect(recorded("sandbox.stopped", runId)).toEqual([{ reason: "deadline", exit_code: expect.any(Number), wall_ms: result.wallMs }]);
		expectNothingLeft(runId);
	}, 180_000);

	test("keeps only the last bytes of its output", async () => {
		const { runId, workspace } = setUp("output");
		const printed = 200 * 1024;
		const result = await runInSandbox(plane, spec(runId, workspace, `head -c ${printed} /dev/zero | tr '\\0' a; printf END-MARKER`));
		expect(result.exitCode).toBe(0);
		expect(result.cut).toBe(true);
		expect(result.outputBytes).toBe(printed + "END-MARKER".length);
		expect(result.output).toBe(`${"a".repeat(65_536 - "END-MARKER".length)}END-MARKER`);
		expectNothingLeft(runId);
	}, 180_000);

	test("is stopped at once when its signal aborts", async () => {
		const { runId, workspace } = setUp("abort");
		const controller = new AbortController();
		const running = runInSandbox(plane, spec(runId, workspace, "echo started; sleep 60", { signal: controller.signal }));
		// Aborted once the run sandbox has started.
		for (let i = 0; i < 600 && recorded("sandbox.started", runId).length === 0; i += 1) await Bun.sleep(100);
		controller.abort();
		const result: RunResult = await running;
		expect(result.exitCode).toBeNull();
		expect(result.stopped).toBe("aborted");
		expect(result.timedOut).toBe(false);
		expect(result.wallMs).toBeLessThan(30_000);
		expect(recorded("sandbox.stopped", runId)).toEqual([{ reason: "stopped", exit_code: expect.any(Number), wall_ms: result.wallMs }]);
		expectNothingLeft(runId);
	}, 180_000);

	test("is refused, starting nothing, when a halt covers its lane", async () => {
		const { runId, workspace } = setUp("refused", { "probe.txt": "probe\n" });
		// A lane of its own, so the halt covers no other test's run.
		const laneId = `halt-${process.pid}-refused`;
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: `lane:${laneId}`, reason: "test" } });
		const refused = await runInSandbox(plane, spec(runId, workspace, "echo ran", { laneId })).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(LaunchRefused);
		expect((refused as LaunchRefused).code).toBe("halted");
		expect(recorded("launch.refused", runId)).toEqual([{ code: "halted" }]);
		expect(recorded("sandbox.started", runId)).toEqual([]);
		expectNothingLeft(runId);
	}, 60_000);

	test("records a run a halt killed as halted, with no exit code", async () => {
		const { runId, workspace } = setUp("halted");
		const laneId = `halt-${process.pid}-running`;
		const running = runInSandbox(plane, spec(runId, workspace, "echo started; sleep 60", { laneId }));
		// Once its sandbox runs, so the halt's kill finds it, rather than the halt only being seen at exit.
		const runningFilter = ["ps", "--quiet", "--filter", `name=^/sf-sandbox-${runId}$`, "--filter", "status=running"];
		for (let i = 0; i < 600 && docker(runningFilter).trim() === ""; i += 1) await Bun.sleep(100);
		// The halt kills every container labelled with its lane: this run's only.
		await raiseHalt({ log, approvers, haltDir: plane.haltDir }, `lane:${laneId}`, "@approver", "test");
		const result = await running;
		expect(result.exitCode).toBeNull();
		expect(result.stopped).toBe("halted");
		expect(recorded("sandbox.stopped", runId)).toEqual([{ reason: "halted", exit_code: expect.any(Number), wall_ms: result.wallMs }]);
		expectNothingLeft(runId);
	}, 180_000);

	test("whatever a run left before its sandbox.started was recorded is removed on restart, by its id's prefix, and nothing of another id", async () => {
		const { runId } = setUp("crashed");
		const session = runId.slice(0, -"--r1".length);
		// Another verification's run, and the verifier's own sandbox: neither id starts with the runs' prefix.
		const others = [`${session}0--r1`, session];
		runIds.push(...others);
		// As a crash just after startTaskNetwork leaves it: the run's gateway and its two networks, and no sandbox.started.
		await startTaskNetwork(plane.images.gateway, { taskId: runId, laneId: "lane-0001", repo: REPO, profile: PROFILE, haltDir: plane.haltDir });
		for (const other of others) docker(["network", "create", "--label", `straight-facts.task=${other}`, `sf-test-${other}`]);
		expect(leftOf(runId)).toHaveLength(3);
		expect(recorded("sandbox.started", runId)).toEqual([]);
		await removeTaskContainers(`${session}--r`, { prefix: true });
		expect(leftOf(runId)).toEqual([]);
		for (const other of others) expect(leftOf(other)).toHaveLength(1);
		await Promise.all(others.map(other => removeTaskContainers(other)));
		for (const other of others) expect(leftOf(other)).toEqual([]);
	}, 180_000);
});
