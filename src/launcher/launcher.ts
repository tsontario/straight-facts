import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalExecutor } from "../approvals/executor";
import type { IssueApi } from "../approvals/issues";
import { requestApprovalTool } from "../approvals/tool";
import { catchUp, type CatchUpOutcome } from "../changes/catch-up";
import type { ControlClone } from "../changes/clone";
import type { Publisher } from "../changes/publish";
import type { Scanner } from "../changes/scan";
import { taskBranch } from "../changes/submit";
import { handBackToSandbox, submitWorkTool, taskQueue, updateFromMainTool, type TaskQueue } from "../changes/tool";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { scopeCovers } from "../gateway/halt";
import { HaltState, writeHaltFile } from "../halt/halt";
import type { ImageName } from "../images/images";
import type { Amount } from "../model-proxy/policy";
import type { ModelProxy } from "../model-proxy/proxy";
import { startTaskNetwork, type TaskNetwork } from "../sandbox/network";
import { dockerClientEnv, startSandbox, validateTask } from "../sandbox/sandbox";
import type { NetworkProfile, TaskKind } from "../tasks/taxonomy";
import type { HostTool } from "./host-tool";
import { omp } from "./runtimes/omp/omp";
import type { OmpRpc } from "./runtimes/omp/rpc";
import { RuntimeError, type AgentRuntime, type AgentSession, type PromptOutcome } from "./runtimes/runtime";
import { RescanUnreadable, assessImages, type ImageAssessment, type ScanSummary } from "./rescan";

/**
 * The launcher (decision 0002 §1, build step 5): the only way an agent session starts,
 * verifiers included. For each task it:
 *
 * 1. refuses it if a halt covers its lane or repository (§4);
 * 2. refuses it unless the latest rescan report clears both images it would run, and
 *    records a pin more than 31 days old (§6);
 * 3. checks the halt and the deadline again, since the rescan can take a while, and that
 *    the task's base commit is on its repository's `main`; then rewrites the halt file,
 *    registers a fresh task token with the model proxy, and starts the task's gateway, on
 *    its kind's network profile, or for a verifier session the `none` profile. For a
 *    runtime that takes its tools over MCP, the session's host tools are registered with
 *    the token for the MCP endpoint, and the gateway serves the tool route (decision 0006
 *    §2); for any other, neither;
 * 4. fills the task's empty workspace, since the control plane never runs git in a
 *    workspace (§5), from a sandbox fed a bundle: for a `work` session, the task's first,
 *    its branch at the base commit; for any later session, the branch's head as fetched
 *    from `sf/<task>` on the fixed remote, which must still contain the base, with `main`
 *    at `refs/sf/main` (decision 0003 §5), or the base if the branch isn't there yet. A
 *    verifier session's workspace is filled the same way from the verified task's branch,
 *    which must be at the head the verifier judges (decision 0007 §4). Then it starts the
 *    session's sandbox, which runs the task's agent runtime, omp in RPC mode (§1, §2,
 *    decision 0006 §1), in the doer's or the verifier's role;
 * 5. once the agent is up, checks the halt once more, so a halt raised while the sandbox
 *    was starting, which its kill may have missed, still stops it; then gives the agent
 *    its host tools, through its session: `submit_work` and `update_from_main` (§5,
 *    decision 0003 §3), and `request_approval`; and offers a clean catch-up of its branch
 *    with `main`, in the same queue as its submissions (decision 0003 §4). A verifier
 *    session gets only the host tools its launch names, `run` and `submit_verdict`; it
 *    carries out no approvals and has no branch of its own to catch up;
 * 6. records `sandbox.started`, with the session's purpose and minutes, and
 *    `sandbox.stopped`, with the wall time sandbox spend is computed from (L-0027 §6), and
 *    kills the task at its deadline, the launch's start plus the session's minutes,
 *    retrying until it is gone.
 *
 * The launcher is the only module that uses an agent runtime (`runtimes/`); what it does
 * with a session is the same whichever runtime runs it. The task token goes to the
 * gateway only; the sandbox never sees it. A flagged or stale image is recorded as a
 * pending interruption, once per digest and condition (L-0032), for the approval channel
 * to deliver.
 */

