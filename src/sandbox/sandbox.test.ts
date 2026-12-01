import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTORY_BOT } from "../control-plane/identity";
import { EventLog } from "../event-log/event-log";
import { writeHaltFile } from "../halt/halt";
import { loadImages, testImage } from "../images/images";
import { startTaskNetwork, type TaskNetwork } from "./network";
import { DEFAULT_LIMITS, SandboxError, sandboxRunArgs, startSandbox, type SandboxRole, type SandboxSpec } from "./sandbox";

/**
 * These tests run real containers. In CI they are required (decision 0002,
 * step 1); on a machine without Docker they are skipped, never silently in CI.
 */
const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the sandbox tests in CI");

let image: string;
let workspace: string;
let taskNetwork: TaskNetwork | undefined;
let stateDir: string | undefined;
let counter = 0;

function spec(command: string[]): SandboxSpec {
	counter += 1;
	if (!taskNetwork) throw new Error("no task network");
	return { taskId: `test-${process.pid}-${counter}`, laneId: "lane-0001", repo: "tsontario/straight-facts", network: taskNetwork.name, workspace, command, readOnly: [] };
}

/** Runs a command in a fresh sandbox, with `env` added to the control plane's environment meanwhile. */
async function runIn(command: string[], env: Record<string, string> = {}): Promise<string> {
	const saved = { ...process.env };
	Object.assign(process.env, env);
	try {
		const proc = startSandbox(image, spec(command));
		proc.stdin.end();
		const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return stdout.trim();
	} finally {
		for (const key of Object.keys(env)) {
			if (key in saved) process.env[key] = saved[key];
			else delete process.env[key];
		}
	}
}

function bytes(size: string): number {
	const units: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
	return Number.parseInt(size, 10) * (units[size.slice(-1)] ?? 1);
}

