import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { catchUp, type CatchUpOutcome } from "../changes/catch-up";
import { taskQueue, type TaskQueue } from "../changes/tool";
import type { JsonValue } from "../event-log/canonical-json";
import { HaltState } from "../halt/halt";
import { checkImages, interruptOnce, interruptUnreadable, launchTask, recordImagesCleared, type ControlPlane, type Session, type TaskSpec } from "../launcher/launcher";
import { runInSandbox, type RunResult, type RunSpec } from "../launcher/run-sandbox";
import type { LaneCharter, Window } from "../model-proxy/budgets";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import type { Gate, TaskKind, Taxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import { closingComment, pendingClosingComment, pullRequestEnded } from "./branch-sync";
import { ciOutcome, gatesOn, type HeadGates } from "./gates";
import type { CheckRun, PullRequestState, PullRequests } from "./github";
import type { OrchestratorLimits } from "./policy";
import { windowOpen } from "./record";
import { lostSessions, lostVerifications, removeTaskContainers } from "./restart";
import { runTool, runWallMs } from "./run-tool";
import { driveSession, taskPrompt, type SessionEnd, type StopCause } from "./session";
import { taskState } from "./state";
import { recordedTasks, sessionMinutes, taskHistory, type RecordedTask, type TaskHistory } from "./tasks";
import { submitVerdictTool, verdictFromComment, verdictRecorded } from "./verdict";
import { conflictNote, nextStep, reworkNote, taskProgress, verdictsOf, verifierPrompt, type NextStep, type VerdictRecord, type VerifierBrief } from "./verification";
import { verifierModel, type VerifierPolicy } from "./verifier-policy";

/**
 * The orchestrator (decision 0007 §1, §3, §4, §6): the one process that starts sessions.
 * It holds the only model proxy, so one ledger sees every call of every session, runs the
 * approvals pass, and starts each recorded task's sessions through the launcher, keeping
 * the task's queue of submissions, deliveries and catch-ups across them. Its state is the
 * event log: every pass reads the tasks, their sessions, gates, verifications, holds and
 * spend from it again, and the halt state is refreshed before every start.
 *
 * A pass over the queue, made every `pollMs` and whenever a session or a gate wait ends:
 *
 * 1. stops each running session whose lane's or the factory's wall-clock window has closed
 *    (L-0027 §1); it ends `lane_window` or `factory_window`, and so does its task;
 * 2. starts a catch-up of each task whose branch may be behind `main` (`Branch sync`, below);
 * 3. takes the tasks that run nothing and have no catch-up under way, the highest-priority
 *    lane's first (the charter's `priority`, 1 first), each lane's oldest first, asks
 *    `nextStep` what each needs, and:
 *    - closes it `not_done` with the step's reason, or records `task.verified` for its head;
 *    - closes it `not_done` if its lane has no open charter (`no_lane`, L-0008 §3), its
 *      kind is no longer declared (`undeclared_kind`, L-0009 §1), its lane's or the
 *      factory's window has closed (`lane_window`, `factory_window`), or, for a doer
 *      session, its sessions have used its deadline minutes (`deadline`, L-0027 §1), or,
 *      after its first session, its unspent budget has no money or no tokens left
 *      (`budget`, L-0027 §1);
 *    - while the orchestrator is stopping, starts nothing, and records nothing of the task's;
 *    - to read its gates: holds it, `halted`, while a halt covers it (§6), and otherwise
 *      waits for its `ci` gates' check runs on the head (`readGates`);
 *    - to start a doer session or a verification: while the last rescan report read didn't
 *      clear the images every session runs, or couldn't be read, starts nothing
 *      (`refreshImages` says what is recorded). The report is read only while a task waits
 *      to start, at most every `imagesMs`; until the first read, sessions start, and the
 *      launcher's own check still refuses a flagged image;
 *    - leaves it waiting, after a session or verification that failed or was lost, until a
 *      minute has passed since its end, or five after its second such
 *      (`RETRY_DELAYS_MS`), so a passing outage doesn't spend its retries at once;
 *    - holds it, `halted`, while a halt covers its lane or repository, or the factory
 *      (L-0005); it starts once the halt is lifted;
 *    - leaves it waiting while `policy/orchestrator.toml`'s limits leave no room: sessions
 *      in all, or sessions in its lane, verifier sessions included;
 *    - holds it, `lane_budget` or `factory_budget`, unless what it may spend fits what
 *      remains of its lane's and the factory's budget after their spend and after the
 *      unspent budgets of the sessions running (L-0027 §3): for a doer session, the task's
 *      unspent budget; for a verification, its fixed cap from `tasks/verifier.toml`. The
 *      first such hold of a lane's tasks, or of the factory's, is an interruption (L-0032
 *      §2.3), with the remaining budget and the held tasks as evidence. It starts once it fits;
 *    - otherwise starts its next session, or its verification.
 *
 * `task.held` is recorded once per task and code. A task's unspent budget is its recorded
 * budget, plus every raise an approver approved and its session carried out
 * (`reserved.taken`), less its spend; that sum is also what its session registers with
 * the model proxy, whose ledger counts the task's spend across sessions. A running
 * session's unspent budget is read the same way at each pass, so a raise approved while it
 * runs counts against its lane's and the factory's budget; a running verification's is its
 * cap less its own spend.
 *
 * A doer session records `task.session_started`, with its number, purpose and minutes,
 * before its launch, and `task.session_ended`, with its reason, pull request, minutes used
 * and follow-ups, once it has stopped. Its minutes are the task's deadline minutes less
 * what its earlier sessions used; the launcher kills it when they run out. The first
 * session is `work`; a session after one that failed or was lost is a `retry`; the one
 * session after a failing gate or verdict is a `rework`, whose note says what failed, and
 * so does the note of a retry of it, which counts as the rework; a session after a
 * conflicted catch-up is a `conflict` session, whose note, and a retry's, names the
 * conflict (decision 0007 §5). Every session after the first starts from the branch's
 * head, if the branch was pushed, with `main` at `refs/sf/main` (decision 0003 §5). Then:
 *
 * - `submitted`: the task's gates are read, and then it is verified;
 * - `failed` or `lost`: the task is queued again, to be retried after the delay above,
 *   unless it was its third such session, when it closes `not_done`, reason `failed`;
 * - `image_flagged`, the launcher having refused the launch because the latest rescan
 *   report doesn't clear the images: the task is queued again, with no retry spent, and no
 *   session starts until a report read later clears them;
 * - any other reason closes it `not_done` with that reason: `no_submission`, `deadline`,
 *   `budget`, `halted` (L-0005 §4: the control plane doesn't resume an agent's work a
 *   halt stopped), `interrupted`, `lane_window` or `factory_window`.
 *
 * Gates (decision 0007 §4). Once a doer session submitted, the task's `ci` gates on the
 * branch's head are read from GitHub Actions' check runs every `gatePollMs`, each recorded
 * as `gate.result` once it concludes, `passed` or `failed`, or `timed_out` once `gateWaitMs`
 * has passed since the wait began. If the gates themselves can't be worked out by then (the
 * branch is gone, say), the wait ends with a `timed_out` result for `GATE_LIST`, which fails
 * the task's gates as a timed-out gate does. A halt holds the wait (`task.held`, `halted`);
 * it is read again after the lift. Only once every `ci` gate passed does a verification
 * start; a failing one keeps the task from being done.
 *
 * Verification (decision 0007 §4, L-0020). The verifier session is started by the
 * orchestrator through the launcher, under its own id `<task>--v<n>`, recorded as
 * `verification.started` with the head, its model, the first in `tasks/verifier.toml` that
 * differs from the doer's, and its fixed budget and minutes. It gets, in its prompt and its
 * workspace, only the task, the output, the evidence and every earlier verdict
 * (`verifierPrompt`); its tools are its runtime's file tools, `run` and `submit_verdict`.
 * It ends once its verdict is recorded, or as a doer session would, and records
 * `verification.ended`, with why, its minutes and its run minutes; its workspace is
 * removed. A halt that ends it holds the task (`task.held`, `halted`), and the verification
 * starts again after the lift, as a new verifier session on the same head. The verdict's
 * outcome decides what follows (`nextStep`): `pass`, on the branch's current head, with
 * every `ci` gate passed there, records `task.verified`, and the task is done.
 *
 * Branch sync (decision 0007 §5, decision 0003 §4, §5). Every `mainPollMs`, `watch()`
 * fetches `main` into the control plane's clone of each repository with a task whose pull
 * request is open, reads each such pull request's state from GitHub, and posts the closing
 * comments still to be posted. A task whose pull request is open, and whose branch head or
 * repository's `main` has moved since its last catch-up, is caught up (`catchUp`) in its
 * queue: through its doer session, if one runs, which hands the merge back to its sandbox,
 * and with no session otherwise. A catch-up waits while the task is gating or verifying,
 * while its gates are read or its verifier runs, while its next step is a verification
 * or `task.verified`, and while a halt covers it; it runs once the task leaves those
 * states. One that fails is tried again after `mainPollMs`. A clean catch-up's merge awaits
 * its gates; a passing verdict on the head it caught up, or carried to that head along a
 * chain of such catch-ups, makes the merge done once every `ci` gate on it passed; a
 * failing verdict carries the same way. A `change.conflicted` on the head queues a
 * `conflict` session, within the task's remaining budget and minutes; any commit an agent
 * makes needs the gates and a new verdict. Each pull request's state is read whatever its
 * task is doing: one GitHub shows merged records `change.merged`, and `task.closed`
 * `merged` if the task is open; one closed without merging records `change.closed`, and
 * `task.closed` `not_done`, reason `closed`. Either way, its reads and catch-ups stop, the
 * task's running doer or verifier session is stopped, ending `closed`, and its gate wait
 * ends; a catch-up under way finishes. Nothing more is decided for a task with a pull
 * request, no session, verification, gate wait, closure or `task.verified`, until a read
 * of the pull request made since the task's last step ended finds it open (one GitHub
 * couldn't answer is made again after `mainPollMs`); a session that ends without
 * submitting has it read before the task is closed. A task that closes
 * `not_done` with a pull request records it in its `task.closed`, gets no more catch-ups,
 * and its pull request, unless merged or closed, gets a comment with the reason's fixed
 * text (`closingComment`), recorded as `change.commented`; the pull request stays open.
 *
 * Stopping: the first `interrupt()` stops starting sessions and catch-ups, ends the gate
 * waits, and waits for the running sessions and catch-ups to end; a second stops the
 * sessions at once, and each ends `interrupted`.
 */

export interface OrchestratorOptions {
	readonly plane: ControlPlane;
	/** The lane charters, by lane id, read when the orchestrator starts. */
	readonly lanes: ReadonlyMap<string, LaneCharter>;
	/** The factory's budget, and its wall-clock window, undefined when the file gives none. */
	readonly factory: { readonly budget: Amount; readonly window: Window | undefined };
	readonly limits: OrchestratorLimits;
	readonly taxonomy: Taxonomy;
	/** The verifier's policy, from `tasks/verifier.toml`, read when the orchestrator starts. */
	readonly verifier: VerifierPolicy;
	/** A task repository's pull requests and check runs, on GitHub. */
	readonly pullRequests: (repo: string) => PullRequests;
	/** Where each session's workspace is made, a fresh directory of its own. */
	readonly workspaces: string;
	/** Launches a session; the launcher's `launchTask` by default. */
	readonly launch?: (spec: TaskSpec) => Promise<Session>;
	/** Runs a verifier's command in a run sandbox; the launcher's `runInSandbox` by default. */
	readonly runSandbox?: (spec: RunSpec) => Promise<RunResult>;
	/** A task's gates on a head; worked out from the control plane's clone (`gatesOn`) by default. */
	readonly gatesOf?: (task: RecordedTask, head: string) => Promise<HeadGates>;
	/** One pass over the approvals channel, made every `approvalsMs` while the orchestrator runs. */
	readonly approvals?: () => Promise<void>;
	/** 30 seconds by default, as `approvals watch` makes them. */
	readonly approvalsMs?: number;
	/** How often the latest rescan report is read before a pass over the queue; a minute by default. */
	readonly imagesMs?: number;
	/** How often the queue is looked at besides when a session ends; 10 seconds by default. */
	readonly pollMs?: number;
	/** How often a session's driver looks again while an approval request is open; 15 seconds by default. */
	readonly sessionPollMs?: number;
	/** How often the check runs are read while a task's `ci` gates are waited for; 30 seconds by default. */
	readonly gatePollMs?: number;
	/** How long a task's `ci` gates are waited for before each still unconcluded is `timed_out`; an hour by default. */
	readonly gateWaitMs?: number;
	/** How often `main` is fetched, and each open pull request's state read, by `watch()`; a minute by default (decision 0007 §5). */
	readonly mainPollMs?: number;
	/** The time windows are checked at, and a lost session's sandbox stopped at; now by default. */
	readonly now?: () => Date;
	/**
	 * Removes a lost session's containers and networks: those labelled with the task's id, or
	 * with `prefix`, every one whose task label starts with it. By Docker label by default.
	 */
	readonly removeContainers?: (taskId: string, match?: { readonly prefix: true }) => Promise<void>;
	/** Tells the operator what happens, a line at a time. */
	readonly say?: (line: string) => void;
}

/** Why a task closes before a session starts: a code of `task.closed`. */
type Closure = "no_lane" | "undeclared_kind" | "lane_window" | "factory_window" | "deadline" | "budget";

interface Running {
	readonly task: RecordedTask;
	readonly stop: AbortController;
	/** For a verifier session, its id, `<task>--v<n>`: its budget is the verifier's cap, not the task's. */
	readonly verifier?: string;
	/** A doer's session, once launched: a catch-up while it runs goes through it, so the merge is handed back. */
	session?: Session;
}

/** The `main` and branch head a task was last caught up for; after a catch-up that failed, when it is tried again, epoch milliseconds. */
interface CaughtUp {
	readonly main: string;
	readonly head: string | undefined;
	readonly retryAt?: number;
}

/** At most this many `retry` sessions per task (decision 0007 §3): the task closes at its third failure. The same holds for its verifications. */
export const MAX_RETRIES = 2;
/** How long a task waits after its first, then its second, failed or lost session before it is retried. */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000];
const POLL_MS = 10_000;
const APPROVALS_MS = 30_000;
const IMAGES_MS = 60_000;
const GATE_POLL_MS = 30_000;
const MAIN_POLL_MS = 60_000;
/** The fixed wait for a head's `ci` gates (decision 0007 §4): the checks run the Docker tests, which take a while. */
export const GATE_WAIT_MS = 60 * 60_000;
/** The gate a `timed_out` result is recorded for when a head's gates couldn't be worked out within the wait. */
export const GATE_LIST = "gate-list";
/** How long the rescan report may stay unreadable before the approvers are told: a passing outage tells them nothing. */
export const UNREADABLE_MS = 10 * 60_000;
const NANO_PER_USD = 1_000_000_000;

