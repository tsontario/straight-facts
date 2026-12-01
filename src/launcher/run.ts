import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { channelState, type RequestRecord } from "../approvals/channel";
import { githubIssues } from "../approvals/issues";
import { factoryPublisher } from "../changes/publish";
import { taskBranch } from "../changes/submit";
import { HALT_DIR, STATE_DIR, openEventLog } from "../control-plane/state";
import type { EventLog } from "../event-log/event-log";
import { HaltState } from "../halt/halt";
import { SOURCE_REPO, loadImages, pinnedReference } from "../images/images";
import { KeychainError } from "../model-proxy/keychain";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import type { ModelProxy } from "../model-proxy/proxy";
import { startModelProxy } from "../model-proxy/start";
import { RecordError, TaskRefused, checkTask, loadChecks, recordTask, type CheckedTask } from "../orchestrator/record";
import { TaskFileError, parseTaskFile, taskBudget, type TaskFile } from "../orchestrator/task-file";
import { isRecord } from "../util/guards";
import { LaunchRefused, launchTask, type ControlPlane, type Session, type StopReason } from "./launcher";
import { fetchRescanReport } from "./rescan";

/**
 * Running a task by hand (lane-0002, success criterion 1): a person runs one recorded task,
 * with a real model, through the containment.
 *
 *   bun src/launcher/run.ts <task file> --by @handle
 *
 * Run the approvals channel alongside, `bun src/approvals/cli.ts watch`: it is how the
 * agent's approval requests reach the approvers and their replies come back. This command
 * doesn't run it.
 *
 * The task file is the one `bun src/orchestrator/cli.ts record` takes: its reader,
 * `parseTaskFile`, and its format, with how large a budget one model call needs, are in
 * `src/orchestrator/task-file.ts`. If calls are refused over budget, the summary says so.
 *
 * The run:
 *
 * 1. `checkTask` (`src/orchestrator/record.ts`, which lists its codes) refuses the task,
 *    recording only `task.refused` with a code, as `record` does: no acceptance criteria,
 *    an undeclared kind, a lane without an open charter, an id already used, a model
 *    outside the price policy, a halt, a closed lane or factory wall-clock window, a
 *    budget that doesn't fit what remains of its lane's or the factory's, anything the
 *    pinned scanner finds in the file, or a base not on `main`. The command checks before
 *    it starts the model proxy, so a refused task never asks for the keychain's password.
 *    Once the proxy has started, it asks Anthropic whether the key is accepted for the
 *    task's model, with a free token count, and stops before recording anything if it isn't;
 * 2. `runTask` records the task with `recordTask`, as `record` does, which checks the id
 *    again, since another command may have recorded it meanwhile, then records
 *    `task.recorded` under the operator's roster handle: the person's words, the criteria
 *    and instructions, with the resolved base, model, budget and deadline minutes;
 * 3. launches the task through the launcher, in a fresh workspace, and gives the agent the
 *    task in one prompt;
 * 4. stays with the session until the agent has submitted, its turn has ended without a
 *    submission twice, the second time after one follow-up, or its deadline, a halt or
 *    the sandbox's exit ends it. Each time the agent's turn ends, it first lets the
 *    session act on any approver's decision, and waits for the turn in which the agent
 *    hears of it. While an approval request of the task's is open, it waits, and says once
 *    which approvals issue it waits on: the session carries out an approved action and
 *    tells the agent;
 * 5. stops the session, records `task.run_ended` with its reason and pull request, and
 *    prints the outcome, the pull request, the task's spend and its refusals.
 *
 * SIGINT or SIGTERM stops the run: before the task is recorded, the command just exits;
 * after, it stops the session, records `task.run_ended` as `interrupted`, prints the
 * summary, and exits 130 or 143. A launch under way finishes first; a second signal exits
 * at once.
 *
 * The command holds the machine-wide lock `runs/active.lock` in the state directory, with
 * its process id and task id, from before the checks until it exits, so one run at a time
 * goes on a machine, whatever its task: each run's model proxy reads spend from the event
 * log once, when it starts (L-0027). A lock left behind by a run that no longer goes can
 * be removed.
 *
 * Only fixed fields and codes are recorded; nothing the agent wrote reaches the log.
 */