describe("sandboxRunArgs", () => {
	test("refuses specs and limits that could add docker flags, mounts, networks or labels", () => {
		const good: SandboxSpec = { taskId: "t-1", laneId: "lane-0001", repo: "a/b", network: "sf-task-t-1", workspace: "/tmp/w", command: ["true"], readOnly: [] };
		expect(() => sandboxRunArgs("img", { ...good, network: "host" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, network: "bridge" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("--privileged", good)).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, workspace: "relative/w" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, workspace: "/tmp/w/../../etc" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, workspace: "/tmp/w,target=/etc" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, taskId: "T 1" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, repo: "a/b/c" })).toThrow(SandboxError);
		// A halt's scope names repositories in lowercase, so a label in any other case would escape it.
		expect(() => sandboxRunArgs("img", { ...good, repo: "A/b" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", { ...good, command: [] })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", good, { ...DEFAULT_LIMITS, tmpfsSize: "1g,exec,suid" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", good, { ...DEFAULT_LIMITS, memory: "4g --privileged" })).toThrow(SandboxError);
		expect(() => sandboxRunArgs("img", good, { ...DEFAULT_LIMITS, cpus: Number.POSITIVE_INFINITY })).toThrow(SandboxError);
	});

	test("refuses to run a sandbox as root", () => {
		const good: SandboxSpec = { taskId: "t-1", laneId: "lane-0001", repo: "a/b", network: "sf-task-t-1", workspace: "/tmp/w", command: ["true"], readOnly: [] };
		const getuid = spyOn(process, "getuid").mockReturnValue(0);
		try {
			expect(() => sandboxRunArgs("img", good)).toThrow(SandboxError);
		} finally {
			getuid.mockRestore();
		}
	});

	test("points bun and npm at the npm endpoint only when the profile lists it, and otherwise unsets their registry", () => {
		const good: SandboxSpec = { taskId: "t-1", laneId: "lane-0001", repo: "a/b", network: "sf-task-t-1", workspace: "/tmp/w", command: ["true"], readOnly: [] };
		const registryEnv = (readOnly: readonly string[]): string[] => {
			const args = sandboxRunArgs("img", { ...good, readOnly });
			return args.filter((arg, index) => args[index - 1] === "--env" && /registry/i.test(arg));
		};
		const registry = "http://gateway:4873/";
		expect(registryEnv(["registry.npmjs.org"])).toEqual([`BUN_CONFIG_REGISTRY=${registry}`, `NPM_CONFIG_REGISTRY=${registry}`, `npm_config_registry=${registry}`]);
		expect(registryEnv(["github.com", "registry.npmjs.org"])).toEqual([`BUN_CONFIG_REGISTRY=${registry}`, `NPM_CONFIG_REGISTRY=${registry}`, `npm_config_registry=${registry}`]);
		// Named with no value, each is unset in the container, even if the image sets it.
		for (const readOnly of [[], ["github.com"]]) expect(registryEnv(readOnly)).toEqual(["BUN_CONFIG_REGISTRY", "NPM_CONFIG_REGISTRY", "npm_config_registry"]);
	});

	test("names a session's sandbox sf-sandbox-<task> on its task network, with a writable workspace and the gateway's proxy", () => {
		const good: SandboxSpec = { taskId: "t-1", laneId: "lane-0001", repo: "a/b", network: "sf-task-t-1", workspace: "/tmp/w", command: ["true"], readOnly: [] };
		for (const spec of [good, { ...good, role: "sandbox" as const }]) {
			const args = sandboxRunArgs("img", spec);
			expect(args[args.indexOf("--name") + 1]).toBe("sf-sandbox-t-1");
			expect(args[args.indexOf("--network") + 1]).toBe("sf-task-t-1");
			expect(args[args.indexOf("--mount") + 1]).toBe("type=bind,source=/tmp/w,target=/workspace");
			expect(args).toContain("HTTPS_PROXY=http://gateway:3128");
		}
		expect(() => sandboxRunArgs("img", { ...good, network: "none" })).toThrow(SandboxError);
	});

	test("starts the copying containers with no network, under their own names, the copy's source mounted read-only, with the same hardening and labels", () => {
		const session: SandboxSpec = { taskId: "t-1--v1--r2", laneId: "lane-0001", repo: "a/b", network: "sf-task-t-1--v1--r2", workspace: "/tmp/w", command: ["true"], readOnly: [] };
		const sessionArgs = sandboxRunArgs("img", session);
		const valuesOf = (args: string[], flag: string): string[] => args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ""] : []));
		for (const role of ["copy-from", "copy-to"] as const) {
			const args = sandboxRunArgs("img", { ...session, role, network: "none", readOnly: ["registry.npmjs.org"] });
			expect(valuesOf(args, "--name")).toEqual([`sf-${role}-t-1--v1--r2`]);
			expect(valuesOf(args, "--network")).toEqual(["none"]);
			expect(valuesOf(args, "--mount")).toEqual([`type=bind,source=/tmp/w,target=/workspace${role === "copy-from" ? ",readonly" : ""}`]);
			// The halt finds them by the task's labels.
			expect(valuesOf(args, "--label")).toEqual(["straight-facts.sandbox=true", "straight-facts.task=t-1--v1--r2", "straight-facts.lane=lane-0001", "straight-facts.repo=a/b"]);
			// Every hardening flag of a session's sandbox, unchanged.
			for (const flag of ["--read-only", "--rm", "--interactive"]) expect(args).toContain(flag);
			for (const flag of ["--tmpfs", "--user", "--cap-drop", "--security-opt", "--pids-limit", "--memory", "--memory-swap", "--cpus", "--ipc", "--shm-size", "--log-driver", "--workdir"]) {
				expect(valuesOf(args, flag)).toEqual(valuesOf(sessionArgs, flag));
			}
			// No network, so no proxy and no registry: every such variable is named bare, unset.
			const env = valuesOf(args, "--env");
			expect(env.filter(value => /proxy|registry/i.test(value) && value.includes("="))).toEqual([]);
			expect(env).toEqual(expect.arrayContaining(["HTTPS_PROXY", "https_proxy", "BUN_CONFIG_REGISTRY"]));
			// A copying container joins no task network.
			expect(() => sandboxRunArgs("img", { ...session, role, network: "sf-task-t-1--v1--r2" })).toThrow(SandboxError);
			expect(() => sandboxRunArgs("img", { ...session, role, network: "host" })).toThrow(SandboxError);
		}
		// Only the fixed roles name a container.
		for (const role of ["gateway", "copy-from-x", "sandbox --privileged", "constructor"]) {
			expect(() => sandboxRunArgs("img", { ...session, network: "none", role: role as SandboxRole })).toThrow(SandboxError);
		}
	});
});

