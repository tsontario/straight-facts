import { mkdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { taskQueue, type TaskQueue } from "../changes/tool";
import type { JsonValue } from "../event-log/canonical-json";
import { HaltState } from "../halt/halt";
import { checkImages, interruptOnce, interruptUnreadable, launchTask, recordImagesCleared, type ControlPlane, type Session, type SessionPurpose, type TaskSpec } from "../launcher/launcher";
import type { LaneCharter, Window } from "../model-proxy/budgets";
import { Ledger } from "../model-proxy/ledger";
import type { Amount } from "../model-proxy/policy";
import type { Taxonomy } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import type { OrchestratorLimits } from "./policy";
import { windowOpen } from "./record";
import { lostSessions, removeTaskContainers } from "./restart";
import { driveSession, taskPrompt, type SessionEnd, type StopCause } from "./session";
import { taskState } from "./state";
import { recordedTasks, sessionMinutes, taskHistory, type RecordedTask, type TaskHistory } from "./tasks";

/**
 * The orchestrator (decision 0007 §1, §3, §6): the one process that starts sessions. It
 * holds the only model proxy, so one ledger sees every call of every session, runs the
 * approvals pass, and starts each recorded task's sessions through the launcher, keeping
 * the task's queue of submissions, deliveries and catch-ups across them. Its state is the
 * event log: every pass reads the tasks, their sessions, holds and spend from it again,
 * and the halt state is refreshed before every start.
 *
 * A pass over the queue, made every `pollMs` and whenever a session ends:
 *
 * 1. stops each running session whose lane's or the factory's wall-clock window has closed
 *    (L-0027 §1); it ends `lane_window` or `factory_window`, and so does its task;
 * 2. takes the tasks that are queued or held, the highest-priority lane's first (the
 *    charter's `priority`, 1 first), each lane's oldest first, and for each:
 *    - closes it `not_done` if its lane has no open charter (`no_lane`, L-0008 §3), its
 *      kind is no longer declared (`undeclared_kind`, L-0009 §1), its lane's or the
 *      factory's window has closed (`lane_window`, `factory_window`), or its sessions have
 *      used its deadline minutes (`deadline`, L-0027 §1);
 *    - while the orchestrator is stopping, or the last rescan report read didn't clear the
 *      images every session runs, or couldn't be read, starts nothing, and records nothing
 *      of the task's: it stays queued (`refreshImages` says what is recorded). The report
 *      is read only while a task waits to start, at most every `imagesMs`; until the first
 *      read, sessions start, and the launcher's own check still refuses a flagged image;
 *    - leaves it queued, after a session that failed or was lost, until a minute has
 *      passed since that session's end, or five after its second such session
 *      (`RETRY_DELAYS_MS`), so a passing outage doesn't spend its retries at once;
 *    - holds it, `halted`, while a halt covers its lane or repository, or the factory
 *      (L-0005); it starts once the halt is lifted;
 *    - leaves it queued while `policy/orchestrator.toml`'s limits leave no room: sessions
 *      in all, or sessions in its lane;
 *    - holds it, `lane_budget` or `factory_budget`, unless its unspent budget fits what
 *      remains of its lane's and the factory's budget after their spend and after the
 *      unspent budgets of the sessions running (L-0027 §3). The first such hold of a
 *      lane's tasks, or of the factory's, is an interruption (L-0032 §2.3), with the
 *      remaining budget and the held tasks as evidence. It starts once it fits;
 *    - otherwise starts its next session.
 *
 * `task.held` is recorded once per task and code. A task's unspent budget is its recorded
 * budget, plus every raise an approver approved and its session carried out
 * (`reserved.taken`), less its spend; that sum is also what its session registers with
 * the model proxy, whose ledger counts the task's spend across sessions. A running
 * session's unspent budget is read the same way at each pass, so a raise approved while it
 * runs counts against its lane's and the factory's budget.
 *
 * A session records `task.session_started`, with its number, purpose and minutes, before
 * its launch, and `task.session_ended`, with its reason, pull request, minutes used and
 * follow-ups, once it has stopped. Its minutes are the task's deadline minutes less what
 * its earlier sessions used; the launcher kills it when they run out. The first session
 * is `work`; a session after one that failed or was lost is a `retry`. Then:
 *
 * - `submitted`: the task awaits its gates and verification (decision 0007 §4, a later step);
 * - `failed` or `lost`: the task is queued again, to be retried after the delay above,
 *   unless it was its third such session, when it closes `not_done`, reason `failed`;
 * - `image_flagged`, the launcher having refused the launch because the latest rescan
 *   report doesn't clear the images: the task is queued again, with no retry spent, and no
 *   session starts until a report read later clears them;
 * - any other reason closes it `not_done` with that reason: `no_submission`, `deadline`,
 *   `budget`, `halted` (L-0005 §4: the control plane doesn't resume an agent's work a
 *   halt stopped), `interrupted`, `lane_window` or `factory_window`.
 *
 * Stopping: the first `interrupt()` stops starting sessions and waits for the running ones
 * to end; a second stops them at once, and each ends `interrupted`.
 */

export interface OrchestratorOptions {
	readonly plane: ControlPlane;
	/** The lane charters, by lane id, read when the orchestrator starts. */
	readonly lanes: ReadonlyMap<string, LaneCharter>;
	/** The factory's budget, and its wall-clock window, undefined when the file gives none. */
	readonly factory: { readonly budget: Amount; readonly window: Window | undefined };
	readonly limits: OrchestratorLimits;
	readonly taxonomy: Taxonomy;
	/** Where each session's workspace is made, a fresh directory of its own. */
	readonly workspaces: string;
	/** Launches a session; the launcher's `launchTask` by default. */
	readonly launch?: (spec: TaskSpec) => Promise<Session>;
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
	/** The time windows are checked at, and a lost session's sandbox stopped at; now by default. */
	readonly now?: () => Date;
	/** Removes a lost session's containers and networks; by the task's Docker label by default. */
	readonly removeContainers?: (taskId: string) => Promise<void>;
	/** Tells the operator what happens, a line at a time. */
	readonly say?: (line: string) => void;
}

/** Why a queued task closes before a session starts: a code of `task.closed`. */
type Closure = "no_lane" | "undeclared_kind" | "lane_window" | "factory_window" | "deadline";

interface Running {
	readonly task: RecordedTask;
	readonly stop: AbortController;
}

/** At most this many `retry` sessions per task (decision 0007 §3): the task closes at its third failure. */
export const MAX_RETRIES = 2;
/** How long a task waits after its first, then its second, failed or lost session before it is retried. */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000];
const POLL_MS = 10_000;
const APPROVALS_MS = 30_000;
const IMAGES_MS = 60_000;
/** How long the rescan report may stay unreadable before the approvers are told: a passing outage tells them nothing. */
export const UNREADABLE_MS = 10 * 60_000;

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

	/** The tasks whose sessions run. */
	get running(): readonly string[] {
		return [...this.#running.keys()];
	}

	/**
	 * Restarts after a crash (decision 0007 §1, `restart.ts`): for every session the log
	 * shows as started and not ended, removes its containers and networks, records its
	 * sandbox stopped and its session ended `lost`, and queues its task again as a retry,
	 * or closes it once its retries are spent. Every charge is computed before anything is
	 * recorded.
	 */
	async recover(): Promise<void> {
		const { log, approvers } = this.#options.plane;
		const lost = lostSessions(log, approvers);
		const now = this.#now();
		for (const { task, session, unstopped, minutes } of lost) {
			await (this.#options.removeContainers ?? removeTaskContainers)(task.id);
			if (unstopped !== undefined) this.#record(task, "sandbox.stopped", { reason: "lost", exit_code: null, wall_ms: Math.max(0, now.getTime() - unstopped) });
			this.#record(task, "task.session_ended", { role: "doer", session: session.number, reason: "lost", pull_request: pullRequest(this.#options.plane, task.id), minutes, follow_ups: 0 });
			this.#options.say?.(`task ${task.id}: session ${session.number} was lost; ${minutes.toFixed(2)} minutes charged`);
			this.#conclude(task, "lost");
		}
	}

	/** One pass over the queue: see the module's comment. Returns whether a task waits to start, so the images are worth checking. */
	pass(): boolean {
		let waits = false;
		const { plane, lanes, limits, factory } = this.#options;
		const now = this.#now();
		for (const run of this.#running.values()) {
			const closed = this.#closedWindow(run.task, now);
			if (closed !== undefined && !run.stop.signal.aborted) run.stop.abort(closed satisfies StopCause);
		}
		const halts = this.#halts.refresh();
		const ledger = Ledger.fromLog(plane.log);
		const priority = (task: RecordedTask): number => lanes.get(task.lane)?.priority ?? Number.POSITIVE_INFINITY;
		const waiting = recordedTasks(plane.log, plane.approvers)
			.filter(task => !this.#running.has(task.id))
			.filter(task => {
				const state = taskState(plane.log, plane.approvers, task.id)?.state;
				return state === "queued" || state === "held";
			})
			.sort((a, b) => priority(a) - priority(b) || a.seq - b.seq);
		for (const task of waiting) {
			const history = taskHistory(plane.log, task.id);
			const left = task.deadlineMinutes - history.minutesUsed;
			const closure = this.#closure(task, now) ?? (left > 0 ? undefined : "deadline");
			if (closure !== undefined) {
				this.#close(task, closure);
				continue;
			}
			if (this.#stopping) continue;
			waits = true;
			if (this.#imagesFlagged) continue;
			// A session that failed or was lost is retried only once time has passed since it ended.
			const last = history.sessions.at(-1)?.ended;
			if (last !== undefined && (last.reason === "failed" || last.reason === "lost") && now.getTime() - last.at < retryDelay(history.failures)) continue;
			if (halts.covers({ lane: task.lane, repo: task.repo })) {
				this.#hold(task, history, "halted");
				continue;
			}
			const inLane = [...this.#running.values()].filter(run => run.task.lane === task.lane);
			if (this.#running.size >= limits.sessions || inLane.length >= limits.sessionsPerLane) continue;
			const budget = add(task.budget, history.raises);
			const wanted = unspent(budget, ledger.spent({ task: task.id }));
			// A running session's budget is read again each time: an approver may raise it while it runs.
			const committed = (runs: Iterable<Running>): Amount =>
				[...runs].reduce((sum, run) => add(sum, unspent(add(run.task.budget, taskHistory(plane.log, run.task.id).raises), ledger.spent({ task: run.task.id }))), { nanoUsd: 0, tokens: 0 });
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
			this.#start(task, history, left, budget);
		}
		this.#settle();
		return waits;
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
	 * session ends, after asking about the images at most every `imagesMs`, and a pass over
	 * the approvals channel every `approvalsMs`. Resolves once `interrupt()` was called and
	 * every session has ended.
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
		this.#onSessionEnd = passing;
		approve();
		passing();
		const queue = setInterval(passing, this.#options.pollMs ?? POLL_MS);
		const approvals = setInterval(approve, this.#options.approvalsMs ?? APPROVALS_MS);
		try {
			await this.#drained.promise;
		} finally {
			clearInterval(queue);
			clearInterval(approvals);
			await Promise.all([approving, checking]);
		}
	}

	/**
	 * The first call stops starting sessions and lets the running ones end; the second
	 * stops every running session at once, each ending `interrupted`.
	 */
	interrupt(): "stopping" | "stopped" {
		if (!this.#stopping) {
			this.#stopping = true;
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

	/** Resolves `drained` once stopping with nothing running. */
	#settle(): void {
		if (this.#stopping && this.#running.size === 0) this.#drained.resolve();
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

	#close(task: RecordedTask, reason: string): void {
		this.#record(task, "task.closed", { outcome: "not_done", reason });
		this.#options.say?.(`task ${task.id}: closed, not done (${reason})`);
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
			evidence: { remaining: { money_usd: budget.remaining.nanoUsd / 1_000_000_000, tokens: budget.remaining.tokens }, held },
		});
	}

	#start(task: RecordedTask, history: TaskHistory, minutes: number, budget: Amount): void {
		const { plane, taxonomy } = this.#options;
		const number = history.sessions.length + 1;
		const purpose: SessionPurpose = history.sessions.length === 0 ? "work" : "retry";
		const since = this.#record(task, "task.session_started", { role: "doer", session: number, purpose, minutes });
		this.#options.say?.(`task ${task.id}: session ${number} (${purpose}) started, ${minutes.toFixed(2)} minutes`);
		const stop = new AbortController();
		this.#running.set(task.id, { task, stop });
		const kind = taxonomy.kinds.get(task.kind);
		const launch = async (): Promise<Session> => {
			if (kind === undefined) throw new Error(`${task.kind} is not a declared kind`);
			mkdirSync(this.#options.workspaces, { recursive: true, mode: 0o700 });
			const workspace = await mkdtemp(join(this.#options.workspaces, `${task.id}-`));
			let queue = this.#queues.get(task.id);
			if (queue === undefined) this.#queues.set(task.id, (queue = taskQueue()));
			const spec: TaskSpec = { taskId: task.id, laneId: task.lane, repo: task.repo, kind, base: task.base, workspace, model: task.model, budget, purpose, minutes, queue };
			return (this.#options.launch ?? (launched => launchTask(plane, launched)))(spec);
		};
		const options = { signal: stop.signal, ...(this.#options.sessionPollMs === undefined ? {} : { pollMs: this.#options.sessionPollMs }), ...(this.#options.say ? { say: this.#options.say } : {}) };
		void driveSession(plane, task, since, launch, filled => taskPrompt(task, task.repo, filled, { number, purpose }), options)
			.catch((error: unknown) => ({ reason: "failed" as const, followUps: 0, error: error instanceof Error ? error.message : String(error) }))
			.then(result => {
				const used = sessionMinutes(plane.log, task.id, since, this.#now());
				this.#record(task, "task.session_ended", { role: "doer", session: number, reason: result.reason, pull_request: pullRequest(plane, task.id), minutes: used, follow_ups: result.followUps });
				this.#options.say?.(`task ${task.id}: session ${number} ended (${result.reason})${result.error === undefined ? "" : `: ${result.error}`}`);
				this.#conclude(task, result.reason);
			})
			.catch((error: unknown) => this.#options.say?.(`task ${task.id}: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				this.#running.delete(task.id);
				this.#settle();
				this.#onSessionEnd();
			});
	}

	/** What follows a session's end, once it is recorded (decision 0007 §3). */
	#conclude(task: RecordedTask, reason: SessionEnd): void {
		const { log, approvers } = this.#options.plane;
		// A submission stands: a lost session that submitted leaves its task submitted.
		if (taskState(log, approvers, task.id)?.state !== "queued") return;
		if (reason === "failed" || reason === "lost") {
			if (taskHistory(log, task.id).failures > MAX_RETRIES) this.#close(task, "failed");
			return;
		}
		// The images, not the task, kept it from starting: it waits, with no retry spent, until a report clears them.
		if (reason === "image_flagged") {
			this.#imagesFlagged = true;
			return;
		}
		this.#close(task, reason);
	}
}

/** The task's pull request, from its latest submission by the control plane. */
function pullRequest(plane: Pick<ControlPlane, "log">, taskId: string): string | null {
	let url: string | null = null;
	for (const event of plane.log.readTask(taskId)) {
		if (event.type === "change.submitted" && event.actor === "control-plane" && isRecord(event.payload) && typeof event.payload.pull_request === "string") url = event.payload.pull_request;
	}
	return url;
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