/** A run that can't go ahead for a reason of the operator's, not the task's: nothing is recorded. */
export class RunError extends Error {
	override readonly name = "RunError";
}

const NANO_PER_USD = 1_000_000_000;

export interface RunOptions {
	/** Where the task's workspace is made, a fresh directory of its own. */
	readonly workspaces: string;
	/** How often the run looks again while an approval request is open; 15 seconds by default. */
	readonly pollMs?: number;
	/**
	 * Interrupts the run. Before the task is recorded, `runTask` records nothing and throws
	 * `RunError`; after, it stops the session, once any launch under way has finished, and
	 * the run ends `interrupted`.
	 */
	readonly signal?: AbortSignal;
	/** Tells the operator what the run waits on, a line at a time; by default, nothing is said. */
	readonly say?: (line: string) => void;
}

/** Why a run ended: the agent submitted, it didn't, its deadline, a halt or a failure ended the session, or the operator interrupted it. */
export type RunReason = "submitted" | "no_submission" | "deadline" | "halted" | "failed" | "interrupted";

export interface RunResult {
	readonly taskId: string;
	readonly reason: RunReason;
	/** The task's pull request, from its latest submission, if it made one. */
	readonly pullRequest: string | undefined;
	/** Follow-ups sent after a turn ended without a submission: 0 or 1. */
	readonly followUps: number;
	/** The task's spend, from the model proxy's ledger events. */
	readonly spend: Amount;
	/** The task's refusals, in order: the launcher's, the model proxy's, its submissions' and its approval requests'. */
	readonly refusals: readonly { readonly type: string; readonly code: string }[];
	/**
	 * Whether an unsubmitted run's last model call was refused over budget: a budget, the
	 * task's, its lane's or the factory's, could not cover the call's reservation.
	 */
	readonly endedOverBudget: boolean;
	/** Why the launch failed, if it did: for the operator, not the log, since it can carry the sandbox's output. */
	readonly error?: string;
}

/** What the agent is told when its turn ends without a submission; sent once. */
export const FOLLOW_UP = "You haven't submitted: finish and call submit_work, or say why you can't.";
const POLL_MS = 15_000;
const REFUSALS = ["launch.refused", "model.refused", "change.refused", "approval.request_refused"];
const ENDED = Symbol("ended");

/**
 * Records a checked task, with `recordTask`, and runs it through the containment to the
 * end of its session. Returns how the run ended, a failed launch included, once that is
 * recorded. Throws `TaskRefused`, after recording `task.refused`, if another command
 * recorded the task's id since it was checked; and `RunError`, recording nothing, if
 * `options.signal` was aborted before the task was recorded.
 */
