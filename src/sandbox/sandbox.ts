import { isAbsolute, normalize } from "node:path";
import { FACTORY_BOT } from "../control-plane/identity";
import { GATEWAY_HOST, NPM_ENDPOINT, PROXY_PORT, endpointUrl } from "../gateway/endpoints";
import { ID_PATTERN, REPO_PATTERN } from "../util/ids";

/**
 * Runs one task in its own sandbox container (L-0024, decision 0002 §1).
 *
 * The container gets a read-only root filesystem with a tmpfs at `/tmp`, the
 * control plane's own non-root uid and gid (so it can write the workspace the
 * control plane owns, and nothing else of the host's), no capabilities, no
 * privilege escalation, resource limits, and exactly one host path: the task's
 * workspace. Its only network is the task's internal network (see network.ts),
 * where the one thing it can reach is the task's gateway. No host environment
 * reaches it, including the proxy settings the docker client would copy in from
 * its own config; it gets only `HOME`, the gateway's proxy settings, the npm
 * registry endpoint when its profile lists it, and the factory bot's git identity.
 * The labels let a halt find and kill it.
 *
 * The two containers that copy a workspace (copy.ts, decision 0007 §4) are sandboxes
 * too, under the same restrictions and labels, with their own names: they have no
 * network at all (`none`), so no proxy settings, and the one that reads the workspace
 * mounts it read-only.
 */

export interface SandboxSpec {
	readonly taskId: string;
	readonly laneId: string;
	/** The repository the task works on, as `owner/name`. */
	readonly repo: string;
	/** The task's internal network, from `startTaskNetwork`; or `none`, no network at all, for the copying containers. */
	readonly network: string;
	/** Absolute host path of the task's workspace: the only host path mounted; read-only for the `copy-from` role, which reads the workspace a copy is made of. */
	readonly workspace: string;
	/** The command to run inside the sandbox. */
	readonly command: readonly string[];
	/** What the container is, which names it `sf-<role>-<task>`; `sandbox` by default. */
	readonly role?: SandboxRole;
	/**
	 * The read-only endpoints the task's network profile lists, by host (`GatewayProfile.readOnly`).
	 * When the npm registry is among them, bun and npm in the sandbox use its endpoint.
	 */
	readonly readOnly: readonly string[];
}

/**
 * The containers a task's sandboxes run as: the session's or a run's own, and the two that
 * copy a workspace (copy.ts), which read it and write the copy.
 */
export type SandboxRole = "sandbox" | "copy-from" | "copy-to";
/** Whether each role's container has no network at all; every other joins its task network. */
const ISOLATED: Readonly<Record<SandboxRole, boolean>> = { sandbox: false, "copy-from": true, "copy-to": true };

/** The name of a task's container in a role: `sf-sandbox-<task>` for its sandbox. */
export function containerName(taskId: string, role: SandboxRole = "sandbox"): string {
	return `sf-${role}-${taskId}`;
}

export interface SandboxLimits {
	readonly memory: string;
	readonly cpus: number;
	readonly pids: number;
	readonly tmpfsSize: string;
}

export const DEFAULT_LIMITS: SandboxLimits = { memory: "4g", cpus: 2, pids: 512, tmpfsSize: "1g" };

/** Label keys the halt uses to find a scope's containers (decision 0002 §4). */
export const LABELS = {
	sandbox: "straight-facts.sandbox",
	task: "straight-facts.task",
	lane: "straight-facts.lane",
	repo: "straight-facts.repo",
} as const;

const TASK_NETWORK = /^sf-task-[a-z0-9][a-z0-9-]{0,62}$/;
/** An image reference; it cannot start with `-`, so it can't be read as a flag. */
export const IMAGE = /^[a-z0-9][a-z0-9._\/:@-]*$/;
const SIZE = /^[1-9]\d*[kmg]?$/;
const PROXY = `http://${GATEWAY_HOST}:${PROXY_PORT}`;
/**
 * The docker client copies `proxies` from its config file into a container's
 * environment. Setting each variable, or naming it bare with no value, overrides that.
 */
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"].flatMap(name => [name, name.toLowerCase()]);

/** `--env` arguments that leave every proxy variable unset, whatever the docker client's config says. */
export function clearedProxyEnv(): string[] {
	return PROXY_VARIABLES.flatMap(name => ["--env", name]);
}

/** `--env` arguments that send a sandbox's HTTP and HTTPS through its gateway, and reach the gateway's own endpoints directly. */
function gatewayProxyEnv(): string[] {
	const values: Record<string, string> = { HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, NO_PROXY: GATEWAY_HOST };
	return PROXY_VARIABLES.flatMap(name => {
		const value = values[name.toUpperCase()];
		return ["--env", value === undefined ? name : `${name}=${value}`];
	});
}

/**
 * The variables bun and npm read their default registry from, which outrank `.npmrc` and
 * `bunfig.toml`. Bun 1.4.5 reads `BUN_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY` and
 * `npm_config_registry`, not `bun_config_registry`; npm reads `npm_config_registry` in
 * either case.
 */
const REGISTRY_VARIABLES = ["BUN_CONFIG_REGISTRY", "NPM_CONFIG_REGISTRY", "npm_config_registry"];

/**
 * `--env` arguments that point bun and npm at the gateway's npm endpoint when the profile
 * lists it, and otherwise leave every registry variable unset, whatever the image sets.
 * Without them bun fetches tarballs from https://registry.npmjs.org through the proxy,
 * which refuses the host.
 */
