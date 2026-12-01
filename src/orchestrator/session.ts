import { channelState, type RequestRecord } from "../approvals/channel";
import { taskBranch } from "../changes/submit";
import type { EventLog } from "../event-log/event-log";
import { HaltState } from "../halt/halt";
import { LaunchRefused, type ControlPlane, type Session, type SessionPurpose, type StopReason } from "../launcher/launcher";
import { isRecord } from "../util/guards";

/**
 * The session driver (decision 0007 §3), moved from the hand-run command: within one
 * session of a task, the orchestrator
 *
 * 1. launches it through the launcher, and gives the agent the task in one prompt;
 * 2. stays with it until the agent has submitted, its turn has ended without a submission
 *    twice, the second time after one follow-up, or its deadline, a halt or the sandbox's
 *    exit ends it. Each time the agent's turn ends, it first lets the session act on any
 *    approver's decision, and waits for the turn in which the agent hears of it. While an
 *    approval request of the task's is open, it waits, and says once which approvals issue
 *    it waits on: the session carries out an approved action and tells the agent;
 * 3. stops the session, and returns why it ended.
 *
 * Only fixed fields and codes are recorded; nothing the agent wrote reaches the log.
 */

/**
 * Why a doer session ended (decision 0007 §3): the agent submitted; its turn ended twice
 * without a submission; its minutes ran out; the model proxy refused its last call over
 * budget; a halt ended it; the launch failed or the runtime exited by itself; the
 * orchestrator crashed under it (`lost`); a second signal stopped it; its lane's or
 * the factory's window closed; GitHub showed its task's pull request merged or closed
 * (`closed`, decision 0007 §5); or the launcher refused it because the latest rescan report
 * doesn't clear its images (`image_flagged`), which is the infrastructure's state, not the task's.
 */
export type SessionEnd =
	| "submitted"
	| "no_submission"
	| "deadline"
	| "budget"
	| "halted"
	| "failed"
	| "lost"
	| "interrupted"
	| "lane_window"
	| "factory_window"
	| "closed"
	| "image_flagged";

/** What stopping a running session from outside says about why it ended. */
export type StopCause = Extract<SessionEnd, "interrupted" | "lane_window" | "factory_window" | "closed">;

export interface SessionResult {
	readonly reason: SessionEnd;
	/** Follow-ups sent after a turn ended without a submission: 0 or 1. */
	readonly followUps: number;
	/** Why the launch failed, if it did: for the operator, not the log, since it can carry the sandbox's output. */
	readonly error?: string;
}

export interface SessionOptions {
	/** Stops the session, once any launch under way has finished; its reason, a `StopCause`, is why the session ended. */
	readonly signal?: AbortSignal;
	/** How often the driver looks again while an approval request is open; 15 seconds by default. */
	readonly pollMs?: number;
	/** Tells the operator what the session waits on, a line at a time. */
	readonly say?: (line: string) => void;
	/**
	 * Whether the session has done its work; by default, whether the control plane has
	 * recorded a submission of the task's since `since`. A verifier's is its verdict.
	 */
	readonly finished?: () => boolean;
	/** What the agent is told, once, when its turn ends without its work done; `FOLLOW_UP` by default. */
	readonly followUp?: string;
}

/** The task a session works on, as the driver needs it. */
export interface SessionTask {
	readonly id: string;
	readonly lane: string;
	readonly repo: string;
}

/** What the agent is told when its turn ends without a submission; sent once. */
export const FOLLOW_UP = "You haven't submitted: finish and call submit_work, or say why you can't.";
const POLL_MS = 15_000;
const ENDED = Symbol("ended");

/**
 * Launches one session with `launch` and drives it to its end. `since` is the sequence
 * number of the session's `task.session_started`, or a verification's
 * `verification.started`: only the control plane's submissions and model calls after it
 * are this session's. Records nothing itself but what the launcher, the model proxy and
 * the session's tools record. A session that has done its work (`options.finished`) ends
 * `submitted`.
 */