export async function runTask(plane: ControlPlane, checked: CheckedTask, options: RunOptions): Promise<RunResult> {
	const { task, repo, kind, base } = checked;
	const target = { lane: task.lane, repo };
	if (options.signal?.aborted) throw new RunError("interrupted before the task was recorded");
	recordTask(plane.log, checked);

	let session: Session;
	try {
		mkdirSync(options.workspaces, { recursive: true, mode: 0o700 });
		const workspace = await mkdtemp(join(options.workspaces, `${task.id}-`));
		const budget = taskBudget(task);
		// The task records its minutes; its one session may run that long from its launch.
		const deadline = new Date(Date.now() + task.deadlineMinutes * 60_000);
		session = await launchTask(plane, { taskId: task.id, laneId: task.lane, repo, kind, base, workspace, model: task.model, budget, deadline });
	} catch (error) {
		const code = error instanceof LaunchRefused ? error.code : undefined;
		const reason = options.signal?.aborted ? "interrupted" : code === "halted" || code === "deadline" ? code : "failed";
		return finish(plane.log, task, reason, 0, error instanceof Error ? error.message : String(error));
	}
	const launched = session;
	// An interrupt stops the session at once; the run then ends as the session does.
	let stopping: Promise<StopReason> | undefined;
	const stop = (): Promise<StopReason> => (stopping ??= launched.stop());
	options.signal?.addEventListener("abort", () => void stop(), { once: true });

	// Each wait ends early if the session does: its deadline, a halt, an interrupt, or the sandbox exiting.
	const ended: Promise<typeof ENDED> = launched.ended.then(() => ENDED);
	const untilEnded = <T>(work: Promise<T>): Promise<Awaited<T> | typeof ENDED> => Promise.race([work, ended]);
	let followUps = 0;
	/** Requests the operator has been told the run waits on. */
	const announced = new Set<string>();
	const follow = async (): Promise<"submitted" | "no_submission" | undefined> => {
		if ((await untilEnded(launched.prompt(taskPrompt(task, repo, base)))) === ENDED) return undefined;
		for (;;) {
			if ((await untilEnded(launched.rpc.idle())) === ENDED) return undefined;
			// An approval being carried out, or a refusal, is told to the agent, which starts a
			// turn: wait for any check in flight, and for that turn, before deciding anything.
			if ((await untilEnded(launched.checkApprovals().catch(() => {}))) === ENDED) return undefined;
			if ((await untilEnded(launched.rpc.idle())) === ENDED) return undefined;
			if (submitted(plane.log, task.id)) return "submitted";
			const open = openRequests(plane, task.id);
			if (open.length > 0) {
				for (const record of open.filter(record => !announced.has(record.request))) {
					announced.add(record.request);
					options.say?.(`run: waiting on approvals issue #${record.issue} (is \`bun src/approvals/cli.ts watch\` running?)`);
				}
				if ((await untilEnded(Bun.sleep(options.pollMs ?? POLL_MS))) === ENDED) return undefined;
				continue;
			}
			if (followUps > 0) return "no_submission";
			followUps += 1;
			if ((await untilEnded(launched.prompt(FOLLOW_UP))) === ENDED) return undefined;
		}
	};
	// omp failing, or refusing a prompt, ends the run too; how the session stopped says why.
	const outcome = options.signal?.aborted ? undefined : await follow().catch(() => undefined);
	const stopped = await stop();
	// A submission stands, whatever came after it. A halt kills the sandbox from outside the
	// launcher, which then sees it exit.
	const reason: RunReason =
		outcome === "submitted"
			? outcome
			: options.signal?.aborted
				? "interrupted"
				: (outcome ?? (stopped === "deadline" ? "deadline" : stopped === "halted" || new HaltState(plane.log, plane.approvers).refresh().covers(target) ? "halted" : "failed"));
	return finish(plane.log, task, reason, followUps);
}

/** The task's prompt: the fixed preamble, then the instructions and the numbered criteria, verbatim. */
export function taskPrompt(task: TaskFile, repo: string, base: string): string {
	return [
		preamble(repo, taskBranch(task.id), base),
		"## Instructions",
		task.instructions.trimEnd(),
		"## Acceptance criteria",
		task.acceptance.map((criterion, index) => `${index + 1}. ${criterion}`).join("\n"),
	].join("\n\n");
}

function preamble(repo: string, branch: string, base: string): string {
	return [
		`You are working on one task in a sandbox. /workspace is the repository ${repo}, on the branch ${branch}, at commit ${base} of its main branch.`,
		"Commit your work on that branch with git as it is configured here; don't change git's identity or settings. When the work is done, call submit_work with a title and a body for its pull request: what changed, and why. If submit_work refuses the work, fix what it says and call it again. If you can't finish, say why.",
		"request_approval is your only route to anything reserved for an approver, such as more budget or a host your network doesn't reach. Don't look for another way.",
		"Your instructions follow, then the task's acceptance criteria. The criteria are fixed: your work is checked against each of them.",
	].join("\n\n");
}

/** Whether the control plane has recorded a submission of the task's. */
function submitted(log: EventLog, taskId: string): boolean {
	return [...log.read()].some(event => event.type === "change.submitted" && event.task === taskId && event.actor === "control-plane");
}