function registryEnv(readOnly: readonly string[]): string[] {
	const registry = readOnly.includes(NPM_ENDPOINT.host) ? `${endpointUrl(NPM_ENDPOINT)}/` : undefined;
	return REGISTRY_VARIABLES.flatMap(name => ["--env", registry === undefined ? name : `${name}=${registry}`]);
}

/** `--env` arguments that make every commit in a sandbox the factory bot's (decision 0002 §1, L-0031). */
function factoryIdentityEnv(): string[] {
	const values = { GIT_AUTHOR_NAME: FACTORY_BOT.name, GIT_AUTHOR_EMAIL: FACTORY_BOT.email, GIT_COMMITTER_NAME: FACTORY_BOT.name, GIT_COMMITTER_EMAIL: FACTORY_BOT.email };
	return Object.entries(values).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
}

/** Validates the ids a task's containers and networks are named and labelled with. */
export function validateTask(task: { readonly taskId: string; readonly laneId: string; readonly repo: string }): void {
	if (!ID_PATTERN.test(task.taskId)) throw new SandboxError(`invalid task id: ${JSON.stringify(task.taskId)}`);
	if (!ID_PATTERN.test(task.laneId)) throw new SandboxError(`invalid lane id: ${JSON.stringify(task.laneId)}`);
	if (!REPO_PATTERN.test(task.repo)) throw new SandboxError(`invalid repository: ${JSON.stringify(task.repo)}`);
}

export class SandboxError extends Error {
	override readonly name = "SandboxError";
}

/** The `docker run` arguments for a sandbox. Validates the spec first. */
export function sandboxRunArgs(image: string, spec: SandboxSpec, limits: SandboxLimits = DEFAULT_LIMITS): string[] {
	if (!IMAGE.test(image)) throw new SandboxError(`invalid image reference: ${JSON.stringify(image)}`);
	validateTask(spec);
	const role = spec.role ?? "sandbox";
	if (!Object.hasOwn(ISOLATED, role)) throw new SandboxError(`invalid role: ${JSON.stringify(role)}`);
	const isolated = ISOLATED[role];
	// The copying containers have no network; every other sandbox joins its task's internal network.
	if (isolated ? spec.network !== "none" : !TASK_NETWORK.test(spec.network)) {
		throw new SandboxError(`invalid network for a ${role} container: ${JSON.stringify(spec.network)}`);
	}
	if (!isAbsolute(spec.workspace) || normalize(spec.workspace) !== spec.workspace || /[,\n]/.test(spec.workspace)) {
		throw new SandboxError(`workspace must be a normalized absolute path without commas or newlines: ${JSON.stringify(spec.workspace)}`);
	}
	if (spec.command.length === 0) throw new SandboxError("command must not be empty");
	if (!SIZE.test(limits.memory) || !SIZE.test(limits.tmpfsSize)) throw new SandboxError("memory and tmpfs limits must be sizes such as 4g");
	if (!Number.isInteger(limits.pids) || limits.pids < 1 || !Number.isFinite(limits.cpus) || limits.cpus <= 0) {
		throw new SandboxError("pids and cpus limits must be positive");
	}
	return [
		"run",
		"--rm",
		"--interactive",
		"--name",
		containerName(spec.taskId, role),
		// Its stdout is the RPC channel the control plane reads by attaching; nothing is stored,
		// so a session cannot fill the Docker host's disk through its log.
		"--log-driver",
		"none",
		"--network",
		spec.network,
		"--read-only",
		"--tmpfs",
		`/tmp:rw,nosuid,nodev,size=${limits.tmpfsSize}`,
		"--user",
		sandboxUser(),
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--pids-limit",
		String(limits.pids),
		"--memory",
		limits.memory,
		// Equal to --memory, so the task gets no swap on top of its memory limit.
		"--memory-swap",
		limits.memory,
		"--cpus",
		String(limits.cpus),
		"--ipc",
		"private",
		"--shm-size",
		"64m",
		"--env",
		"HOME=/tmp",
		// With no network there is no gateway to send anything through.
		...(isolated ? clearedProxyEnv() : gatewayProxyEnv()),
		...registryEnv(isolated ? [] : spec.readOnly),
		...factoryIdentityEnv(),
		"--mount",
		`type=bind,source=${spec.workspace},target=/workspace${spec.role === "copy-from" ? ",readonly" : ""}`,
		"--workdir",
		"/workspace",
		"--label",
		`${LABELS.sandbox}=true`,
		"--label",
		`${LABELS.task}=${spec.taskId}`,
		"--label",
		`${LABELS.lane}=${spec.laneId}`,
		"--label",
		`${LABELS.repo}=${spec.repo}`,
		image,
		...spec.command,
	];
}

/** The control plane's uid:gid, which the sandbox runs as. Refuses root. */
function sandboxUser(): string {
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid === undefined || gid === undefined) throw new SandboxError("cannot determine the control plane's uid and gid");
	if (uid === 0 || gid === 0) throw new SandboxError("the control plane must not run as root: the sandbox runs as its uid and gid");
	return `${uid}:${gid}`;
}

/**
 * Starts a sandbox. Its stdin and stdout are the only channel to the control
 * plane. The docker client itself gets an empty environment apart from what it
 * needs to reach the engine, so nothing from the control plane's environment
 * can be forwarded by accident.
 */
export function startSandbox(image: string, spec: SandboxSpec, limits: SandboxLimits = DEFAULT_LIMITS): Bun.Subprocess<"pipe", "pipe", "pipe"> {
	return Bun.spawn(["docker", ...sandboxRunArgs(image, spec, limits)], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: dockerClientEnv(),
	});
}

/** The environment the docker client needs to reach the engine, and nothing else. */
export function dockerClientEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}