describe.skipIf(!dockerAvailable)("a running sandbox", () => {
	let dockerHost: string;

	beforeAll(async () => {
		image = await testImage("sandbox");
		stateDir = mkdtempSync(join(tmpdir(), "sf-state-"));
		const haltDir = join(stateDir, "halt");
		await writeHaltFile({ log: EventLog.open(":memory:"), approvers: new Set(), haltDir });
		taskNetwork = await startTaskNetwork(await testImage("gateway"), {
			taskId: `test-${process.pid}`,
			laneId: "lane-0001",
			repo: "tsontario/straight-facts",
			profile: { name: "none", hosts: [], methods: [], readOnly: [] },
			haltDir,
		});
		workspace = mkdtempSync(join(tmpdir(), "sf-ws-"));
		dockerHost =
			process.env.DOCKER_HOST ??
			Bun.spawnSync(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]).stdout.toString().trim();
	}, 600_000);

	afterAll(async () => {
		await taskNetwork?.stop();
		if (workspace) rmSync(workspace, { recursive: true, force: true });
		if (stateDir) rmSync(stateDir, { recursive: true, force: true });
	});

	test("reaches nothing under the none profile, directly or through its gateway, and resolves no names", async () => {
		// Prints "blocked" if the request fails, otherwise the HTTP status it got.
		const probe = (url: string): string =>
			`bun -e "try { console.log((await fetch('${url}', { signal: AbortSignal.timeout(5000) })).status) } catch { console.log('blocked') }"`;
		const out = await runIn([
			"sh",
			"-c",
			[
				"getent hosts example.com >/dev/null && echo resolved",
				// Directly, without the proxy settings: the internal network has no route out.
				`env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy ${probe("http://1.1.1.1")}`,
				// Through the gateway: CONNECT is refused, and plain HTTP gets 405 because the
				// none profile allows no method at all.
				probe("https://example.com"),
				probe("http://example.com"),
			].join("; "),
		]);
		expect(out.split("\n")).toEqual(["blocked", "blocked", "405"]);
	}, 60_000);

	test("cannot write its root filesystem; /tmp and the workspace stay writable", async () => {
		// /var/tmp is world-writable on the root filesystem, so only the read-only root stops writes there.
		const out = await runIn([
			"sh",
			"-c",
			"touch /var/tmp/x 2>/dev/null && echo var-tmp; touch /usr/local/x 2>/dev/null && echo usr; touch /tmp/x && echo tmp; touch /workspace/written && echo workspace",
		]);
		expect(out.split("\n")).toEqual(["tmp", "workspace"]);
		// Files the task writes belong to the control plane's own user.
		expect(statSync(join(workspace, "written")).uid).toBe(process.getuid?.() ?? -1);
	}, 30_000);

	test("runs as the control plane's non-root user with no capabilities and no privilege escalation", async () => {
		const out = await runIn(["sh", "-c", "id -u; grep -E '^(CapEff|CapPrm|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status"]);
		const [uid, ...status] = out.split("\n");
		expect(uid).toBe(String(process.getuid?.()));
		expect(uid).not.toBe("0");
		// An empty bounding set means not even a setuid binary could regain a capability.
		// Seccomp 2 is filter mode: Docker's default syscall filter is in force.
		expect(status.map(line => line.replace(/\s+/g, " "))).toEqual([
			"CapPrm: 0000000000000000",
			"CapEff: 0000000000000000",
			"CapBnd: 0000000000000000",
			"NoNewPrivs: 1",
			"Seccomp: 2",
		]);
	}, 30_000);

	test("is confined by AppArmor wherever the host kernel has it", async () => {
		const out = await runIn(["sh", "-c", "cat /sys/module/apparmor/parameters/enabled 2>/dev/null || echo N; cat /proc/self/attr/current 2>/dev/null"]);
		const [enabled, profile] = out.split("\n");
		// GitHub's runners are Ubuntu, which has AppArmor, so there the check can't pass vacuously.
		if (process.env.GITHUB_ACTIONS === "true") expect(enabled).toBe("Y");
		if (enabled === "Y") expect(profile).toStartWith("docker-default");
	}, 30_000);

	test("sees only its own processes, IPC and hostname", async () => {
		const out = await runIn(["sh", "-c", "tr '\\0' ' ' < /proc/1/cmdline; echo; df -k /dev/shm | tail -1 | awk '{print $2}'; hostname"]);
		const [pid1, shmKiB, hostname] = out.split("\n");
		// PID 1 is the sandbox's own command: no host processes are visible.
		expect(pid1).toStartWith("sh -c tr");
		// A private 64 MiB /dev/shm, not the host's.
		expect(shmKiB).toBe("65536");
		// Docker names a container's own UTS namespace after its id.
		expect(hostname).toMatch(/^[0-9a-f]{12}$/);
	}, 30_000);

	test("has no host devices and no host sockets", async () => {
		// A host socket can only arrive as a bind mount. Docker creates its mount point as a
		// regular file, so `find -type s` misses it; testing each mount point catches it.
		const out = await runIn([
			"sh",
			"-c",
			"find /dev \\( -type c -o -type b \\) | sort | tr '\\n' ' '; echo; awk '{print $5}' /proc/self/mountinfo | while read -r point; do [ -S \"$point\" ] && echo \"$point\"; done; true",
		]);
		const [devices, ...sockets] = out.split("\n");
		expect(devices?.trim().split(" ")).toEqual(["/dev/full", "/dev/null", "/dev/pts/ptmx", "/dev/random", "/dev/tty", "/dev/urandom", "/dev/zero"]);
		expect(sockets).toEqual([]);
	}, 30_000);

	test("is held to its memory, swap, CPU and process limits", async () => {
		const cgroup = "/sys/fs/cgroup";
		const out = await runIn(["cat", `${cgroup}/memory.max`, `${cgroup}/memory.swap.max`, `${cgroup}/cpu.max`, `${cgroup}/pids.max`]);
		const cpuPeriod = 100_000;
		expect(out.split("\n")).toEqual([
			String(bytes(DEFAULT_LIMITS.memory)),
			"0",
			`${DEFAULT_LIMITS.cpus * cpuPeriod} ${cpuPeriod}`,
			String(DEFAULT_LIMITS.pids),
		]);
	}, 30_000);

	test("mounts nothing from the host except the workspace", async () => {
		const out = await runIn(["cat", "/proc/self/mountinfo"]);
		const mounts = out.split("\n").map(line => {
			const fields = line.split(" ");
			return { point: fields[4] ?? "", type: fields[fields.indexOf("-") + 1] ?? "" };
		});
		// Docker always provides these three files.
		const allowed = new Set(["/", "/tmp", "/workspace", "/etc/hosts", "/etc/hostname", "/etc/resolv.conf"]);
		// Under /proc, /dev and /sys only kernel and memory filesystems may appear, never a host directory.
		const kernelTypes = new Set(["proc", "sysfs", "tmpfs", "devpts", "mqueue", "cgroup2"]);
		const unexpected = mounts.filter(
			({ point, type }) => !allowed.has(point) && !(/^\/(proc|dev|sys)(\/|$)/.test(point) && kernelTypes.has(type)),
		);
		expect(unexpected).toEqual([]);
		// Docker's masked and read-only kernel paths are still covered.
		expect(mounts.map(mount => mount.point)).toEqual(expect.arrayContaining(["/workspace", "/proc/kcore", "/proc/sys", "/sys/firmware"]));
	}, 30_000);

	test("receives none of the control plane's environment or the docker client's proxy settings", async () => {
		const secret = `sk-ant-fake-${process.pid}`;
		// The docker client copies `proxies` from its config into containers unless the runner overrides them.
		const dockerConfig = mkdtempSync(join(tmpdir(), "sf-docker-config-"));
		const proxy = `http://user:${secret}@proxy.invalid:3128`;
		const proxies = { httpProxy: proxy, httpsProxy: proxy, ftpProxy: proxy, allProxy: proxy, noProxy: secret };
		writeFileSync(join(dockerConfig, "config.json"), JSON.stringify({ proxies: { default: proxies } }));
		try {
			const out = await runIn(["env"], {
				ANTHROPIC_API_KEY: secret,
				GH_TOKEN: secret,
				HTTPS_PROXY: proxy,
				// The sandbox names the registry variables bare when its profile lists no registry,
				// which would copy them from the docker client's environment if it had them.
				BUN_CONFIG_REGISTRY: `http://${secret}.invalid/`,
				NPM_CONFIG_REGISTRY: `http://${secret}.invalid/`,
				npm_config_registry: `http://${secret}.invalid/`,
				DOCKER_CONFIG: dockerConfig,
				DOCKER_HOST: dockerHost,
			});
			const env = Object.fromEntries(out.split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
			expect(out).not.toContain(secret);
			const gateway = "http://gateway:3128";
			expect(env).toEqual({
				BUN_INSTALL_BIN: expect.any(String),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: expect.any(String),
				HOME: "/tmp",
				HOSTNAME: expect.any(String),
				PATH: expect.any(String),
				PWD: "/workspace",
				HTTP_PROXY: gateway,
				HTTPS_PROXY: gateway,
				http_proxy: gateway,
				https_proxy: gateway,
				NO_PROXY: "gateway",
				no_proxy: "gateway",
				// Every commit is the factory bot's, and omp reads its settings from the image.
				GIT_AUTHOR_NAME: FACTORY_BOT.name,
				GIT_AUTHOR_EMAIL: FACTORY_BOT.email,
				GIT_COMMITTER_NAME: FACTORY_BOT.name,
				GIT_COMMITTER_EMAIL: FACTORY_BOT.email,
				PI_CONFIG_FILES: "/etc/straight-facts/omp/overlay.yml",
				PI_CODING_AGENT_DIR: "/tmp/omp/agent",
			});
		} finally {
			rmSync(dockerConfig, { recursive: true, force: true });
		}
	}, 30_000);

	test("contains the pinned omp release, which runs under the sandbox's restrictions", async () => {
		const version = await runIn(["omp", "--version"]);
		expect(version).toContain((await loadImages()).sandbox.build.ompVersion);
		// `--help` loads omp's native addon, which a read-only root and a noexec /tmp would break.
		const help = await runIn(["sh", "-c", "omp --help >/dev/null && echo ran"]);
		expect(help).toBe("ran");
	}, 60_000);
});