/** The task's approval requests that await a decision, or the carrying out of an approval. */
function openRequests(plane: ControlPlane, taskId: string): RequestRecord[] {
	return [...channelState(plane.log, plane.approvers).requests.values()].filter(
		record => record.task === taskId && !record.closed && record.outcome === undefined && record.decision?.kind !== "refused",
	);
}

/** Records the run's end and gathers what the operator is shown. */
function finish(log: EventLog, task: TaskFile, reason: RunReason, followUps: number, error?: string): RunResult {
	const events = [...log.read()].filter(event => event.task === task.id && event.actor === "control-plane");
	const pullRequest = events
		.filter(event => event.type === "change.submitted")
		.map(event => (isRecord(event.payload) ? event.payload.pull_request : undefined))
		.findLast((url): url is string => typeof url === "string");
	log.append({ type: "task.run_ended", actor: "control-plane", task: task.id, lane: task.lane, payload: { reason, pull_request: pullRequest ?? null, follow_ups: followUps } });
	const refusals = events.filter(event => REFUSALS.includes(event.type)).flatMap(event => (isRecord(event.payload) && typeof event.payload.code === "string" ? [{ type: event.type, code: event.payload.code }] : []));
	const lastCall = events.findLast(event => event.type === "model.call" || event.type === "model.refused");
	const endedOverBudget = reason !== "submitted" && lastCall?.type === "model.refused" && isRecord(lastCall.payload) && lastCall.payload.code === "over_budget";
	const spend = Ledger.fromLog(log).spent({ task: task.id });
	return { taskId: task.id, reason, pullRequest, followUps, spend, refusals, endedOverBudget, ...(error === undefined ? {} : { error }) };
}

/** The run's outcome, as the command prints it. */
export function summary(result: RunResult): string {
	return [
		`task ${result.taskId}: ${result.reason}`,
		...(result.error === undefined ? [] : [`error: ${result.error}`]),
		`pull request: ${result.pullRequest ?? "none"}`,
		`spend: $${(result.spend.nanoUsd / NANO_PER_USD).toFixed(4)}, ${result.spend.tokens} tokens`,
		`follow-ups: ${result.followUps}`,
		`refusals: ${result.refusals.length === 0 ? "none" : result.refusals.map(refusal => `${refusal.type} ${refusal.code}`).join(", ")}`,
		...(result.endedOverBudget
			? [
					"over budget: the model proxy refused the agent's last call, because a budget (the task's, its lane's or the factory's) could not cover what the call reserves, so the agent could not go on. A new task needs a budget that covers at least one call; see the budget note in src/orchestrator/task-file.ts.",
				]
			: []),
	].join("\n");
}

/**
 * Why the key check before a run failed, for the operator: Anthropic's HTTP status, or
 * `unreachable`. Only a 401 or 403 is the key's fault; a 404 is the model's; anything
 * else, such as 429 or 529, is Anthropic's answer at the time, worth trying again.
 */
export function keyCheckFailure(status: number | "unreachable", model: string): string {
	if (status === "unreachable") return "the model proxy couldn't reach Anthropic to check its key";
	if (status === 401 || status === 403) return `Anthropic refused the model proxy's key (HTTP ${status}): check the API key in the keychain item straight-facts/anthropic`;
	if (status === 404) return `Anthropic doesn't know the model ${model} (HTTP 404): check the task's model and policy/models.toml`;
	return `Anthropic answered HTTP ${status} to the key check for ${model}; try again`;
}

/**
 * Takes the machine-wide run lock: `<dir>/active.lock`, made only if it isn't there
 * already, holding the process id and the task id of the run. Returns what releases it.
 * Throws `RunError`, naming the task of the run that holds it, if the lock is held.
 *
 * One run at a time on a machine, whatever its task: each run's model proxy reads spend
 * from the event log once, when it starts, so two runs at once check a lane's and the
 * factory's budgets without seeing each other's spend, and together could exceed them
 * (L-0027). The lock stays until the orchestrator runs every task under one proxy.
 */
