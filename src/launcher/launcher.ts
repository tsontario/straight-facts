import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import type { GatewayProfile } from "../gateway/config";
import { HaltState, writeHaltFile } from "../halt/halt";
import type { ImageName } from "../images/images";
import type { Amount } from "../model-proxy/policy";
import type { ModelProxy } from "../model-proxy/proxy";
import { startTaskNetwork, type TaskNetwork } from "../sandbox/network";
import { dockerClientEnv, startSandbox, validateTask } from "../sandbox/sandbox";
import { OmpRpc, type PromptOutcome } from "./rpc";
import { assessImages, type ImageAssessment, type ScanSummary } from "./rescan";

/**
 * The launcher (decision 0002 §1, build step 5): the only way an agent session starts,
 * verifiers included. For each task it:
 *
 * 1. refuses it if a halt covers its lane or repository (§4);
 * 2. refuses it unless the latest rescan report clears both images it would run, and
 *    records a pin more than 31 days old (§6);
 * 3. rewrites the halt file, registers a fresh task token with the model proxy, and
 *    starts the task's gateway and sandbox, where omp runs in RPC mode (§1, §2);
 * 4. records `sandbox.started` and `sandbox.stopped`, with the wall time sandbox spend is
 *    computed from (L-0027 §6), and kills the task at its deadline.
 *
 * The task token goes to the gateway only; the sandbox never sees it. A flagged or stale
 * image is recorded as a pending interruption, once per digest (L-0032), for the approval
 * channel to deliver.
 */

export interface ControlPlane {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly haltDir: string;
	readonly proxy: Pick<ModelProxy, "registerTask" | "unregisterTask">;
	/** The model proxy as a task's gateway reaches it: `http://host:port`. */
	readonly proxyUrl: string;
	/** The image references every task runs; in production, the pinned digests. */
	readonly images: Readonly<Record<ImageName, string>>;
	/** The latest rescan report, read before each task; undefined when there is none. */
	readonly rescanReport: () => Promise<ScanSummary | undefined>;
	readonly now?: () => Date;
}

export interface TaskSpec {
	readonly taskId: string;
	readonly laneId: string;
	readonly repo: string;
	/** The task's workspace on the host: the only host path the sandbox mounts. */
	readonly workspace: string;
	readonly profile: GatewayProfile;
	/** A model in the price policy, which the model proxy enforces. */
	readonly model: string;
	readonly budget: Amount;
	/** When the control plane kills the task. */
	readonly deadline: Date;
}

export type StopReason = "exited" | "stopped" | "deadline";

export interface Session {
	/** omp's RPC channel, for commands beyond prompting. */
	readonly rpc: OmpRpc;
	prompt(message: string): Promise<PromptOutcome>;
	/** Ends the session, and with it the task's sandbox, gateway and networks. */
	stop(): Promise<StopReason>;
	/** Settles once the sandbox has exited and the task is cleaned up, with why it ended. */
	readonly ended: Promise<StopReason>;
}

export type RefusalCode = "halted" | "image_flagged";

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
const STDERR_TAIL_CHARS = 4096;

