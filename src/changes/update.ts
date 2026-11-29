import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventLog } from "../event-log/event-log";
import { HaltState } from "../halt/halt";
import { isRecord } from "../util/guards";
import type { ControlClone } from "./clone";
import { GitError } from "./git";
import { taskBranch, type SubmitTask } from "./submit";

/**
 * Delivering `main` to a task's sandbox (decision 0003 §3). The agent asks with the
 * `update_from_main` host tool, and the control plane:
 *
 * 1. checks the halt;
 * 2. fetches `main` and the task's branch from the repository's fixed remote, into the
 *    task's own refs, as a submission does;
 * 3. bundles what the sandbox lacks of each: what they reach beyond the last `main` commit
 *    and branch head it delivered to this task, or beyond the task's base the first time.
 *    It takes these prerequisites from its own record, never from the sandbox, and drops
 *    any that is no longer on `main` or the branch;
 * 4. has the sandbox fetch the bundle, with the workspace's hooks and fsmonitor off, and
 *    point `refs/sf/main` at `main` and `refs/sf/published` at the branch. Nothing is
 *    checked out;
 * 5. records the delivery as `change.delivered`, so the next one bundles only what's new.
 *
 * A halt covering the task stops it before it fetches anything and before the sandbox is
 * given anything. A delivery is recorded only once the sandbox has it.
 */

/**
 * What the sandbox did with a delivery: took it, and its HEAD contains the branch or there
 * is none; took it, and the branch has commits its HEAD lacks; refused it, lacking a commit
 * the bundle requires; or couldn't take it.
 */
export type DeliveryResult = "delivered" | "branch_moved" | "lacking" | "failed";

export interface UpdateContext {
	readonly log: EventLog;
	/** The approver roster, whose halts stop a delivery. */
	readonly approvers: ReadonlySet<string>;
	readonly task: Pick<SubmitTask, "taskId" | "laneId" | "repo" | "base">;
	readonly clone: ControlClone;
	/**
	 * Gives the sandbox the bundle at `file`, whose refs are under `prefix`, or no bundle when
	 * the sandbox already has every commit; then points its `refs/sf/main` at `main`, and its
	 * `refs/sf/published` at `branch` if the task's branch exists.
	 */
	readonly deliver: (file: string | undefined, prefix: string, main: string, branch: string | undefined) => Promise<DeliveryResult>;
}

export type UpdateRefusal = "halted" | "failed";

export type UpdateOutcome =
	| { readonly ok: true; readonly main: string; readonly branch: string | undefined; readonly branchMoved: boolean }
	| { readonly ok: false; readonly code: UpdateRefusal; readonly detail: string };

const SHA = /^[0-9a-f]{40}$/;

export async function updateFromMain(context: UpdateContext): Promise<UpdateOutcome> {
	const { task, clone, log } = context;
	const halted = (): boolean => new HaltState(log, context.approvers).refresh().covers({ lane: task.laneId, repo: task.repo });
	const haltRefusal: UpdateOutcome = { ok: false, code: "halted", detail: "a halt covers this task" };
	if (halted()) return haltRefusal;

	// Fetched from the fixed remote, into the task's own refs, as a submission does.
	const main = await clone.fetchBranch("main", `refs/sf/remote-main/${task.taskId}`);
	if (main === undefined) throw new GitError("the remote has no main branch");
	const branch = await clone.fetchBranch(taskBranch(task.taskId), `refs/sf/remote/${task.taskId}`);
	const tips = branch === undefined ? [main] : [main, branch];

	// The prerequisites: what the control plane last delivered, still on main or the branch.
	// The sandbox's own refs are the agent's to move, so they are never asked.
	const recorded: string[] = [];
	for (const commit of lastDelivery(log, task.taskId)) {
		if (recorded.includes(commit)) continue;
		for (const tip of tips) {
			if (await clone.isAncestor(commit, tip).catch(() => false)) {
				recorded.push(commit);
				break;
			}
		}
	}
	const prefix = `refs/sf/delivery/${task.taskId}`;
	const refs = [`${prefix}/main`, ...(branch === undefined ? [] : [`${prefix}/published`])];
	await clone.run(["update-ref", `${prefix}/main`, main]);
	if (branch !== undefined) await clone.run(["update-ref", `${prefix}/published`, branch]);

	// If the sandbox lacks a commit it was delivered, say because the agent pruned it, the
	// delivery is tried once more with only the base, which its workspace was filled from.
	const base = [task.base];
	const attempts = recorded.length === 0 || (recorded.length === 1 && recorded[0] === task.base) ? [base] : [recorded, base];
	const dir = await mkdtemp(join(tmpdir(), "sf-update-"));
	try {
		let result: DeliveryResult = "failed";
		for (const [index, prerequisites] of attempts.entries()) {
			const excluded = prerequisites.map(commit => `^${commit}`);
			// git leaves out of a bundle a ref its prerequisites already reach, and won't write
			// one with nothing in it; the sandbox then only moves its refs, to commits it has.
			const fresh = (await clone.run(["rev-list", "--max-count=1", ...refs, ...excluded])).trim() !== "";
			const file = fresh ? join(dir, `main-${index}.bundle`) : undefined;
			if (file !== undefined) await clone.run(["bundle", "create", "--quiet", file, ...refs, ...excluded]);
			if (halted()) return haltRefusal;
			result = await context.deliver(file, prefix, main, branch);
			if (result !== "lacking") break;
		}
		if (result === "lacking" || result === "failed") return { ok: false, code: "failed", detail: "main couldn't be added to your workspace" };
		log.append({ type: "change.delivered", actor: "control-plane", task: task.taskId, lane: task.laneId, payload: { main, branch: branch ?? null } });
		return { ok: true, main, branch, branchMoved: result === "branch_moved" };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** The commits the control plane last delivered to the task, by its own record: none before the first delivery. */
function lastDelivery(log: EventLog, taskId: string): string[] {
	let last: string[] = [];
	for (const event of log.read()) {
		if (event.type !== "change.delivered" || event.actor !== "control-plane" || event.task !== taskId || !isRecord(event.payload)) continue;
		last = [event.payload.main, event.payload.branch].filter((commit): commit is string => typeof commit === "string" && SHA.test(commit));
	}
	return last;
}