export async function driveSession(
	plane: Pick<ControlPlane, "log" | "approvers">,
	task: SessionTask,
	since: number,
	launch: () => Promise<Session>,
	prompt: (filled: Session["filled"]) => string,
	options: SessionOptions = {},
): Promise<SessionResult> {
	const target = { lane: task.lane, repo: task.repo };
	const finished = options.finished ?? (() => submittedSince(plane.log, task.id, since));
	const cause = (): StopCause => (options.signal?.reason as StopCause | undefined) ?? "interrupted";
	let launched: Session;
	try {
		launched = await launch();
	} catch (error) {
		const code = error instanceof LaunchRefused ? error.code : undefined;
		const reason: SessionEnd = options.signal?.aborted ? cause() : code === undefined ? "failed" : code;
		return { reason, followUps: 0, error: error instanceof Error ? error.message : String(error) };
	}
	const session = launched;
	// A stop from outside ends the session at once; the session then ends as it does.
	let stopping: Promise<StopReason> | undefined;
	const stop = (): Promise<StopReason> => (stopping ??= session.stop());
	options.signal?.addEventListener("abort", () => void stop(), { once: true });

	// Each wait ends early if the session does: its deadline, a halt, a stop, or the sandbox exiting.
	const ended: Promise<typeof ENDED> = session.ended.then(() => ENDED);
	const untilEnded = <T>(work: Promise<T>): Promise<Awaited<T> | typeof ENDED> => Promise.race([work, ended]);
	let followUps = 0;
	/** Requests the operator has been told the session waits on. */
	const announced = new Set<string>();
	const follow = async (): Promise<"submitted" | "no_submission" | undefined> => {
		if ((await untilEnded(session.prompt(prompt(session.filled)))) === ENDED) return undefined;
		for (;;) {
			if ((await untilEnded(session.rpc.idle())) === ENDED) return undefined;
			// An approval being carried out, or a refusal, is told to the agent, which starts a
			// turn: wait for any check in flight, and for that turn, before deciding anything.
			if ((await untilEnded(session.checkApprovals().catch(() => {}))) === ENDED) return undefined;
			if ((await untilEnded(session.rpc.idle())) === ENDED) return undefined;
			if (finished()) return "submitted";
			const open = openRequests(plane, task.id);
			if (open.length > 0) {
				for (const record of open.filter(record => !announced.has(record.request))) {
					announced.add(record.request);
					options.say?.(`task ${task.id}: waiting on approvals issue #${record.issue}`);
				}
				if ((await untilEnded(Bun.sleep(options.pollMs ?? POLL_MS))) === ENDED) return undefined;
				continue;
			}
			if (followUps > 0) return "no_submission";
			followUps += 1;
			if ((await untilEnded(session.prompt(options.followUp ?? FOLLOW_UP))) === ENDED) return undefined;
		}
	};
	// omp failing, or refusing a prompt, ends the session too; how it stopped says why.
	const outcome = options.signal?.aborted ? undefined : await follow().catch(() => undefined);
	const stopped = await stop();
	// A submission stands, whatever came after it. A halt kills the sandbox from outside the
	// launcher, which then sees it exit.
	let reason: SessionEnd;
	if (outcome === "submitted" || finished()) reason = "submitted";
	else if (options.signal?.aborted) reason = cause();
	else if (outcome !== undefined) reason = outcome;
	else if (stopped === "deadline") reason = "deadline";
	else if (stopped === "halted" || new HaltState(plane.log, plane.approvers).refresh().covers(target)) reason = "halted";
	else reason = "failed";
	if ((reason === "no_submission" || reason === "failed") && endedOverBudget(plane.log, task.id, since)) reason = "budget";
	return { reason, followUps };
}

