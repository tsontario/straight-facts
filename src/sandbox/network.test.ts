import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import { CONFIG_PATH } from "../gateway/config";
import { PROXY_PORT } from "../gateway/endpoints";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import { isRecord } from "../util/guards";
import { startTaskNetwork, type TaskNetwork } from "./network";
import { SandboxError } from "./sandbox";

test("refuses a halt directory that is relative, unnormalized, or could add mount options", async () => {
	const spec = { taskId: "t-1", laneId: "lane-0001", repo: "a/b", profile: { name: "none", hosts: [], methods: [], readOnly: [] } };
	for (const haltDir of ["halt", "/state/../halt", "/state/./halt", "/state/halt,target=/etc", "/state/halt\n"]) {
		await expect(startTaskNetwork("img", { ...spec, haltDir })).rejects.toThrow(/^haltDir must be/);
	}
});

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the task network tests in CI");

describe.skipIf(!dockerAvailable)("startTaskNetwork", () => {
	test("on failure removes only what it created, never a container that already held a name", async () => {
		const taskId = `net-${process.pid}`;
		const [sandboxImage, gatewayImage] = await Promise.all([testImage("sandbox"), testImage("gateway")]);
		// Another container already holds the gateway's name, so creating the gateway fails.
		const squatter = Bun.spawnSync(["docker", "create", "--name", `sf-gateway-${taskId}`, sandboxImage, "true"]).stdout.toString().trim();
		const stateDir = mkdtempSync(join(tmpdir(), "sf-net-state-"));
		try {
			const haltDir = join(stateDir, "halt");
			await writeHaltFile({ log: EventLog.open(":memory:"), approvers: new Set(), haltDir });
			const started = startTaskNetwork(gatewayImage, {
				taskId,
				laneId: "lane-0001",
				repo: "tsontario/straight-facts",
				profile: { name: "none", hosts: [], methods: [], readOnly: [] },
				haltDir,
			});
			await expect(started).rejects.toThrow(/already in use/);
			expect(Bun.spawnSync(["docker", "container", "inspect", squatter]).exitCode).toBe(0);
			const networks = Bun.spawnSync(["docker", "network", "ls", "--quiet", "--filter", `label=straight-facts.task=${taskId}`]).stdout.toString().trim();
			expect(networks).toBe("");
		} finally {
			Bun.spawnSync(["docker", "rm", "--force", squatter]);
			rmSync(stateDir, { recursive: true, force: true });
		}
	}, 600_000);
});