/** What the verifier is told when its turn ends without a verdict; sent once. */
export const VERIFIER_FOLLOW_UP = "You haven't recorded a verdict: finish judging and call submit_verdict, or say why you can't.";

/** How long a task waits before its next session, after `failures` sessions that failed or were lost. */
function retryDelay(failures: number): number {
	return RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1] ?? 0;
}

export class Orchestrator {
	readonly #options: OrchestratorOptions;
	readonly #halts: HaltState;
	readonly #running = new Map<string, Running>();
	/** Each task's queue of submissions, deliveries and catch-ups, which outlives its sessions. */
	readonly #queues = new Map<string, TaskQueue>();
	/** The gate waits under way, by task: each ends when its signal is aborted. */
	readonly #reading = new Map<string, AbortController>();
	/** The head of each task whose `ci` gates this orchestrator has read to the end: `nextStep` verifies it only if every one passed. */
	readonly #gated = new Map<string, string>();
	/** Each repository's `main`, as `watch()` last fetched it. */
	readonly #mains = new Map<string, string>();
	/** What each task was last caught up for: it is caught up again once `main` or its head moves. */
	readonly #caughtUp = new Map<string, CaughtUp>();
	/** The tasks whose catch-up is under way. */
	readonly #catching = new Set<string>();
	/** The closing comments being posted, by task. */
	readonly #commenting = new Map<string, Promise<void>>();
	/** The tasks whose pull request's state is being read before their next step: nothing of theirs starts meanwhile. */
	readonly #confirming = new Set<string>();
	/** The tasks whose pull request such a read found open since their last step ended: the next step may start. */
	readonly #confirmed = new Set<string>();
	/** After such a read GitHub couldn't answer, when it is tried again, by task; epoch milliseconds. */
	readonly #confirmAfter = new Map<string, number>();
	readonly #drained = Promise.withResolvers<void>();
	#stopping = false;
	/** Whether the latest rescan report read fails to clear the images; until one is read, not. */
	#imagesFlagged = false;
	/** When the rescan report was first found unreadable, in the run of checks that found it so; epoch milliseconds. */
	#unreadableSince: number | undefined;