export interface ControlPlane {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly haltDir: string;
	readonly proxy: Pick<ModelProxy, "registerTask" | "unregisterTask" | "raiseTaskBudget">;
	/** The model proxy as a task's gateway reaches it: `http://host:port`. */
	readonly proxyUrl: string;
	/** The image references every task runs; in production, the pinned digests. */
	readonly images: Readonly<Record<ImageName, string>>;
	/**
	 * The latest rescan report, read before each task; undefined when there is none. Throws
	 * `RescanUnreadable` when it can't be looked for.
	 */
	readonly rescanReport: () => Promise<ScanSummary | undefined>;
	/** The control plane's clone of a repository, which it fetches from the repository's fixed remote. */
	readonly clone: (repo: string) => Promise<ControlClone>;
	/** Where checked submissions are pushed and proposed. */
	readonly publisher: Publisher;
	/** The pinned secret and personal-data scanner. */
	readonly scanner: Scanner;
	/** The approvals channel's issues (decision 0002 §5), where requests go and approvals come from. */
	readonly approvals: IssueApi;
}

/**
 * Why a session of a task was started (decision 0007 §3): `work`, its first, from the
 * task's base; `rework`, after a failing gate or verdict; `conflict`, after a conflicted
 * catch-up; `retry`, after a session was lost or failed to launch.
 */
export type SessionPurpose = "work" | "rework" | "conflict" | "retry";

/**
 * The network a verifier session's gateway gets, whatever the task's kind: the empty `none`
 * profile, so it reaches only its model route (decision 0007 §4).
 */
export const VERIFIER_NETWORK: NetworkProfile = { name: "none", hosts: [], methods: [], readOnly: [] };

/** What a verifier session is launched with (decision 0007 §4). */
export interface VerifierLaunch {
	/** The task the session verifies: its branch `sf/<task>` fills the workspace. */
	readonly task: string;
	/** The head judged: the launch fails unless the task branch's head on the fixed remote is this commit. */
	readonly head: string;
	/** The session's host tools: `run` and `submit_verdict`. */
	readonly tools: readonly HostTool[];
}

export interface TaskSpec {
	/** The session's id: the task's, or for a verifier session its own, `<task>--v<n>`. */
	readonly taskId: string;
	readonly laneId: string;
	readonly repo: string;
	/** The task's kind (L-0009): its network profile, and the paths it may change. */
	readonly kind: TaskKind;
	/** The commit on the repository's `main` the task starts from. */
	readonly base: string;
	/** The task's workspace on the host: an empty directory, and the only host path the sandbox mounts. */
	readonly workspace: string;
	/** A model in the price policy, which the model proxy enforces. */
	readonly model: string;
	readonly budget: Amount;
	/**
	 * Why the session is started: a `work` session fills its workspace from the base, any
	 * other from the task's branch; a `verification` session is a verifier's, and needs `verifier`.
	 */
	readonly purpose: SessionPurpose | "verification";
	/** The minutes the session may run: the control plane kills it this long after the launch starts. */
	readonly minutes: number;
	/**
	 * The task's queue, in which its submissions, deliveries of main and catch-ups run one at
	 * a time; the orchestrator keeps one per task, across its sessions. A fresh one by default.
	 */
	readonly queue?: TaskQueue;
	/** Set exactly when the session is a verifier's: what it verifies, and its host tools. */
	readonly verifier?: VerifierLaunch;
	/** The numbers of its lane's criteria the task serves, which its pull request names; none when undefined. */
	readonly serves?: readonly number[];
}

/** Why a session ended: the agent exited, it was stopped, its deadline came, or a halt covered it. */
export type StopReason = "exited" | "stopped" | "deadline" | "halted";