describe.skipIf(!dockerAvailable)("widening a task network's profile", () => {
	let gatewayImage: string;
	let network: TaskNetwork | undefined;
	let stateDir: string | undefined;

	/**
	 * Sends a plain-HTTP GET for http://example.com/ to the forward proxy at
	 * `gateway`, from a container on the task network (the gateway image's bun,
	 * which needs no sandbox image), and returns what came back first.
	 */
	function probe(): { code: number; stdout: string } {
		const script = [
			'const socket = require("net").connect(' + PROXY_PORT + ', "gateway");',
			'socket.on("connect", () => socket.write("GET http://example.com/ HTTP/1.1\\r\\nHost: example.com\\r\\n\\r\\n"));',
			'socket.once("data", data => { console.log(data.toString("latin1").split("\\r\\n")[0]); process.exit(0); });',
			'socket.on("error", error => { console.log("error " + error.message); process.exit(1); });',
			// Whether example.com answers doesn't matter; the gateway's log says what it decided.
			'setTimeout(() => { console.log("no answer"); process.exit(0); }, 5000);',
		].join(" ");
		const run = Bun.spawnSync(["docker", "run", "--rm", "--network", network?.name ?? "", "--entrypoint", "/usr/local/bin/bun", gatewayImage, "-e", script]);
		return { code: run.exitCode, stdout: run.stdout.toString().trim() };
	}

	/** The gateway's decisions on the probe's request, waiting briefly for the log to catch up. */
	async function probeDecisions(count: number): Promise<Record<string, unknown>[]> {
		let found: Record<string, unknown>[] = [];
		for (let attempt = 0; attempt < 50 && found.length < count; attempt++) {
			// The daemon copies the gateway's stdout into its log asynchronously; no event marks it done.
			if (attempt > 0) await Bun.sleep(100);
			const lines = ((await network?.logs()) ?? "").split("\n").filter(line => line.startsWith("{"));
			found = lines
				.map(line => JSON.parse(line) as unknown)
				.filter(isRecord)
				.filter(entry => entry.kind === "http" && entry.target === "http://example.com/");
		}
		return found;
	}

	function gatewayState(): { startedAt: string; running: string; config: string } {
		const gateway = network?.gateway ?? "";
		const [startedAt = "", running = ""] = Bun.spawnSync(["docker", "inspect", "--format", "{{.State.StartedAt}} {{.State.Running}}", gateway])
			.stdout.toString()
			.trim()
			.split(" ");
		const read = `console.log(require("fs").readFileSync(${JSON.stringify(CONFIG_PATH)}, "utf8"))`;
		const config = Bun.spawnSync(["docker", "exec", gateway, "/usr/local/bin/bun", "-e", read]).stdout.toString().trim();
		return { startedAt, running, config };
	}

	beforeAll(async () => {
		gatewayImage = await testImage("gateway");
		stateDir = mkdtempSync(join(tmpdir(), "sf-widen-state-"));
		const haltDir = join(stateDir, "halt");
		await writeHaltFile({ log: EventLog.open(":memory:"), approvers: new Set(), haltDir });
		network = await startTaskNetwork(gatewayImage, {
			taskId: `widen-${process.pid}`,
			laneId: "lane-0001",
			repo: "tsontario/straight-facts",
			profile: { name: "none", hosts: [], methods: [], readOnly: [] },
			haltDir,
		});
	}, 600_000);

	afterAll(async () => {
		await network?.stop();
		if (stateDir) rmSync(stateDir, { recursive: true, force: true });
	});

	test("the gateway forwards to a host only once the profile is widened with it, still reachable as gateway", async () => {
		const before = probe();
		expect(before).toEqual({ code: 0, stdout: "HTTP/1.1 405 Method Not Allowed" });
		expect(structuredClone(await probeDecisions(1))).toEqual([
			expect.objectContaining({ method: "GET", decision: "refused", reason: "GET is not allowed by the task's network profile" }),
		]);

		const started = gatewayState().startedAt;
		expect(await network?.widen({ hosts: ["example.com"], methods: ["GET"] })).toEqual({ name: "none", hosts: ["example.com"], methods: ["GET"], readOnly: [] });
		expect(gatewayState().startedAt).not.toBe(started);
		// The probe reaches the restarted gateway by its alias, or it would print an error.
		const after = probe();
		expect([after.code, after.stdout.startsWith("error")]).toEqual([0, false]);
		const decisions = structuredClone(await probeDecisions(2));
		expect(decisions[1]).toEqual(expect.objectContaining({ method: "GET", decision: "forwarded" }));

		// A later widening builds on this one.
		expect(await network?.widen({ methods: ["HEAD", "GET"] })).toEqual({ name: "none", hosts: ["example.com"], methods: ["GET", "HEAD"], readOnly: [] });
	}, 120_000);

	test("refuses a profile the gateway would refuse, without touching its config or restarting it", async () => {
		const before = gatewayState();
		expect(before.running).toBe("true");
		for (const host of ["Example.org", "example.org:8080"]) {
			const error = await network?.widen({ hosts: [host] }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SandboxError);
			expect(error instanceof Error ? error.message : "").toBe(`the widened profile is invalid: profile.hosts: invalid host ${JSON.stringify(host)}`);
		}
		expect(gatewayState()).toEqual(before);
		expect(JSON.parse(before.config)).toMatchObject({ profile: { name: "none", hosts: ["example.com"], methods: ["GET", "HEAD"], readOnly: [] } });
	}, 60_000);

	test("puts the profile back when the gateway can't be restarted on the widened one", async () => {
		const gateway = network?.gateway ?? "";
		const haltDir = join(stateDir ?? "", "halt");
		// Without the halt directory to mount, the gateway can't start at all.
		renameSync(haltDir, `${haltDir}.away`);
		const error = await network?.widen({ hosts: ["example.org"] }).catch((caught: unknown) => caught);
		renameSync(`${haltDir}.away`, haltDir);
		expect(error).toBeInstanceOf(SandboxError);
		// What the gateway starts on now is the profile as it was.
		expect(Bun.spawnSync(["docker", "start", gateway]).exitCode).toBe(0);
		expect(JSON.parse(gatewayState().config)).toMatchObject({ profile: { name: "none", hosts: ["example.com"], methods: ["GET", "HEAD"], readOnly: [] } });
		// A later widening builds on that, not on the one that failed.
		expect(await network?.widen({ hosts: ["example.net"] })).toEqual({ name: "none", hosts: ["example.com", "example.net"], methods: ["GET", "HEAD"], readOnly: [] });
	}, 120_000);
});