	constructor(options: OrchestratorOptions) {
		this.#options = options;
		this.#halts = new HaltState(options.plane.log, options.plane.approvers);
	}

	/** The tasks whose sessions run, verifier sessions included. */
	get running(): readonly string[] {
		return [...this.#running.keys()];
	}

	/**
	 * Restarts after a crash (decision 0007 §1, `restart.ts`): for every session the log
	 * shows as started and not ended, removes its containers and networks, records its
	 * sandbox stopped and its session ended `lost`, and queues its task again as a retry,
	 * or closes it once its retries are spent. A verification is treated the same way, with
	 * its run sandboxes, and records `verification.ended`, `lost`; the next pass starts it
	 * again. Every charge is computed before anything is recorded.
	 */
	async recover(): Promise<void> {
		const { log, approvers } = this.#options.plane;
		const lost = lostSessions(log, approvers);
		const lostChecks = lostVerifications(log, approvers);
		const now = this.#now();
		const remove = this.#options.removeContainers ?? removeTaskContainers;
		// Run copies a crashed orchestrator left behind: no run is under way yet.
		await rm(join(this.#options.workspaces, "runs"), { recursive: true, force: true }).catch((error: unknown) => this.#options.say?.(`orchestrator: couldn't remove old run copies: ${error instanceof Error ? error.message : String(error)}`));
		for (const { task, session, unstopped, minutes } of lost) {
			await remove(task.id);
			if (unstopped !== undefined) this.#record(task, "sandbox.stopped", { reason: "lost", exit_code: null, wall_ms: Math.max(0, now.getTime() - unstopped) });
			this.#record(task, "task.session_ended", { role: "doer", session: session.number, reason: "lost", pull_request: pullRequest(this.#options.plane, task.id), minutes, follow_ups: 0 });
			this.#options.say?.(`task ${task.id}: session ${session.number} was lost; ${minutes.toFixed(2)} minutes charged`);
			await this.#conclude(task, "lost");
		}
		for (const { task, verification, session, unstopped, minutes } of lostChecks) {
			await remove(session);
			// Every run's, by its id's prefix: a run's gateway and networks exist before its `sandbox.started` is recorded.
			await remove(`${session}--r`, { prefix: true });
			for (const sandbox of unstopped) {
				log.append({ type: "sandbox.stopped", actor: "control-plane", task: sandbox.id, lane: task.lane, payload: { reason: "lost", exit_code: null, wall_ms: Math.max(0, now.getTime() - sandbox.started) } });
			}
			const runs = runWallMs(log, task.id, verification);
			this.#record(task, "verification.ended", { verification, session, reason: "lost", minutes, run_minutes: runs.wallMs / 60_000, runs: runs.runs });
			this.#options.say?.(`task ${task.id}: verification ${verification} was lost`);
		}
	}

	/** One pass over the queue: see the module's comment. Returns whether a task waits to start, so the images are worth checking. */
	pass(): boolean {
		let waits = false;
		const { plane, lanes, limits, factory, verifier } = this.#options;
		const now = this.#now();
		for (const run of this.#running.values()) {
			const closed = this.#closedWindow(run.task, now);
			if (closed !== undefined && !run.stop.signal.aborted) run.stop.abort(closed satisfies StopCause);
		}
		const halts = this.#halts.refresh();
		this.#catchUps();
		const ledger = Ledger.fromLog(plane.log);
		const priority = (task: RecordedTask): number => lanes.get(task.lane)?.priority ?? Number.POSITIVE_INFINITY;
		const waiting = recordedTasks(plane.log, plane.approvers)
			.filter(task => !this.#running.has(task.id) && !this.#reading.has(task.id) && !this.#catching.has(task.id) && !this.#confirming.has(task.id))
			.sort((a, b) => priority(a) - priority(b) || a.seq - b.seq);
		// What a running session may still spend: a doer's, the task's unspent budget, read again each time, since an approver may raise it while it runs; a verifier's, its cap less its spend.
		const committed = (runs: Iterable<Running>): Amount =>
			[...runs].reduce(
				(sum, run) =>
					add(
						sum,
						run.verifier === undefined
							? unspent(add(run.task.budget, taskHistory(plane.log, run.task.id).raises), ledger.spent({ task: run.task.id }))
							: unspent(verifier.budget, ledger.spent({ task: run.verifier })),
					),
				{ nanoUsd: 0, tokens: 0 },
			);
		for (const task of waiting) {
			const step = nextStep(plane.log, plane.approvers, task.id, this.#gated.get(task.id), MAX_RETRIES);
			if (step.step === "none") continue;
			// GitHub may have merged or closed its pull request since its last step ended: read it first (§5).
			if (!this.#confirmed.has(task.id)) {
				const pr = pullRequest(plane, task.id);
				if (pr !== null) {
					if (!this.#stopping && now.getTime() >= (this.#confirmAfter.get(task.id) ?? Number.NEGATIVE_INFINITY)) this.#confirm(task, pr);
					continue;
				}
			}
			if (step.step === "close") {
				this.#close(task, step.reason);
				continue;
			}
			if (step.step === "verified") {
				this.#record(task, "task.verified", { head: step.head, verification: step.verification });
				this.#options.say?.(`task ${task.id}: verified on ${step.head}; done, awaiting an approver's review`);
				continue;
			}
			const history = taskHistory(plane.log, task.id);
			const left = task.deadlineMinutes - history.minutesUsed;
			const budget = add(task.budget, history.raises);
			const rest = unspent(budget, ledger.spent({ task: task.id }));
			// A later session draws on what the task's earlier sessions left: with no minutes, or no money or tokens, none starts (§3, §5).
			const exhausted = left <= 0 ? "deadline" : history.sessions.length > 0 && (rest.nanoUsd <= 0 || rest.tokens <= 0) ? "budget" : undefined;
			const closure = this.#closure(task, now) ?? (step.step === "session" ? exhausted : undefined);
			if (closure !== undefined) {
				this.#close(task, closure);
				continue;
			}
			if (this.#stopping) continue;
			if (step.step === "gates") {
				if (halts.covers({ lane: task.lane, repo: task.repo })) this.#hold(task, history, "halted");
				else this.#readGates(task, step.head);
				continue;
			}
			waits = true;
			if (this.#imagesFlagged) continue;
			// A session or verification that failed or was lost is retried only once time has passed since it ended.
			const last = history.sessions.at(-1)?.ended;
			if (step.step === "session" && last !== undefined && (last.reason === "failed" || last.reason === "lost") && now.getTime() - last.at < retryDelay(history.failures)) continue;
			if (step.step === "verify" && step.retry !== undefined && now.getTime() - step.retry.at < retryDelay(step.retry.failures)) continue;
			if (halts.covers({ lane: task.lane, repo: task.repo })) {
				this.#hold(task, history, "halted");
				continue;
			}
			const inLane = [...this.#running.values()].filter(run => run.task.lane === task.lane);
			if (this.#running.size >= limits.sessions || inLane.length >= limits.sessionsPerLane) continue;
			const wanted = step.step === "verify" ? verifier.budget : rest;
			const lane = lanes.get(task.lane)?.budget ?? { nanoUsd: 0, tokens: 0 };
			const laneLeft = remaining(lane, ledger.spent({ lane: task.lane }), committed(inLane));
			if (!fits(wanted, laneLeft)) {
				this.#hold(task, history, "lane_budget", { scope: `lane:${task.lane}`, remaining: laneLeft });
				continue;
			}
			const factoryLeft = remaining(factory.budget, ledger.spent("factory"), committed(this.#running.values()));
			if (!fits(wanted, factoryLeft)) {
				this.#hold(task, history, "factory_budget", { scope: "factory", remaining: factoryLeft });
				continue;
			}
			if (step.step === "verify") this.#verify(task, step.head, step.number);
			else this.#start(task, history, left, budget, step);
		}
		this.#settle();
		return waits;
	}

	/**
	 * Starts a catch-up of each task whose pull request is open and whose repository's
	 * `main`, as `watch()` last fetched it, or whose branch head has moved since its last
	 * catch-up (decision 0007 §5): not of a closed task, which a merged or closed pull
	 * request makes it; not while the task is gating or verifying (a verifier session runs
	 * only while it is), its gates are read, its next step is a verification or
	 * `task.verified`, or its doer session is still being launched; not while a halt covers
	 * it, which the halt state of this pass says; and not while stopping.
	 */
	#catchUps(): void {
		if (this.#stopping) return;
		const { plane, taxonomy } = this.#options;
		const { log, approvers } = plane;
		const now = this.#now().getTime();
		for (const task of recordedTasks(log, approvers)) {
			const main = this.#mains.get(task.repo);
			if (main === undefined || this.#catching.has(task.id) || this.#reading.has(task.id) || this.#confirming.has(task.id)) continue;
			const run = this.#running.get(task.id);
			// A doer session still being launched, or a verifier's, has no session to catch up through.
			if (run !== undefined && run.session === undefined) continue;
			if (pullRequest(plane, task.id) === null) continue;
			const state = taskState(log, approvers, task.id)?.state;
			if (state === undefined || state === "closed" || state === "gating" || state === "verifying") continue;
			const head = taskProgress(log, task.id).head;
			const last = this.#caughtUp.get(task.id);
			if (last !== undefined && last.main === main && last.head === head && (last.retryAt === undefined || now < last.retryAt)) continue;
			if (run === undefined) {
				const step = nextStep(log, approvers, task.id, this.#gated.get(task.id), MAX_RETRIES).step;
				if (step === "verify" || step === "verified") continue;
			}
			const kind = taxonomy.kinds.get(task.kind);
			if (kind === undefined || this.#halts.covers({ lane: task.lane, repo: task.repo })) continue;
			this.#catchUp(task, kind, main, head, run?.session);
		}
	}

	/**
	 * Catches the task's branch up with `main` (`catchUp`, decision 0003 §4), in the task's
	 * queue: through `session`, the task's running doer session, which hands the merge back
	 * to its sandbox, or with no session. Remembers the `main` it was started for, `watch()`'s,
	 * not the newer one `catchUp` may have fetched itself, so it isn't caught up again until
	 * `watch()` fetches another; and the head it left. One that fails is tried again after
	 * `mainPollMs`.
	 */
	#catchUp(task: RecordedTask, kind: TaskKind, main: string, head: string | undefined, session: Session | undefined): void {
		const { plane } = this.#options;
		this.#catching.add(task.id);
		this.#confirmed.delete(task.id);
		const run = async (): Promise<CatchUpOutcome> => {
			if (session !== undefined) return session.catchUp();
			const clone = await plane.clone(task.repo);
			return this.#queue(task.id)(() =>
				catchUp({ log: plane.log, approvers: plane.approvers, task: { taskId: task.id, laneId: task.lane, repo: task.repo, base: task.base, kind }, clone, publisher: plane.publisher }),
			);
		};
		const say = (line: string): void => this.#options.say?.(`task ${task.id}: ${line}`);
		void run()
			.then(outcome => {
				// A halt kept it from running: it is tried again once the halt is lifted.
				if (outcome.result === "halted") return;
				this.#caughtUp.set(task.id, { main, head: taskProgress(plane.log, task.id).head });
				if (outcome.result === "synced") say(`caught up with main ${outcome.main}: merge ${outcome.commit}`);
				else if (outcome.result === "conflicted") say(`can't be caught up with main ${outcome.main} cleanly (${outcome.reason}); a conflict session is queued`);
			})
			.catch((error: unknown) => {
				say(`couldn't catch up with main: ${error instanceof Error ? error.message : String(error)}`);
				this.#caughtUp.set(task.id, { main, head, retryAt: this.#now().getTime() + (this.#options.mainPollMs ?? MAIN_POLL_MS) });
			})
			.finally(() => {
				this.#catching.delete(task.id);
				this.#settle();
				this.#onSessionEnd();
			});
	}

	/** The task's queue of submissions, deliveries and catch-ups, made the first time it is needed. */
	#queue(taskId: string): TaskQueue {
		let queue = this.#queues.get(taskId);
		if (queue === undefined) this.#queues.set(taskId, (queue = taskQueue()));
		return queue;
	}

	/**
	 * Watches what moves outside the factory (decision 0007 §5): reads the state of each
	 * task's pull request not yet recorded merged or closed from GitHub, a closed task's and
	 * a busy task's included, and records its merge or close (`#readPullRequest`); fetches
	 * `main` into the clone of each repository with an open task whose pull request is open,
	 * for `pass` to catch those tasks up; and posts the closing comments still to be posted.
	 * Called every `mainPollMs` while the orchestrator runs; does nothing while it stops.
	 * What GitHub or git can't give is reported and asked for again next time.
	 */
	async watch(): Promise<void> {
		if (this.#stopping) return;
		const { plane } = this.#options;
		const { log, approvers } = plane;
		const say = (line: string): void => this.#options.say?.(line);
		const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		const repos = new Set<string>();
		for (const task of recordedTasks(log, approvers)) {
			const pr = pullRequest(plane, task.id);
			if (pr === null || pullRequestEnded(log, task.id)) continue;
			const found = await this.#readPullRequest(task, pr);
			if (found !== undefined && found.state !== "open") continue;
			if (taskState(log, approvers, task.id)?.state !== "closed") repos.add(task.repo);
		}
		for (const repo of repos) {
			try {
				const main = await (await plane.clone(repo)).fetchBranch("main", "refs/sf/watched/main");
				if (main === undefined) throw new Error("the remote has no main branch");
				if (this.#mains.has(repo) && this.#mains.get(repo) !== main) say(`orchestrator: ${repo}'s main moved to ${main}`);
				this.#mains.set(repo, main);
			} catch (error) {
				say(`orchestrator: couldn't fetch ${repo}'s main: ${message(error)}`);
			}
		}
		for (const task of recordedTasks(log, approvers)) await this.#comment(task);
	}

	/**
	 * Reads the state of the task's pull request, `pr`, from GitHub. One merged or closed is
	 * recorded, once, whatever the task is doing (decision 0007 §5): `change.merged`, and
	 * `task.closed` `merged` if the task is open; or `change.closed`, and `task.closed`
	 * `not_done`, reason `closed`. Then what of the task's runs stops: its doer or verifier
	 * session, which ends `closed`, and its gate wait; a catch-up under way finishes. Returns
	 * the state read, or undefined if GitHub couldn't give it, which is reported.
	 */
	async #readPullRequest(task: RecordedTask, pr: string): Promise<PullRequestState | undefined> {
		const { log, approvers } = this.#options.plane;
		const say = (line: string): void => this.#options.say?.(`task ${task.id}: ${line}`);
		let found: PullRequestState;
		try {
			found = await this.#options.pullRequests(task.repo).state(pr);
		} catch (error) {
			say(`couldn't read the state of ${pr}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
		// Another read may have recorded it meanwhile.
		if (found.state === "open" || pullRequestEnded(log, task.id)) return found;
		const open = taskState(log, approvers, task.id)?.state !== "closed";
		if (found.state === "merged") {
			this.#record(task, "change.merged", { pull_request: pr, merge_commit: found.mergeCommit });
			if (open) this.#record(task, "task.closed", { outcome: "merged" });
			say(`${pr} was merged${open ? "; closed, merged" : ""}`);
		} else {
			this.#record(task, "change.closed", { pull_request: pr });
			if (open) this.#close(task, "closed");
			else say(`${pr} was closed without merging`);
		}
		const run = this.#running.get(task.id);
		if (run !== undefined && !run.stop.signal.aborted) run.stop.abort("closed" satisfies StopCause);
		this.#reading.get(task.id)?.abort();
		return found;
	}

	/**
	 * Reads the task's pull request before its next step (decision 0007 §5): GitHub may have
	 * merged or closed it since its last step ended. Nothing of the task's starts meanwhile;
	 * once the read finds it open, a pass takes the step. A read GitHub couldn't answer is
	 * made again only after `mainPollMs`, so an outage doesn't have the orchestrator asking
	 * GitHub over and over.
	 */
	#confirm(task: RecordedTask, pr: string): void {
		this.#confirming.add(task.id);
		void this.#readPullRequest(task, pr)
			.then(found => {
				if (found === undefined) {
					this.#confirmAfter.set(task.id, this.#now().getTime() + (this.#options.mainPollMs ?? MAIN_POLL_MS));
					return false;
				}
				this.#confirmAfter.delete(task.id);
				if (found.state !== "open") return false;
				this.#confirmed.add(task.id);
				return true;
			})
			.catch((error: unknown) => {
				this.#options.say?.(`task ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			})
			.then(open => {
				this.#confirming.delete(task.id);
				this.#settle();
				if (open) this.#onSessionEnd();
			});
	}

	/**
	 * Posts the closing comment the task's pull request still needs, if it does
	 * (`pendingClosingComment`), and records it as `change.commented`. One post at a time
	 * per task; a failed post is reported, and `watch()` tries it again.
	 */
	#comment(task: RecordedTask): Promise<void> {
		const posting = this.#commenting.get(task.id);
		if (posting !== undefined) return posting;
		const { log } = this.#options.plane;
		const pending = pendingClosingComment(log, task.id);
		if (pending === undefined) return Promise.resolve();
		const post = this.#options
			.pullRequests(task.repo)
			.comment(pending.pullRequest, closingComment(task.id, pending.reason))
			.then(posted => {
				this.#record(task, "change.commented", { pull_request: pending.pullRequest, comment: posted.url, comment_id: posted.id });
				this.#options.say?.(`task ${task.id}: commented on ${pending.pullRequest} that it closed, not done; the pull request stays open`);
			})
			.catch((error: unknown) => this.#options.say?.(`task ${task.id}: couldn't comment on ${pending.pullRequest}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => this.#commenting.delete(task.id));
		this.#commenting.set(task.id, post);
		return post;
	}

	/**
	 * Asks whether the latest rescan report clears the images every session runs
	 * (`checkImages` in the launcher, which records a flagged image as an interruption, once
	 * per digest and condition since the images were last cleared). While it doesn't, no
	 * session starts: tasks stay queued rather than have each launch refused. A report that
	 * can't be looked for holds them too, and once that has lasted `UNREADABLE_MS` it is
	 * an interruption of its own. A check that clears the images after a hold records
	 * `images.cleared`, so the next hold interrupts again.
	 */
	async refreshImages(): Promise<void> {
		const { plane } = this.#options;
		const check = await checkImages(plane);
		const now = this.#now().getTime();
		if (check.state === "unreadable") {
			this.#unreadableSince ??= now;
			if (now - this.#unreadableSince >= UNREADABLE_MS) interruptUnreadable(plane.log, (now - this.#unreadableSince) / 60_000);
		} else {
			this.#unreadableSince = undefined;
		}
		const flagged = check.state !== "cleared";
		if (!flagged && this.#imagesFlagged) recordImagesCleared(plane);
		if (flagged !== this.#imagesFlagged) this.#options.say?.(flagged ? `orchestrator: the rescan report is ${check.state}; no session starts until it clears the images` : "orchestrator: the images are cleared; sessions start again");
		this.#imagesFlagged = flagged;
	}

	/**
	 * Recovers, then runs until stopped: a pass over the queue every `pollMs` and whenever a
	 * session, gate wait or catch-up ends, after asking about the images at most every
	 * `imagesMs`; a pass over the approvals channel every `approvalsMs`; and `watch()` every
	 * `mainPollMs`, followed by a pass. Resolves once `interrupt()` was called and every
	 * session and catch-up has ended.
	 */
	async run(): Promise<void> {
		await this.recover();
		const say = (error: unknown): void => this.#options.say?.(`orchestrator: ${error instanceof Error ? error.message : String(error)}`);
		/** Passes over the queue; returns whether a task waits to start. */
		const passNow = (): boolean => {
			try {
				return this.pass();
			} catch (error) {
				say(error);
				return false;
			}
		};
		let checking: Promise<void> | undefined;
		let checkedAt = Number.NEGATIVE_INFINITY;
		// Every pass runs at once, with what the last check found. The images are checked only
		// while a task waits to start, at most every `imagesMs`, and the check makes a pass of
		// its own when it is done.
		const passing = (): void => {
			if (!passNow() || checking !== undefined || Date.now() - checkedAt < (this.#options.imagesMs ?? IMAGES_MS)) return;
			checkedAt = Date.now();
			checking = this.refreshImages()
				.catch(say)
				.finally(() => {
					checking = undefined;
					passNow();
				});
		};
		let approving: Promise<void> | undefined;
		const approve = (): void => {
			// A failed pass, say GitHub being unreachable, is reported and made again next time.
			approving ??= (this.#options.approvals?.() ?? Promise.resolve()).catch(say).finally(() => (approving = undefined));
		};
		let watching: Promise<void> | undefined;
		const watch = (): void => {
			watching ??= this.watch()
				.catch(say)
				.finally(() => {
					watching = undefined;
					passNow();
				});
		};
		this.#onSessionEnd = passing;
		approve();
		watch();
		passing();
		const queue = setInterval(passing, this.#options.pollMs ?? POLL_MS);
		const approvals = setInterval(approve, this.#options.approvalsMs ?? APPROVALS_MS);
		const mains = setInterval(watch, this.#options.mainPollMs ?? MAIN_POLL_MS);
		try {
			await this.#drained.promise;
		} finally {
			clearInterval(queue);
			clearInterval(approvals);
			clearInterval(mains);
			await Promise.all([approving, checking, watching, ...this.#commenting.values()]);
		}
	}

	/**
	 * The first call stops starting sessions, ends the gate waits and lets the running
	 * sessions end; the second stops every running session at once, each ending `interrupted`.
	 */
	interrupt(): "stopping" | "stopped" {
		if (!this.#stopping) {
			this.#stopping = true;
			for (const reading of this.#reading.values()) reading.abort();
			this.#settle();
			return "stopping";
		}
		for (const run of this.#running.values()) if (!run.stop.signal.aborted) run.stop.abort("interrupted" satisfies StopCause);
		return "stopped";
	}

	/** Resolves once the orchestrator is stopping and no session runs. */
	get drained(): Promise<void> {
		return this.#drained.promise;
	}

	#onSessionEnd: () => void = () => {};

	#now(): Date {
		return this.#options.now?.() ?? new Date();
	}

	#record(task: RecordedTask, type: string, payload: JsonValue): number {
		return this.#options.plane.log.append({ type, actor: "control-plane", task: task.id, lane: task.lane, payload }).seq;
	}

	/** Resolves `drained` once stopping with no session running, and no gate wait, catch-up or read of a pull request before a step under way. */
	#settle(): void {
		if (this.#stopping && this.#running.size === 0 && this.#reading.size === 0 && this.#catching.size === 0 && this.#confirming.size === 0) this.#drained.resolve();
	}

	#closedWindow(task: RecordedTask, now: Date): "lane_window" | "factory_window" | undefined {
		if (!windowOpen(this.#options.lanes.get(task.lane)?.window, now)) return "lane_window";
		if (!windowOpen(this.#options.factory.window, now)) return "factory_window";
		return undefined;
	}

	#closure(task: RecordedTask, now: Date): Closure | undefined {
		if (!this.#options.lanes.get(task.lane)?.open) return "no_lane";
		if (!this.#options.taxonomy.kinds.has(task.kind)) return "undeclared_kind";
		return this.#closedWindow(task, now);
	}

	/**
	 * Closes the task not done. A task with a pull request records it, and gets no more
	 * catch-ups; unless the pull request was closed, it gets the closing comment.
	 */
	#close(task: RecordedTask, reason: string): void {
		const pr = pullRequest(this.#options.plane, task.id);
		this.#record(task, "task.closed", { outcome: "not_done", reason, ...(pr === null ? {} : { pull_request: pr }) });
		this.#options.say?.(`task ${task.id}: closed, not done (${reason})`);
		if (pr !== null) void this.#comment(task);
	}

	/**
	 * Holds a task, recording `task.held` once per task and code; the first budget hold of a
	 * lane's or the factory's tasks is an interruption, with the remaining budget and the held
	 * tasks as evidence.
	 */
	#hold(task: RecordedTask, history: TaskHistory, code: "halted" | "lane_budget" | "factory_budget", budget?: { readonly scope: string; readonly remaining: Amount }): void {
		if (history.holds.has(code)) return;
		this.#record(task, "task.held", { code });
		this.#options.say?.(`task ${task.id}: held (${code})`);
		if (budget === undefined) return;
		const { log, approvers } = this.#options.plane;
		const held = recordedTasks(log, approvers)
			.filter(other => code === "factory_budget" || other.lane === task.lane)
			.filter(other => {
				const state = taskState(log, approvers, other.id);
				return state?.state === "held" && state.code === code;
			})
			.map(other => other.id);
		const whose = budget.scope === "factory" ? "the factory's" : `${task.lane}'s`;
		interruptOnce(log, {
			category: "budget_hold",
			reference: budget.scope,
			decision: `Tasks are held: their budgets don't fit what remains of ${whose} budget, after the unspent budgets of the sessions running.`,
			options: [`Raise ${whose} budget, in ${budget.scope === "factory" ? "lanes/factory-budget.yml" : "its charter"}`, "Leave the tasks held until running sessions end and free budget", "Record smaller tasks instead"],
			recommendation: "Leave the tasks held unless the work is worth more budget; a raise is an approver's decision (L-0027 §5).",
			evidence: { remaining: { money_usd: budget.remaining.nanoUsd / NANO_PER_USD, tokens: budget.remaining.tokens }, held },
		});
	}

	#start(task: RecordedTask, history: TaskHistory, minutes: number, budget: Amount, step: Extract<NextStep, { step: "session" }>): void {
		const { purpose, failure, conflict } = step;
		const { plane, taxonomy } = this.#options;
		const number = history.sessions.length + 1;
		const since = this.#record(task, "task.session_started", { role: "doer", session: number, purpose, minutes });
		this.#options.say?.(`task ${task.id}: session ${number} (${purpose}) started, ${minutes.toFixed(2)} minutes`);
		const stop = new AbortController();
		const running: Running = { task, stop };
		this.#running.set(task.id, running);
		this.#confirmed.delete(task.id);
		const kind = taxonomy.kinds.get(task.kind);
		/** What a rework session's note says failed, read before the launch, or what a conflict session's says conflicts. */
		let detail: string | undefined;
		const launch = async (): Promise<Session> => {
			if (kind === undefined) throw new Error(`${task.kind} is not a declared kind`);
			if (failure !== undefined) detail = reworkNote(failure, failure.kind === "verdict" ? await this.#verdictWords(task, failure.verdict) : undefined, purpose === "retry");
			else if (conflict !== undefined) detail = conflictNote(conflict, purpose === "retry");
			mkdirSync(this.#options.workspaces, { recursive: true, mode: 0o700 });
			const workspace = await mkdtemp(join(this.#options.workspaces, `${task.id}-`));
			const spec: TaskSpec = { taskId: task.id, laneId: task.lane, repo: task.repo, kind, base: task.base, workspace, model: task.model, budget, purpose, minutes, queue: this.#queue(task.id), serves: task.serves };
			running.session = await (this.#options.launch ?? (launched => launchTask(plane, launched)))(spec);
			return running.session;
		};
		const options = { signal: stop.signal, ...(this.#options.sessionPollMs === undefined ? {} : { pollMs: this.#options.sessionPollMs }), ...(this.#options.say ? { say: this.#options.say } : {}) };
		void driveSession(plane, task, since, launch, filled => taskPrompt(task, task.repo, filled, { number, purpose, ...(detail === undefined ? {} : { detail }) }), options)
			.catch((error: unknown) => ({ reason: "failed" as const, followUps: 0, error: error instanceof Error ? error.message : String(error) }))
			.then(async result => {
				const used = sessionMinutes(plane.log, task.id, since, this.#now());
				this.#record(task, "task.session_ended", { role: "doer", session: number, reason: result.reason, pull_request: pullRequest(plane, task.id), minutes: used, follow_ups: result.followUps });
				this.#options.say?.(`task ${task.id}: session ${number} ended (${result.reason})${result.error === undefined ? "" : `: ${result.error}`}`);
				await this.#conclude(task, result.reason);
			})
			.catch((error: unknown) => this.#options.say?.(`task ${task.id}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				this.#running.delete(task.id);
				this.#settle();
				this.#onSessionEnd();
			});
	}

	/**
	 * What follows a session's end, once it is recorded (decision 0007 §3). Before it closes
	 * a task with a pull request, it reads the pull request: one GitHub shows merged or
	 * closed closes the task so instead (§5).
	 */
	async #conclude(task: RecordedTask, reason: SessionEnd): Promise<void> {
		const { plane } = this.#options;
		const { log, approvers } = plane;
		// A submission stands: the task awaits its gates, or a conflict session if a catch-up found its head conflicted meanwhile. So does a lost session's that submitted, unless conflicted.
		if (reason === "submitted" || taskState(log, approvers, task.id)?.state !== "queued") return;
		if ((reason === "failed" || reason === "lost") && taskHistory(log, task.id).failures <= MAX_RETRIES) return;
		// The images, not the task, kept it from starting: it waits, with no retry spent, until a report clears them.
		if (reason === "image_flagged") {
			this.#imagesFlagged = true;
			return;
		}
		const pr = pullRequest(plane, task.id);
		if (pr !== null) await this.#readPullRequest(task, pr);
		if (taskState(log, approvers, task.id)?.state === "closed") return;
		this.#close(task, reason === "lost" ? "failed" : reason);
	}

	/**
	 * Waits for the task's `ci` gates on `head` (decision 0007 §4): works out which they are
	 * (`gatesOn`), then reads the head's check runs every `gatePollMs`, records each gate's
	 * `gate.result` once its check run has concluded, and each still unconcluded after
	 * `gateWaitMs` as `timed_out`. A gate list or check runs GitHub or git can't give yet are
	 * asked for again at the next poll, within the wait, which runs from when it began: a gate
	 * list still not given when it ends is recorded as a `timed_out` result for `GATE_LIST`.
	 * A halt ends the wait and holds the task; so does stopping, recording nothing, and a
	 * merge or close of its pull request. Once every gate has its result, `nextStep` decides
	 * what follows.
	 */
	#readGates(task: RecordedTask, head: string): void {
		const { plane } = this.#options;
		const stop = new AbortController();
		this.#reading.set(task.id, stop);
		this.#confirmed.delete(task.id);
		const say = (line: string): void => this.#options.say?.(`task ${task.id}: ${line}`);
		const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		const poll = this.#options.gatePollMs ?? GATE_POLL_MS;
		const read = async (): Promise<void> => {
			let pending: Map<string, Gate> | undefined;
			const until = this.#now().getTime() + (this.#options.gateWaitMs ?? GATE_WAIT_MS);
			for (;;) {
				if (stop.signal.aborted) return;
				if (this.#halts.refresh().covers({ lane: task.lane, repo: task.repo })) {
					this.#hold(task, taskHistory(plane.log, task.id), "halted");
					return;
				}
				if (pending === undefined) {
					try {
						pending = new Map((await this.#gatesOf(task, head)).ci.map(gate => [gate.id, gate]));
					} catch (error) {
						say(`couldn't work out the gates on ${head}: ${message(error)}`);
						if (this.#now().getTime() >= until) {
							// No gate list within the wait: the head can't be judged, as when a gate times out.
							this.#record(task, "gate.result", { head, gate: GATE_LIST, result: "timed_out", conclusion: null });
							say(`gate list timed_out on ${head}`);
							break;
						}
						await sleep(poll, stop.signal);
						continue;
					}
				}
				if (pending.size === 0) break;
				let runs: readonly CheckRun[] = [];
				try {
					runs = await this.#options.pullRequests(task.repo).checkRuns(head);
				} catch (error) {
					// GitHub being unreachable for a while is waited out, within the fixed wait.
					say(`couldn't read the check runs on ${head}: ${message(error)}`);
				}
				if (stop.signal.aborted) return;
				const timedOut = this.#now().getTime() >= until;
				for (const gate of pending.values()) {
					const outcome = ciOutcome(gate, runs) ?? (timedOut ? { result: "timed_out" as const, conclusion: null } : undefined);
					if (outcome === undefined) continue;
					this.#record(task, "gate.result", { head, gate: gate.id, result: outcome.result, conclusion: outcome.conclusion });
					say(`gate ${gate.id} ${outcome.result} on ${head}`);
					pending.delete(gate.id);
				}
				if (pending.size === 0) break;
				await sleep(poll, stop.signal);
			}
			this.#gated.set(task.id, head);
		};
		void read()
			.catch((error: unknown) => say(`couldn't read the gates: ${message(error)}`))
			.finally(() => {
				this.#reading.delete(task.id);
				this.#settle();
				this.#onSessionEnd();
			});
	}

	/** The task's gates on `head`: from the control plane's clone (`gatesOn`), unless the options give a way of their own. */
	async #gatesOf(task: RecordedTask, head: string): Promise<HeadGates> {
		const { plane, taxonomy, gatesOf } = this.#options;
		return gatesOf ? gatesOf(task, head) : gatesOn(await plane.clone(task.repo), taxonomy, task, head);
	}

	/** A recorded verdict's words, from its comment, if the comment still matches the verdict's digest. */
	async #verdictWords(task: RecordedTask, record: VerdictRecord): Promise<VerdictBrief["verdict"]> {
		const body = await this.#options.pullRequests(task.repo).commentBody(record.commentId);
		return body === undefined ? undefined : verdictFromComment(body, record, record.digest);
	}

	/**
	 * Starts verification `number` of the task's `head` (decision 0007 §4): see the module's
	 * comment. Records `verification.started` before the launch, and `verification.ended`
	 * once the session has stopped.
	 */
	#verify(task: RecordedTask, head: string, number: number): void {
		const { plane, taxonomy, verifier } = this.#options;
		const { log } = plane;
		const model = verifierModel(verifier, task.model);
		if (model === undefined) {
			// The verifier must run on another model (L-0020 §3): the task waits for an approver.
			this.#options.say?.(`task ${task.id}: no model in tasks/verifier.toml differs from the doer's ${task.model}; its verification waits for an approver`);
			return;
		}
		const session = `${task.id}--v${number}`;
		const since = this.#record(task, "verification.started", {
			verification: number,
			session,
			head,
			model,
			runtime: verifier.runtime,
			auth: verifier.auth,
			minutes: verifier.sessionMinutes,
			run_minutes: verifier.runMinutes,
			budget: { money_usd: verifier.budget.nanoUsd / NANO_PER_USD, tokens: verifier.budget.tokens },
		});
		this.#options.say?.(`task ${task.id}: verification ${number} of ${head} started, on ${model}`);
		const stop = new AbortController();
		/** Aborted once the verification ends, stopping any run under way. */
		const ended = new AbortController();
		this.#running.set(task.id, { task, stop, verifier: session });
		this.#confirmed.delete(task.id);
		let workspace: string | undefined;
		let brief: Omit<VerifierBrief, "main"> | undefined;
		const launch = async (): Promise<Session> => {
			const kind = taxonomy.kinds.get(task.kind);
			if (kind === undefined) throw new Error(`${task.kind} is not a declared kind`);
			const pr = pullRequest(plane, task.id);
			if (pr === null) throw new Error("the task has no pull request");
			const pulls = this.#options.pullRequests(task.repo);
			const gates = await this.#gatesOf(task, head);
			const progress = taskProgress(log, task.id);
			const verdicts = verdictsOf(progress);
			const earlier = await Promise.all(verdicts.map(async record => ({ record, verdict: await this.#verdictWords(task, record) })));
			const text = await pulls.text(pr);
			brief = {
				instructions: verifier.instructions,
				task: { id: task.id, repo: task.repo, base: task.base, instructions: task.instructions, acceptance: task.acceptance },
				head,
				pullRequest: { url: pr, ...text },
				ci: [...progress.gates.values()],
				manual: gates.manual,
				earlier,
				runMinutes: verifier.runMinutes,
			};
			mkdirSync(this.#options.workspaces, { recursive: true, mode: 0o700 });
			workspace = await mkdtemp(join(this.#options.workspaces, `${session}-`));
			const copies = join(this.#options.workspaces, "runs");
			mkdirSync(copies, { recursive: true, mode: 0o700 });
			const facts = { log, approvers: plane.approvers, task: { id: task.id, lane: task.lane, repo: task.repo }, verification: number, session, head };
			const tools = [
				runTool({ ...facts, policy: verifier, profile: kind.verifierNetwork, workspace, copies, runner: this.#options.runSandbox ?? (spec => runInSandbox(plane, spec)), ended: ended.signal }),
				submitVerdictTool({
					...facts,
					scanner: plane.scanner,
					pullRequests: pulls,
					pullRequest: pr,
					criteria: task.acceptance.length,
					gates: gates.manual,
					earlier: verdicts.map(record => ({ verification: record.verification, outcome: record.outcome, head: record.head, comment: record.comment })),
				}),
			];
			const spec: TaskSpec = {
				taskId: session,
				laneId: task.lane,
				repo: task.repo,
				kind,
				base: task.base,
				workspace,
				model,
				budget: verifier.budget,
				purpose: "verification",
				minutes: verifier.sessionMinutes,
				verifier: { task: task.id, head, tools },
			};
			return (this.#options.launch ?? (launched => launchTask(plane, launched)))(spec);
		};
		const prompt = (filled: Session["filled"]): string => {
			if (brief === undefined) throw new Error("the verifier's brief wasn't read");
			return verifierPrompt({ ...brief, main: filled.from === "branch" ? filled.main : "" });
		};
		const options = {
			signal: stop.signal,
			finished: () => verdictRecorded(log, task.id, number),
			followUp: VERIFIER_FOLLOW_UP,
			...(this.#options.sessionPollMs === undefined ? {} : { pollMs: this.#options.sessionPollMs }),
			...(this.#options.say ? { say: this.#options.say } : {}),
		};
		void driveSession(plane, { id: session, lane: task.lane, repo: task.repo }, since, launch, prompt, options)
			.catch((error: unknown) => ({ reason: "failed" as const, followUps: 0, error: error instanceof Error ? error.message : String(error) }))
			.then(result => {
				ended.abort();
				const reason = result.reason === "submitted" ? "verdict" : result.reason === "no_submission" ? "no_verdict" : result.reason;
				const runs = runWallMs(log, task.id, number);
				const minutes = sessionMinutes(log, session, since, this.#now());
				this.#record(task, "verification.ended", { verification: number, session, reason, minutes, run_minutes: runs.wallMs / 60_000, runs: runs.runs });
				this.#options.say?.(`task ${task.id}: verification ${number} ended (${reason})${result.error === undefined ? "" : `: ${result.error}`}`);
				// A halt holds the verification: it starts again, as a new session on the same head, after the lift (§6).
				if (reason === "halted") this.#hold(task, taskHistory(log, task.id), "halted");
				if (reason === "image_flagged") this.#imagesFlagged = true;
			})
			.catch((error: unknown) => this.#options.say?.(`task ${task.id}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(async () => {
				// Its workspace is discarded when it ends (decision 0007 §4).
				if (workspace !== undefined) await rm(workspace, { recursive: true, force: true }).catch(() => {});
				this.#running.delete(task.id);
				this.#settle();
				this.#onSessionEnd();
			});
	}
}

type VerdictBrief = VerifierBrief["earlier"][number];

/** Waits `ms`, or until `signal` is aborted. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const done = (): void => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	const timer = setTimeout(done, ms);
	signal.addEventListener("abort", done, { once: true });
	return promise;
}

/** The task's pull request, from its latest submission by the control plane. */
function pullRequest(plane: Pick<ControlPlane, "log">, taskId: string): string | null {
	let found: string | null = null;
	for (const event of plane.log.readTask(taskId)) {
		if (event.type === "change.submitted" && event.actor === "control-plane" && isRecord(event.payload) && typeof event.payload.pull_request === "string") found = event.payload.pull_request;
	}
	return found;
}

function add(a: Amount, b: Amount): Amount {
	return { nanoUsd: a.nanoUsd + b.nanoUsd, tokens: a.tokens + b.tokens };
}

/** What remains of `budget` after `spent`, never below nothing. */
function unspent(budget: Amount, spent: Amount): Amount {
	return { nanoUsd: Math.max(0, budget.nanoUsd - spent.nanoUsd), tokens: Math.max(0, budget.tokens - spent.tokens) };
}

/** What remains of a lane's or the factory's budget after its spend and the running sessions' unspent budgets; negative when overcommitted. */
function remaining(budget: Amount, spent: Amount, committed: Amount): Amount {
	return { nanoUsd: budget.nanoUsd - spent.nanoUsd - committed.nanoUsd, tokens: budget.tokens - spent.tokens - committed.tokens };
}

function fits(wanted: Amount, left: Amount): boolean {
	return wanted.nanoUsd <= left.nanoUsd && wanted.tokens <= left.tokens;
}