export async function launchTask(plane: ControlPlane, spec: TaskSpec): Promise<Session> {
	validateTask(spec);
	if (!MODEL.test(spec.model)) throw new LaunchError(`not a model id: ${JSON.stringify(spec.model)}`);
	const now = plane.now?.() ?? new Date();
	if (spec.deadline.getTime() <= now.getTime()) throw new LaunchError("the task's deadline has passed");
	const record = (type: string, payload: JsonValue): void => {
		plane.log.append({ type, actor: "control-plane", task: spec.taskId, lane: spec.laneId, payload });
	};

	if (new HaltState(plane.log, plane.approvers).refresh().covers({ lane: spec.laneId, repo: spec.repo })) {
		record("launch.refused", { code: "halted" });
		throw new LaunchRefused("halted", `a halt covers lane ${spec.laneId} or ${spec.repo}`);
	}
	const assessment = assessImages(await plane.rescanReport(), plane.images, now);
	for (const image of assessment.stale) {
		record("image.pin_stale", { image: image.image, reference: image.reference, age_days: image.ageDays });
		interruptOnce(plane.log, "image_pin_stale", image.reference, stalePinInterruption(image));
	}
	if (assessment.flagged.length > 0) {
		for (const image of assessment.flagged) interruptOnce(plane.log, "image_flagged", image.reference, flaggedInterruption(image));
		record("launch.refused", {
			code: "image_flagged",
			images: assessment.flagged.map(image => ({ image: image.image, reference: image.reference, flag: image.flag, critical: [...image.critical] })),
		});
		throw new LaunchRefused("image_flagged", `the latest rescan does not clear ${assessment.flagged.map(image => image.image).join(" and ")}`);
	}

	await writeHaltFile({ log: plane.log, approvers: plane.approvers, haltDir: plane.haltDir });
	const token = randomToken();
	plane.proxy.registerTask({ token, task: spec.taskId, lane: spec.laneId, repo: spec.repo, budget: spec.budget });
	let network: TaskNetwork | undefined;
	let proc: ReturnType<typeof startSandbox>;
	try {
		network = await startTaskNetwork(plane.images.gateway, {
			taskId: spec.taskId,
			laneId: spec.laneId,
			repo: spec.repo,
			profile: spec.profile,
			haltDir: plane.haltDir,
			model: { proxy: plane.proxyUrl, token },
		});
		proc = startSandbox(plane.images.sandbox, {
			taskId: spec.taskId,
			laneId: spec.laneId,
			repo: spec.repo,
			network: network.name,
			workspace: spec.workspace,
			command: ["sf-session", "--model", `anthropic/${spec.model}`],
		});
	} catch (error) {
		plane.proxy.unregisterTask(token);
		await network?.stop();
		throw error;
	}
	const taskNetwork = network;
	const started = performance.now();
	record("sandbox.started", { model: spec.model, sandbox: plane.images.sandbox, gateway: plane.images.gateway, deadline: spec.deadline.toISOString() });

	let reason: StopReason = "exited";
	const stderr = tail(proc.stderr, STDERR_TAIL_CHARS);
	const deadline = setTimeout(() => {
		reason = "deadline";
		void killSandbox(spec.taskId);
	}, spec.deadline.getTime() - now.getTime());
	const ended = proc.exited.then(async code => {
		clearTimeout(deadline);
		plane.proxy.unregisterTask(token);
		await taskNetwork.stop();
		record("sandbox.stopped", { reason, exit_code: code, wall_ms: Math.round(performance.now() - started) });
		return reason;
	});
	const rpc = new OmpRpc(proc.stdin, proc.stdout);
	const stop = async (): Promise<StopReason> => {
		if (reason === "exited") reason = "stopped";
		await Promise.race([rpc.close(), Bun.sleep(STOP_GRACE_MS)]);
		void killSandbox(spec.taskId);
		return ended;
	};

	const ready = Promise.withResolvers<void>();
	const giveUp = setTimeout(() => ready.reject(new LaunchError("omp did not start in time")), READY_TIMEOUT_MS);
	rpc.ready().then(() => ready.resolve(), error => ready.reject(error));
	try {
		await ready.promise;
	} catch (error) {
		await stop();
		throw new LaunchError(`omp did not start: ${error instanceof Error ? error.message : String(error)}\n${stderr()}`);
	} finally {
		clearTimeout(giveUp);
	}
	return { rpc, prompt: message => rpc.prompt(message), stop, ended };
}

/** A fresh task token: 32 random bytes, base64url. */
function randomToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** Kills a task's sandbox; it was started with --rm, so Docker then removes it. */
async function killSandbox(taskId: string): Promise<void> {
	const proc = Bun.spawn(["docker", "kill", `sf-sandbox-${taskId}`], { stdout: "ignore", stderr: "ignore", env: dockerClientEnv() });
	await proc.exited;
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

/**
 * Records an interruption for the approver (L-0032), at most once per condition and image
 * digest; later occurrences are only recorded as events. The approval channel (decision
 * 0002 §5) delivers pending interruptions.
 */
function interruptOnce(log: EventLog, category: string, reference: string, payload: Readonly<Record<string, JsonValue>>): void {
	for (const event of log.read()) {
		const prior = event.payload;
		if (event.type === "interruption.pending" && typeof prior === "object" && prior !== null && !Array.isArray(prior) && prior.category === category && prior.reference === reference) return;
	}
	log.append({ type: "interruption.pending", actor: "control-plane", payload: { category, reference, ...payload } });
}

type Flagged = ImageAssessment["flagged"][number];
type Stale = ImageAssessment["stale"][number];

/** A flagged image's interruption: the decision, options, recommendation and evidence (L-0032 §3). */
function flaggedInterruption(image: Flagged): Record<string, JsonValue> {
	const scan = image.flag === "critical";
	return {
		image: image.image,
		decision:
			image.flag === "critical"
				? `Tasks are refused: the latest rescan finds critical vulnerabilities in the ${image.image} image.`
				: `Tasks are refused: no rescan report from the last 8 days covers the ${image.image} image${image.flag === "missing" ? "" : " (the latest is older)"}.`,
		options: scan
			? ["Rebuild the image from the base publisher's latest digest and a current package snapshot, then pin it", "Keep tasks refused until a fixed image is pinned"]
			: ["Run the rescan workflow (rescan.yml) on main", "Find out why the scheduled rescan did not report, and re-enable its schedule if GitHub disabled it"],
		recommendation: scan ? "Rebuild and pin the image." : "Run rescan.yml, then check that its weekly schedule is enabled.",
		evidence: { flag: image.flag, critical: [...image.critical] },
	};
}

/** A stale pin's interruption (decision 0002 §6, L-0032 §3). */
function stalePinInterruption(image: Stale): Record<string, JsonValue> {
	return {
		image: image.image,
		decision: `The ${image.image} image's pin is ${image.ageDays} days old: it is due for a rebuild from the base publisher's latest digest and a current package snapshot.`,
		options: ["Approve the rebuild pull request", "Keep the current pin for now; tasks still start"],
		recommendation: "Approve the rebuild pull request.",
		evidence: { age_days: image.ageDays },
	};
}
