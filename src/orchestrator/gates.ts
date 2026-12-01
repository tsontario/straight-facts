import type { ControlClone } from "../changes/clone";
import { protectedCoreAt, taskBranch } from "../changes/submit";
import { gatesFor, type Gate, type Taxonomy } from "../tasks/taxonomy";
import type { CheckRun } from "./github";

/**
 * A task's gates on a head (decision 0007 §4, L-0009): its kind's gates, the gates
 * required for all, and the path gates its net change from `main` triggers (`gatesFor()`),
 * with the protected core read from the task's base, as `submit_work` reads it. Each is
 * judged by its `enforced` value:
 *
 * - `ci`: the conclusion of the GitHub Actions check run of the same name on the head:
 *   `passed` for `success`, `failed` for any other conclusion, and `timed_out` if none has
 *   concluded after a fixed wait;
 * - `manual`: the verifier judges it;
 * - `review`: an approver's review before merge, which branch protection enforces (L-0039);
 *   not part of done.
 */

export type GateOutcome = "passed" | "failed" | "timed_out";

/** The gates a task must pass on `head`, by how each is enforced. */
export interface HeadGates {
	readonly ci: readonly Gate[];
	readonly manual: readonly Gate[];
}

/**
 * The task's gates on `head`, from the control plane's clone: its kind's, and the path
 * gates its net change triggers, measured from the newest `main` commit the head contains.
 */
export async function gatesOn(clone: ControlClone, taxonomy: Taxonomy, task: { readonly id: string; readonly kind: string; readonly base: string }, head: string): Promise<HeadGates> {
	const kind = taxonomy.kinds.get(task.kind);
	if (kind === undefined) throw new Error(`${task.kind} is not a declared kind`);
	const main = await clone.fetchBranch("main", `refs/sf/remote-main/${task.id}`);
	if (main === undefined) throw new Error("the remote has no main branch");
	const branch = await clone.fetchBranch(taskBranch(task.id), `refs/sf/remote/${task.id}`);
	if (branch === undefined || !(await clone.isAncestor(head, branch))) throw new Error(`${taskBranch(task.id)} doesn't contain ${head}`);
	const netBase = (await clone.run(["merge-base", main, head])).trim();
	const paths = (await clone.run(["diff", "--name-only", "-z", "--no-renames", netBase, head])).split("\0").filter(Boolean);
	const gates = gatesFor(taxonomy, kind, paths, await protectedCoreAt(clone, task.base));
	return { ci: gates.filter(gate => gate.enforced === "ci"), manual: gates.filter(gate => gate.enforced === "manual") };
}

/** A `ci` gate's outcome from the head's check runs, or undefined while its check run hasn't concluded. */
export function ciOutcome(gate: Gate, runs: readonly CheckRun[]): { readonly result: GateOutcome; readonly conclusion: string } | undefined {
	const run = runs.find(candidate => candidate.name === gate.id);
	if (run === undefined || run.status !== "completed" || run.conclusion === null) return undefined;
	return { result: run.conclusion === "success" ? "passed" : "failed", conclusion: run.conclusion };
}
