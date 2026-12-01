import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { CodeownersError } from "../control-plane/codeowners";
import { FACTORY_BOT } from "../control-plane/identity";
import { HaltState } from "../halt/halt";
import { isRecord } from "../util/guards";
import type { ControlClone } from "./clone";
import { GitError } from "./git";
import type { Publisher } from "./publish";
import { forbiddenPaths, handBack, newOutsideImages, protectedCoreAt, taskBranch, type HandBackResult, type SubmitContext, type SubmitTask } from "./submit";

/**
 * A clean catch-up of a task's branch with `main`, by the control plane (decision 0003 §4).
 * It:
 *
 * 1. checks the halt;
 * 2. fetches `main` and the task's branch from the repository's fixed remote, into the
 *    task's own refs, as a submission does. With no branch yet, or one that already
 *    contains `main`, there is nothing to do;
 * 3. merges `main` into the branch in its own clone, with `git merge-tree`, which checks
 *    nothing out;
 * 4. if the merge is clean, commits it as the factory bot, with git's plumbing. Before
 *    pushing, it judges the merge's net change from `main` as a submission's: every path
 *    must pass the kind's `writes`, read with the protected core of the task's base, and
 *    the workflow rule. A clean merge follows renames, so a task's edit to a file `main`
 *    moved lands at the new path, which the kind may not write;
 * 5. checks the halt again, pushes the merge to the branch, a fast-forward, and records
 *    `change.synced`, with the branch head it merged `main` into; then, if the task's
 *    session is running, hands the merge back to the sandbox, as a lockfile rewrite is;
 * 6. if the merge isn't clean, or its net change fails those checks, records
 *    `change.conflicted`, once per `main` commit and branch head, and leaves the branch
 *    alone. Resolving the conflict is an agent's (§5): the orchestrator starts a
 *    `conflict` session for it (decision 0007 §5).
 *
 * The orchestrator calls it for every task with an open pull request once `main` has moved,
 * through the task's running session if it has one (`Session.catchUp`), and with no session
 * otherwise; never while the task is gating or verifying (decision 0007 §5).
 *
 * A task's catch-ups run in its queue, with its submissions and deliveries: a catch-up
 * landing between a submission's fast-forward check and its push would make that push fail.
 * The orchestrator keeps that queue across the task's sessions.
 */

export interface CatchUpContext {
	readonly log: EventLog;
	/** The approver roster, whose halts stop a catch-up. */
	readonly approvers: ReadonlySet<string>;
	readonly task: Pick<SubmitTask, "taskId" | "laneId" | "repo" | "base" | "kind">;
	readonly clone: ControlClone;
	readonly publisher: Pick<Publisher, "push">;
	/** Gives the running session's sandbox a commit, as `SubmitContext.handBack` does; absent when no session runs. */
	readonly handBack?: SubmitContext["handBack"];
}

/**
 * Why a branch can't be caught up cleanly: the merge conflicts; its net change touches a
 * path the kind may not write, or a CI workflow or action; the base's CODEOWNERS, which
 * says what the kind may write, can't be read exactly; or the merge makes a Markdown file
 * show an image from outside the repository that `main` didn't, as a clean merge of a
 * task's reference definition with `main`'s use of it can.
 */
export type ConflictReason = "conflict" | "writes" | "workflows" | "codeowners" | "media";

/** `workspace`: how the merge reached the running session's sandbox; `no_session`; or `halted`, if a halt raised after the push kept it from being handed back. */
export type CatchUpOutcome =
	| { readonly result: "halted" }
	| { readonly result: "no_branch"; readonly main: string }
	| { readonly result: "up_to_date"; readonly main: string; readonly branch: string }
	| { readonly result: "synced"; readonly main: string; readonly commit: string; readonly workspace: "no_session" | "halted" | HandBackResult }
	| { readonly result: "conflicted"; readonly main: string; readonly branch: string; readonly reason: ConflictReason };

/** How much git output about the merge's net change the control plane reads. */
const MAX_LISTING_BYTES = 16 * 1024 * 1024;