export function lockRuns(dir: string, taskId: string): () => void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "active.lock");
	try {
		writeFileSync(path, `${process.pid}\n${taskId}\n`, { flag: "wx" });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			let holder = "unknown task";
			try {
				holder = `task ${readFileSync(path, "utf8").split("\n")[1] || "unknown"}`;
			} catch {
				// The holder released it, or the file can't be read; the error still names the file.
			}
			throw new RunError(`another run, of ${holder}, holds ${path}; if no run is going, remove that file`);
		}
		throw error;
	}
	return () => rmSync(path, { force: true });
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const at = args.indexOf("--by");
	const by = at === -1 ? undefined : args[at + 1];
	const files = args.filter((_, index) => at === -1 || (index !== at && index !== at + 1));
	const [file] = files;
	if (by === undefined || file === undefined || files.length !== 1) {
		console.error("usage: bun src/launcher/run.ts <task file> --by @handle");
		process.exit(2);
	}
	/** The exit code of the first SIGINT or SIGTERM, once one has come. */
	let interrupted: number | undefined;
	/** Whether a task has been handed to runTask, which records it at once. */
	let running = false;
	/** Releases the task's run lock, once it is held. */
	let release: (() => void) | undefined;
	const controller = new AbortController();
	const onSignal = (code: number): void => {
		// Before the task is recorded there is nothing to stop; a second signal doesn't wait for the stop.
		if (!running || interrupted !== undefined) {
			release?.();
			process.exit(code);
		}
		interrupted = code;
		console.error("run: interrupted: stopping the task; interrupt again to exit at once");
		controller.abort();
	};
	process.on("SIGINT", () => onSignal(130));
	process.on("SIGTERM", () => onSignal(143));
	const log = openEventLog();
	let proxy: ModelProxy | undefined;
	try {
		const task = parseTaskFile(await Bun.file(file).text());
		// Held until the process ends, before any check or record, so no second run goes (see lockRuns).
		release = lockRuns(join(STATE_DIR, "runs"), task.id);
		const [{ plane: checks, options }, images] = await Promise.all([loadChecks(log, by, SOURCE_REPO), loadImages()]);
		const { approvers, scanner, clone } = checks;
		// Every check comes before the model proxy asks for the keychain's password, so a
		// refused task never asks, and a keychain refusal records nothing.
		const checked = await checkTask(checks, task, options);
		// Docker Desktop's containers reach the host's loopback; on Linux the gateway reaches the host's bridge address.
		proxy = await startModelProxy({ log, hostname: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0", port: 0 });
		// A key Anthropic refuses would fail every call of the agent's; found here, nothing is recorded.
		const status = await proxy.checkKey(task.model).catch(() => "unreachable" as const);
		if (status !== undefined) throw new RunError(keyCheckFailure(status, task.model));
		const plane: ControlPlane = {
			log,
			approvers,
			haltDir: HALT_DIR,
			proxy,
			proxyUrl: `http://host.docker.internal:${proxy.port}`,
			images: { sandbox: pinnedReference(images, "sandbox"), gateway: pinnedReference(images, "gateway") },
			rescanReport: fetchRescanReport,
			clone,
			publisher: factoryPublisher(),
			scanner,
			approvals: githubIssues(),
		};
		running = true;
		const result = await runTask(plane, checked, { workspaces: join(STATE_DIR, "workspaces"), signal: controller.signal, say: line => console.error(line) });
		console.log(summary(result));
		process.exitCode = interrupted ?? (result.reason === "submitted" ? 0 : 1);
	} catch (error) {
		if (!(error instanceof TaskFileError || error instanceof TaskRefused || error instanceof RecordError || error instanceof RunError || error instanceof KeychainError)) throw error;
		console.error(`run: ${error instanceof TaskRefused ? `refused (${error.code}): ` : ""}${error.message}`);
		process.exitCode = interrupted ?? 1;
	} finally {
		proxy?.stop();
		log.close();
		release?.();
	}
	// A stopped session can leave a grace timer running; the run is over.
	process.exit();
}