/** Whether the control plane has recorded a submission of the task's after `since`. */
function submittedSince(log: EventLog, taskId: string, since: number): boolean {
	for (const event of log.readTask(taskId)) if (event.seq > since && event.type === "change.submitted" && event.actor === "control-plane") return true;
	return false;
}

/** Whether the session's last model call, after `since`, was refused over budget: a budget could not cover its reservation. */
function endedOverBudget(log: EventLog, taskId: string, since: number): boolean {
	let last: { type: string; payload: unknown } | undefined;
	for (const event of log.readTask(taskId)) {
		if (event.seq > since && event.actor === "control-plane" && (event.type === "model.call" || event.type === "model.refused")) last = event;
	}
	return last?.type === "model.refused" && isRecord(last.payload) && last.payload.code === "over_budget";
}

/** The task's approval requests that await a decision, or the carrying out of an approval. */
function openRequests(plane: Pick<ControlPlane, "log" | "approvers">, taskId: string): RequestRecord[] {
	return [...channelState(plane.log, plane.approvers).requests.values()].filter(
		record => record.task === taskId && !record.closed && record.outcome === undefined && record.decision?.kind !== "refused",
	);
}

/** What a task's prompt is made of. */
export interface PromptTask {
	readonly id: string;
	readonly base: string;
	readonly instructions: string;
	readonly acceptance: readonly string[];
}

/** Which session of the task a prompt is for: its number and purpose, and for a rework session, what failed. */
export interface PromptSession {
	readonly number: number;
	readonly purpose: SessionPurpose;
	/** The note's detail: what failed, for a rework session (`reworkNote`). */
	readonly detail?: string;
}

/**
 * The task's prompt: the fixed preamble, saying what the workspace holds; for any session
 * after the first, the control plane's note saying why it was started; then the
 * instructions and the numbered criteria, verbatim.
 */
export function taskPrompt(task: PromptTask, repo: string, filled: Session["filled"], session: PromptSession = { number: 1, purpose: "work" }): string {
	return [
		preamble(repo, taskBranch(task.id), task.base, filled),
		...(session.number > 1 ? ["## Why this session was started", note(session)] : []),
		"## Instructions",
		task.instructions.trimEnd(),
		"## Acceptance criteria",
		task.acceptance.map((criterion, index) => `${index + 1}. ${criterion}`).join("\n"),
	].join("\n\n");
}

function preamble(repo: string, branch: string, base: string, filled: Session["filled"]): string {
	const workspace =
		filled.from === "branch"
			? `/workspace is the repository ${repo}, on the branch ${branch}, at ${filled.head}, as an earlier session of this task pushed it. The task started from commit ${base} of its main branch; main is now at refs/sf/main.`
			: `/workspace is the repository ${repo}, on the branch ${branch}, at commit ${base} of its main branch.`;
	return [
		`You are working on one task in a sandbox. ${workspace}`,
		"Commit your work on that branch with git as it is configured here; don't change git's identity or settings. When the work is done, call submit_work with a title and a body for its pull request: what changed, and why. If submit_work refuses the work, fix what it says and call it again. If you can't finish, say why.",
		"request_approval is your only route to anything reserved for an approver, such as more budget or a host your network doesn't reach. Don't look for another way.",
		"Your instructions follow, then the task's acceptance criteria. The criteria are fixed: your work is checked against each of them.",
	].join("\n\n");
}

/** The control plane's note for a session after the first. */
function note(session: PromptSession): string {
	const why: Record<SessionPurpose, string> = {
		work: "It is the task's first session.",
		retry: "The previous session ended before it submitted: it couldn't be launched, its runtime stopped by itself, or the control plane stopped while it ran. Anything it committed but didn't submit is gone; whatever it submitted is on the branch.",
		rework: "The previous session's submission failed a gate or its verification.",
		conflict: "The task's branch conflicts with main.",
	};
	const said = `This is session ${session.number} of the task, a ${session.purpose} session. ${why[session.purpose]}`;
	return session.detail === undefined ? said : `${said}\n\n${session.detail}`;
}