export async function catchUp(context: CatchUpContext): Promise<CatchUpOutcome> {
	const { task, clone, log } = context;
	const record = (type: string, payload: JsonValue): void => {
		log.append({ type, actor: "control-plane", task: task.taskId, lane: task.laneId, payload });
	};
	const halted = (): boolean => new HaltState(log, context.approvers).refresh().covers({ lane: task.laneId, repo: task.repo });
	if (halted()) return { result: "halted" };

	// Fetched from the fixed remote, into the task's own refs, as a submission does.
	const name = taskBranch(task.taskId);
	const main = await clone.fetchBranch("main", `refs/sf/remote-main/${task.taskId}`);
	if (main === undefined) throw new GitError("the remote has no main branch");
	const branch = await clone.fetchBranch(name, `refs/sf/remote/${task.taskId}`);
	if (branch === undefined) return { result: "no_branch", main };
	if (await clone.isAncestor(main, branch)) return { result: "up_to_date", main, branch };

	// Recorded once per main commit and branch head, so a caller retrying doesn't flood the log.
	const conflicted = (reason: ConflictReason): CatchUpOutcome => {
		if (!conflictRecorded(log, task.taskId, main, branch)) record("change.conflicted", { branch: name, head: branch, main, reason });
		return { result: "conflicted", main, branch, reason };
	};
	const merged = await clone.mergeTree(branch, main);
	if (!merged.clean) return conflicted("conflict");
	const env = {
		GIT_AUTHOR_NAME: FACTORY_BOT.name,
		GIT_AUTHOR_EMAIL: FACTORY_BOT.email,
		GIT_COMMITTER_NAME: FACTORY_BOT.name,
		GIT_COMMITTER_EMAIL: FACTORY_BOT.email,
	};
	const merge = (await clone.run(["commit-tree", merged.tree, "-p", branch, "-p", main, "-F", "-"], { env, stdin: `Merge main into ${name}\n` })).trim();

	// The merge's net change, as a submission's is judged: from the merge base of main and the
	// merge, which is main itself.
	let isProtected: (path: string) => boolean;
	try {
		isProtected = await protectedCoreAt(clone, task.base);
	} catch (error) {
		if (error instanceof CodeownersError) return conflicted("codeowners");
		throw error;
	}
	const paths = (await clone.run(["diff", "--name-only", "-z", "--no-renames", main, merge], { maxBytes: MAX_LISTING_BYTES })).split("\0").filter(Boolean);
	const forbidden = forbiddenPaths(task.kind, paths, isProtected);
	if (forbidden !== undefined) return conflicted(forbidden.code);
	// As a submission's merge is: it may show only the outside images main already did.
	if ((await newOutsideImages(clone, merge, main)).length > 0) return conflicted("media");

	if (halted()) return { result: "halted" };
	await context.publisher.push(clone, merge, name);
	record("change.synced", { branch: name, commit: merge, main, head: branch });
	if (context.handBack === undefined) return { result: "synced", main, commit: merge, workspace: "no_session" };
	// Pushed, but a halt raised since keeps the sandbox from being handed anything.
	if (halted()) return { result: "synced", main, commit: merge, workspace: "halted" };
	// The sandbox fast-forwards to the merge only if its HEAD is still the branch's old head.
	const dir = await mkdtemp(join(tmpdir(), "sf-catch-up-"));
	try {
		const workspace = await handBack({ clone, task, handBack: context.handBack }, branch, merge, dir);
		return { result: "synced", main, commit: merge, workspace };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Whether the control plane has recorded this task's branch, at `head`, as conflicted with `main`. */
function conflictRecorded(log: EventLog, taskId: string, main: string, head: string): boolean {
	for (const event of log.read()) {
		if (event.type !== "change.conflicted" || event.actor !== "control-plane" || event.task !== taskId || !isRecord(event.payload)) continue;
		if (event.payload.main === main && event.payload.head === head) return true;
	}
	return false;
}