export interface Session<S extends AgentSession = AgentSession> {
	/** The agent's session as its runtime drives it, for commands beyond prompting; omp's RPC channel. */
	readonly rpc: S;
	/**
	 * Prompts the agent once its session is idle. What the approvals channel tells the agent
	 * reaches it as a follow-up, which starts a turn of its own if the agent was idle.
	 */
	prompt(message: string): Promise<PromptOutcome>;
	/** Ends the session, and with it the task's sandbox, gateway and networks. */
	stop(): Promise<StopReason>;
	/**
	 * Carries out what approvers have approved for this task since the last check; it also
	 * runs on a timer. A verifier session carries out none, and resolves at once.
	 */
	checkApprovals(): Promise<void>;
	/**
	 * Tries a clean catch-up of the task's branch with `main` (decision 0003 §4), in the
	 * task's queue with its submissions and deliveries, and hands the merge back to the
	 * sandbox while the session runs. The orchestrator calls it once `main` or the branch
	 * has moved while the task's doer session runs (decision 0007 §5), and catches a task
	 * with no session up itself. A verifier session has no branch of its own, and rejects.
	 */
	catchUp(): Promise<CatchUpOutcome>;
	/** What the workspace was filled from: the base, or the task's branch at `head`, with `main` at `refs/sf/main`. */
	readonly filled: { readonly from: "base"; readonly head: string } | { readonly from: "branch"; readonly head: string; readonly main: string };
	/** Settles once the sandbox has exited and the task is cleaned up, with why it ended. */
	readonly ended: Promise<StopReason>;
}

export type RefusalCode = "halted" | "image_flagged" | "deadline";

export class LaunchRefused extends Error {
	override readonly name = "LaunchRefused";
	constructor(
		readonly code: RefusalCode,
		message: string,
	) {
		super(message);
	}
}

export class LaunchError extends Error {
	override readonly name = "LaunchError";
}

const MODEL = /^[a-z0-9][a-z0-9.-]{0,63}$/;
/** omp writes `ready` within a second or two; past this, the session is given up. */
const READY_TIMEOUT_MS = 60_000;
/** How long a session has to exit after its stdin closes before it is killed. */
const STOP_GRACE_MS = 10_000;
/** How long the launcher waits for a killed sandbox to exit before killing it again. */
const KILL_RETRY_MS = 5_000;
/** A timer can't wait longer than this (about 24.8 days); a longer deadline is refused. */
const MAX_DEADLINE_MS = 2 ** 31 - 1;
const STDERR_TAIL_CHARS = 4096;
/** How long filling a workspace may take, at most. */
const PROVISION_TIMEOUT_MS = 10 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
/** How often a session checks for approved reserved actions. */
const APPROVAL_POLL_MS = 15_000;
const NANO_PER_USD = 1_000_000_000;

/**
 * Launches a task's session. omp is the only agent runtime until a task names one (decision
 * 0006, build step 3); the launcher's tests pass a runtime of their own.
 */
export function launchTask(plane: ControlPlane, spec: TaskSpec): Promise<Session<OmpRpc>>;
export function launchTask<S extends AgentSession>(plane: ControlPlane, spec: TaskSpec, runtime: AgentRuntime<S>): Promise<Session<S>>;
export async function launchTask(plane: ControlPlane, spec: TaskSpec, runtime: AgentRuntime = omp): Promise<Session> {
	validateTask(spec);
	const verifier = spec.verifier;
	if ((spec.purpose === "verification") !== (verifier !== undefined)) throw new LaunchError("a session is launched with a verifier exactly when its purpose is verification");
	if (verifier !== undefined) {
		validateTask({ taskId: verifier.task, laneId: spec.laneId, repo: spec.repo });
		if (!SHA.test(verifier.head)) throw new LaunchError(`not a commit: ${JSON.stringify(verifier.head)}`);
	}
	if (!MODEL.test(spec.model)) throw new LaunchError(`not a model id: ${JSON.stringify(spec.model)}`);
	if (!(spec.minutes > 0)) throw new LaunchError("the session has no minutes to run");
	if (spec.minutes * 60_000 > MAX_DEADLINE_MS) throw new LaunchError("a session's minutes must be within 24 days");
	const deadline = new Date(Date.now() + spec.minutes * 60_000);
	if (!SHA.test(spec.base)) throw new LaunchError(`not a commit: ${JSON.stringify(spec.base)}`);
	if (!isEmptyDirectory(spec.workspace)) throw new LaunchError("the task's workspace must be an empty directory");
	const target = { lane: spec.laneId, repo: spec.repo };
	const record = (type: string, payload: JsonValue): void => {
		plane.log.append({ type, actor: "control-plane", task: spec.taskId, lane: spec.laneId, payload });
	};
	const refuse = (code: RefusalCode, details: Readonly<Record<string, JsonValue>>, message: string): LaunchRefused => {
		record("launch.refused", { code, ...details });
		return new LaunchRefused(code, message);
	};
	const haltMessage = `a halt covers lane ${spec.laneId} or ${spec.repo}`;

	if (new HaltState(plane.log, plane.approvers).refresh().covers(target)) throw refuse("halted", {}, haltMessage);
	let report: ScanSummary | undefined;
	try {
		report = await plane.rescanReport();
	} catch (error) {
		// Not known to be flagged, nor cleared: refused without an interruption, which the
		// orchestrator makes once the report has stayed unreadable a while.
		if (error instanceof RescanUnreadable) throw refuse("image_flagged", { images: [], unreadable: true }, "the latest rescan report couldn't be read");
		throw error;
	}
	const assessment = assessImages(report, plane.images, new Date());
	for (const image of assessment.stale) {
		record("image.pin_stale", { image: image.image, reference: image.reference, age_days: image.ageDays });
		interruptOnce(plane.log, stalePinInterruption(image));
	}
	if (assessment.flagged.length > 0) {
		const since = imageClearance(plane.log);
		for (const image of assessment.flagged) interruptOnce(plane.log, flaggedInterruption(image), since);
		const images = assessment.flagged.map(image => ({ image: image.image, reference: image.reference, flag: image.flag, critical: [...image.critical] }));
		throw refuse("image_flagged", { images }, `the latest rescan does not clear ${assessment.flagged.map(image => image.image).join(" and ")}`);
	}
	// The rescan can take a while: the halt and the deadline may have come meanwhile.
	const halted = await writeHaltFile({ log: plane.log, approvers: plane.approvers, haltDir: plane.haltDir });
	if (halted.some(scope => scopeCovers(scope, target))) throw refuse("halted", {}, haltMessage);
	if (deadline.getTime() <= Date.now()) throw refuse("deadline", {}, "the task's deadline passed while it was being launched");
	const clone = await plane.clone(spec.repo);
	const main = await clone.fetchBranch("main", `refs/sf/remote-main/${spec.taskId}`);
	if (main === undefined || !(await clone.isAncestor(spec.base, main).catch(() => false))) throw new LaunchError(`${spec.base} is not on ${spec.repo}'s main`);
	const filled = await workspaceSource(spec, clone, main);

	const task = { taskId: spec.taskId, laneId: spec.laneId, repo: spec.repo, base: spec.base, kind: spec.kind, serves: spec.serves ?? [] };
	// A task's submissions, deliveries of main and catch-ups run one at a time.
	const queue = spec.queue ?? taskQueue();
	// The session's tools, made once. A runtime that takes them over MCP gets them from the MCP
	// endpoint, which serves these for the task's token until it is unregistered, through its
	// gateway's tool route; only such a runtime's gateway serves that route (decision 0006 §2).
	// Any other runtime is given them by its session. A verifier gets only those its launch names.
	const tools: readonly HostTool[] = verifier?.tools ?? [
		submitWorkTool({ log: plane.log, approvers: plane.approvers, task, clone, publisher: plane.publisher, scanner: plane.scanner }, queue),
		updateFromMainTool({ log: plane.log, approvers: plane.approvers, task, clone }, queue),
		requestApprovalTool({ log: plane.log, approvers: plane.approvers, issues: plane.approvals, scanner: plane.scanner, task }),
	];
	// A verifier's network is the `none` profile, whatever its task's kind (decision 0007 §4).
	const profile = verifier === undefined ? spec.kind.network : VERIFIER_NETWORK;
	const mcp = runtime.tools === "mcp";
	const token = randomToken();
	plane.proxy.registerTask({ token, task: spec.taskId, lane: spec.laneId, repo: spec.repo, budget: spec.budget, ...(mcp ? { tools } : {}) });
	let network: TaskNetwork | undefined;
	let proc: ReturnType<typeof startSandbox>;
	try {
		network = await startTaskNetwork(plane.images.gateway, {
			taskId: spec.taskId,
			laneId: spec.laneId,
			repo: spec.repo,
			profile,
			haltDir: plane.haltDir,
			model: { proxy: plane.proxyUrl, token },
			tools: mcp,
		});
		await provisionWorkspace(plane, spec, clone, { network: network.name, branch: taskBranch(verifier?.task ?? spec.taskId), readOnly: profile.readOnly }, filled, deadline);
		proc = startSandbox(plane.images.sandbox, {
			taskId: spec.taskId,
			laneId: spec.laneId,
			repo: spec.repo,
			network: network.name,
			workspace: spec.workspace,
			command: runtime.command(spec.model, verifier === undefined ? "doer" : "verifier"),
			readOnly: profile.readOnly,
		});
	} catch (error) {
		plane.proxy.unregisterTask(token);
		await network?.stop();
		throw error;
	}
	const sandbox = proc;
	const taskNetwork = network;

	// From here a sandbox runs: its deadline and its cleanup are in place before anything
	// else can fail.
	const started = performance.now();
	let reason: StopReason = "exited";
	let exited = false;
	const kill = (why: StopReason): void => {
		if (exited) return;
		if (reason === "exited") reason = why;
		void killUntilExited(spec.taskId, sandbox.exited, () => record("sandbox.kill_failed", { reason: why }));
	};
	const deadlineTimer = setTimeout(() => kill("deadline"), Math.max(0, deadline.getTime() - Date.now()));
	let approvalPolls: ReturnType<typeof setInterval> | undefined;
	const ended = sandbox.exited.then(async code => {
		exited = true;
		const why = reason;
		clearTimeout(deadlineTimer);
		clearInterval(approvalPolls);
		plane.proxy.unregisterTask(token);
		await taskNetwork.stop();
		record("sandbox.stopped", { reason: why, exit_code: code, wall_ms: Math.round(performance.now() - started) });
		return why;
	});
	const stderr = tail(sandbox.stderr, STDERR_TAIL_CHARS);
	const rpc = runtime.start(sandbox);
	/**
	 * Ends the session, which for omp closes its stdin, and kills the sandbox if it hasn't
	 * exited within a grace period. A sandbox that exits by itself meanwhile keeps its own reason.
	 */
	const shutdown = async (why: StopReason): Promise<StopReason> => {
		await Promise.race([rpc.close().then(() => sandbox.exited), Bun.sleep(STOP_GRACE_MS)]);
		kill(why);
		return ended;
	};
	const stop = (why: StopReason): Promise<StopReason> => {
		if (!exited && reason === "exited") reason = why;
		return shutdown(why);
	};

	try {
		record("sandbox.started", {
			model: spec.model,
			sandbox: plane.images.sandbox,
			gateway: plane.images.gateway,
			purpose: spec.purpose,
			minutes: spec.minutes,
			deadline: deadline.toISOString(),
		});
		await withTimeout(rpc.ready(), READY_TIMEOUT_MS, `${runtime.name} did not start in time`);
	} catch (error) {
		// The session failing by itself, its output ending, means the agent exited on its own,
		// which is why the session ended. Otherwise the launcher gave up on it, and stops it.
		await (error instanceof RuntimeError ? shutdown("stopped") : stop("stopped"));
		throw new LaunchError(`${runtime.name} did not start: ${error instanceof Error ? error.message : String(error)}\n${stderr()}`);
	}
	if (new HaltState(plane.log, plane.approvers).refresh().covers(target)) {
		await stop("halted");
		throw refuse("halted", {}, haltMessage);
	}
	try {
		await rpc.setHostTools(tools);
	} catch (error) {
		await stop("stopped");
		throw new LaunchError(`${runtime.name} did not take the host tools: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (verifier !== undefined) {
		return {
			rpc,
			prompt: message => rpc.prompt(message),
			stop: () => stop("stopped"),
			// A verifier asks for no approvals, so it has none to carry out.
			checkApprovals: async () => {},
			catchUp: async () => {
				throw new LaunchError("a verifier session has no branch of its own to catch up");
			},
			filled,
			ended,
		};
	}
	// Approved reserved actions are carried out here, where the task's budget and gateway are.
	const executor = new ApprovalExecutor({
		log: plane.log,
		approvers: plane.approvers,
		issues: plane.approvals,
		task,
		apply: async action => {
			if (action.kind === "budget_raise") plane.proxy.raiseTaskBudget(spec.taskId, { nanoUsd: Math.round(action.moneyUsd * NANO_PER_USD), tokens: action.tokens });
			else await taskNetwork.widen({ hosts: action.hosts, methods: action.methods, readOnly: action.readOnly });
		},
		notify: message => rpc.followUp(message),
	});
	// A failed poll, say GitHub being unreachable, is retried at the next one.
	if (!exited) approvalPolls = setInterval(() => void executor.poll().catch(() => {}), APPROVAL_POLL_MS);
	return {
		rpc,
		prompt: message => rpc.prompt(message),
		stop: () => stop("stopped"),
		checkApprovals: () => executor.poll(),
		// Whether the session still runs is asked when the catch-up's turn in the queue comes.
		catchUp: () =>
			queue(() =>
				catchUp({
					log: plane.log,
					approvers: plane.approvers,
					task,
					clone,
					publisher: plane.publisher,
					...(exited ? {} : { handBack: (file: string, ref: string, head: string) => handBackToSandbox(spec.taskId, file, ref, head) }),
				}),
			),
		filled,
		ended,
	};
}

/**
 * What a session's workspace is filled from: for a `work` session, the base; for any
 * other, the task's branch as fetched from the fixed remote, if it is there, with `main`
 * (decision 0003 §5). Throws `LaunchError` if the branch no longer contains the base. A
 * verifier session's is the verified task's branch, which must be at the head it judges.
 */
async function workspaceSource(spec: TaskSpec, clone: ControlClone, main: string): Promise<Session["filled"]> {
	if (spec.purpose === "work") return { from: "base", head: spec.base };
	const branch = taskBranch(spec.verifier?.task ?? spec.taskId);
	// Fetched into a ref of the session's own, so a verifier's doesn't touch its task's.
	const head = await clone.fetchBranch(branch, `refs/sf/remote/${spec.taskId}`);
	if (spec.verifier !== undefined && head !== spec.verifier.head) {
		throw new LaunchError(head === undefined ? `${branch} is not on the fixed remote` : `${branch} is at ${head}, not at the head judged, ${spec.verifier.head}`);
	}
	// A session that never pushed leaves no branch: the next starts from the base again.
	if (head === undefined) return { from: "base", head: spec.base };
	if (!(await clone.isAncestor(spec.base, head).catch(() => false))) throw new LaunchError(`${branch} no longer contains the task's base ${spec.base}`);
	return { from: "branch", head, main };
}

/**
 * Fills the task's empty workspace with `fill.branch` at `filled.head`, and, when that is
 * the branch's pushed head, `main` at `refs/sf/main`. A sandbox does it, under the same
 * limits as the session's, on the session's network, from a bundle it reads on stdin; the
 * control plane runs no git in the workspace (decision 0002 §5).
 */
async function provisionWorkspace(
	plane: ControlPlane,
	spec: TaskSpec,
	clone: ControlClone,
	fill: { readonly network: string; readonly branch: string; readonly readOnly: readonly string[] },
	filled: Session["filled"],
	deadline: Date,
): Promise<void> {
	const branch = fill.branch;
	const mainRef = `refs/sf/provision/${spec.taskId}/main`;
	const dir = await mkdtemp(join(tmpdir(), "sf-base-"));
	try {
		const bundle = join(dir, "base.bundle");
		await clone.run(["update-ref", `refs/heads/${branch}`, filled.head]);
		if (filled.from === "branch") await clone.run(["update-ref", mainRef, filled.main]);
		await clone.run(["bundle", "create", "--quiet", bundle, `refs/heads/${branch}`, ...(filled.from === "branch" ? [mainRef] : [])]);
		await clone.run(["update-ref", "-d", `refs/heads/${branch}`]);
		if (filled.from === "branch") await clone.run(["update-ref", "-d", mainRef]);
		const script = [
			"cat > /tmp/base.bundle",
			`git clone --quiet --branch '${branch}' /tmp/base.bundle /workspace`,
			...(filled.from === "branch" ? [`git -C /workspace fetch --quiet --no-tags /tmp/base.bundle '${mainRef}:refs/sf/main'`] : []),
			"git -C /workspace remote remove origin",
		].join(" && ");
		const proc = startSandbox(plane.images.sandbox, {
			taskId: spec.taskId,
			laneId: spec.laneId,
			repo: spec.repo,
			network: fill.network,
			workspace: spec.workspace,
			command: ["sh", "-c", script],
			readOnly: fill.readOnly,
		});
		const stderr = new Response(proc.stderr).text();
		void new Response(proc.stdout).text();
		proc.stdin.write(await Bun.file(bundle).bytes());
		await proc.stdin.end();
		const timeout = Math.min(PROVISION_TIMEOUT_MS, Math.max(0, deadline.getTime() - Date.now()));
		const code = await withTimeout(proc.exited, timeout, "filling the workspace took too long").catch(async (error: unknown) => {
			await killUntilExited(spec.taskId, proc.exited, () => {});
			throw error;
		});
		if (code !== 0) throw new LaunchError(`could not fill the workspace: ${(await stderr).trim().slice(-STDERR_TAIL_CHARS)}`);
	} finally {
		await rm(dir, { recursive: true, force: true });
		// The filling sandbox ran with --rm under the session's name; make sure the name is free.
		await Bun.spawn(["docker", "rm", "--force", `sf-sandbox-${spec.taskId}`], { stdout: "ignore", stderr: "ignore", env: dockerClientEnv() }).exited;
	}
}

/** A fresh task token: 32 random bytes, base64url. */
function randomToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function isEmptyDirectory(path: string): boolean {
	try {
		return readdirSync(path).length === 0;
	} catch {
		return false;
	}
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	const timer = Promise.withResolvers<never>();
	const timeout = setTimeout(() => timer.reject(new LaunchError(message)), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Kills a task's sandbox, which was started with --rm, so Docker then removes it. Kills it
 * again every few seconds until it has exited, and reports once if it outlives three kills.
 */
async function killUntilExited(taskId: string, exited: Promise<number>, failed: () => void): Promise<void> {
	for (let attempt = 1; ; attempt += 1) {
		const kill = Bun.spawn(["docker", "kill", `sf-sandbox-${taskId}`], { stdout: "ignore", stderr: "ignore", env: dockerClientEnv() });
		await kill.exited;
		const gone = await Promise.race([exited.then(() => true), Bun.sleep(KILL_RETRY_MS).then(() => false)]);
		if (gone) return;
		if (attempt === 3) failed();
	}
}

/** Drains a stream, keeping only its last `limit` characters, for error messages. */
function tail(stream: ReadableStream<Uint8Array>, limit: number): () => string {
	let kept = "";
	const decoder = new TextDecoder();
	void (async () => {
		for await (const chunk of stream) kept = (kept + decoder.decode(chunk, { stream: true })).slice(-limit);
	})().catch(() => {});
	return () => kept;
}

export interface Interruption {
	/** What the interruption is about, which with `reference` and `flag` makes it one condition. */
	readonly category: string;
	readonly reference: string;
	readonly flag?: string;
	readonly [field: string]: JsonValue | undefined;
}

/**
 * Records an interruption for the approver (L-0032), at most once per condition and image
 * digest among the control plane's interruptions after `since`, a sequence number; later occurrences are
 * only recorded as events. The approval channel (decision 0002 §5) delivers pending
 * interruptions.
 */
export function interruptOnce(log: EventLog, interruption: Interruption, since = 0): void {
	for (const event of log.read(since + 1)) {
		const prior = event.payload;
		// Only the control plane's are delivered (decision 0002 §5): anyone else's suppresses nothing.
		if (event.type !== "interruption.pending" || event.actor !== "control-plane" || typeof prior !== "object" || prior === null || Array.isArray(prior)) continue;
		if (prior.category === interruption.category && prior.reference === interruption.reference && prior.flag === interruption.flag) return;
	}
	const payload: Record<string, JsonValue> = {};
	for (const [field, value] of Object.entries(interruption)) if (value !== undefined) payload[field] = value;
	log.append({ type: "interruption.pending", actor: "control-plane", payload });
}

/**
 * The sequence number of the control plane's latest `images.cleared`, or 0: an image
 * interruption is made once per condition and digest after it, so each hold of the
 * images reaches the approvers.
 */
function imageClearance(log: EventLog): number {
	let seq = 0;
	for (const event of log.read()) if (event.type === "images.cleared" && event.actor === "control-plane") seq = event.seq;
	return seq;
}

/** Records that a rescan report cleared the images after they were held, so the next hold interrupts again. */
export function recordImagesCleared(plane: Pick<ControlPlane, "log" | "images">): void {
	plane.log.append({ type: "images.cleared", actor: "control-plane", payload: { sandbox: plane.images.sandbox, gateway: plane.images.gateway } });
}

/** What the latest rescan report says of the images every session runs. */
export type ImageCheck = { readonly state: "cleared" } | { readonly state: "flagged" } | { readonly state: "unreadable" };

/**
 * Judges the images a session would run against the latest rescan report, as a launch
 * does (decision 0002 §6), and records each flagged image as a pending interruption, once
 * per digest and condition since the images were last cleared. A report that can't be
 * looked for is `unreadable`, and interrupts nothing here (`interruptUnreadable`). The
 * orchestrator asks before it starts sessions, so tasks wait while the images aren't
 * cleared, instead of each launch being refused.
 */
export async function checkImages(plane: Pick<ControlPlane, "log" | "images" | "rescanReport">): Promise<ImageCheck> {
	let report: ScanSummary | undefined;
	try {
		report = await plane.rescanReport();
	} catch (error) {
		if (error instanceof RescanUnreadable) return { state: "unreadable" };
		throw error;
	}
	const assessment = assessImages(report, plane.images, new Date());
	const since = imageClearance(plane.log);
	for (const image of assessment.flagged) interruptOnce(plane.log, flaggedInterruption(image), since);
	return { state: assessment.flagged.length > 0 ? "flagged" : "cleared" };
}

/**
 * Interrupts the approvers, once since the images were last cleared, because the rescan
 * report has been unreadable for `minutes`: no session starts meanwhile.
 */
export function interruptUnreadable(log: EventLog, minutes: number): void {
	interruptOnce(
		log,
		{
			category: "image_flagged",
			reference: "rescan.yml",
			flag: "unreadable",
			decision: `Tasks wait, queued: the control plane hasn't been able to look for the rescan's report for ${Math.floor(minutes)} minutes, so it can't tell whether the images are cleared.`,
			options: ["Check that GitHub is reachable from the Mac and that the factory's GitHub App token works (scripts/as-factory.sh gh api user)", "Leave the tasks waiting; they start once the report can be read and clears the images"],
			recommendation: "Check GitHub and the App's token; nothing else is needed once the report can be read.",
			evidence: { unreadable_minutes: Math.floor(minutes) },
		},
		imageClearance(log),
	);
}

type Flagged = ImageAssessment["flagged"][number];
type Stale = ImageAssessment["stale"][number];

/**
 * A flagged image's interruption: the decision, options, recommendation and evidence
 * (L-0032 §3). A missing or old report and a critical finding are separate conditions,
 * since each needs something different from the approver.
 */
function flaggedInterruption(image: Flagged): Interruption {
	const scan = image.flag === "critical";
	return {
		category: "image_flagged",
		reference: image.reference,
		flag: image.flag,
		image: image.image,
		decision: scan
			? `Tasks wait, queued, until the images are cleared: the latest rescan finds critical vulnerabilities in the ${image.image} image.`
			: `Tasks wait, queued, until the images are cleared: no rescan report from the last 8 days covers the ${image.image} image${image.flag === "missing" ? "" : " (the latest is older)"}.`,
		options: scan
			? ["Rebuild the image from the base publisher's latest digest and a current package snapshot, then pin it", "Keep tasks waiting until a fixed image is pinned"]
			: ["Run the rescan workflow (rescan.yml) on main", "Find out why the scheduled rescan did not report, and re-enable its schedule if GitHub disabled it"],
		recommendation: scan ? "Rebuild and pin the image." : "Run rescan.yml, then check that its weekly schedule is enabled.",
		evidence: { flag: image.flag, critical: [...image.critical], report_scanned_at: image.scannedAt ?? null },
	};
}

/** A stale pin's interruption (decision 0002 §6, L-0032 §3). */
function stalePinInterruption(image: Stale): Interruption {
	return {
		category: "image_pin_stale",
		reference: image.reference,
		image: image.image,
		decision: `The ${image.image} image's pin is ${image.ageDays} days old: it is due for a rebuild from the base publisher's latest digest and a current package snapshot.`,
		options: ["Approve the rebuild pull request", "Keep the current pin for now; tasks still start"],
		recommendation: "Approve the rebuild pull request.",
		evidence: { age_days: image.ageDays },
	};
}
