import { verbatim } from "../approvals/channel";
import { taskBranch } from "../changes/submit";
import type { EventLog } from "../event-log/event-log";
import type { SessionPurpose } from "../launcher/launcher";
import type { Gate } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import type { GateOutcome } from "./gates";
import { HEAD_MOVES, taskState } from "./state";
import { taskHistory } from "./tasks";
import type { CriterionValue, GateValue, Outcome, Verdict } from "./verdict";

/**
 * What follows a task's submission (decision 0007 §4), read from the event log: its gates
 * on the branch's head, its verifications and their verdicts, and from them the next step
 * the orchestrator takes. The log is the orchestrator's only state, so a restarted
 * orchestrator takes the same step.
 */

/** A `ci` gate's recorded result on a head. */
export interface GateRecord {
	readonly gate: string;
	readonly result: GateOutcome;
	readonly conclusion: string | null;
}

/** A recorded verdict, without its words, which only its comment holds. */
export interface VerdictRecord {
	readonly verification: number;
	readonly head: string;
	readonly outcome: Outcome;
	readonly criteria: readonly CriterionValue[];
	readonly gates: readonly { readonly gate: string; readonly value: GateValue }[];
	readonly digest: string;
	readonly comment: string;
	readonly commentId: number;
}

/** One of a task's verifications, from its `verification.started`, `verification.ended` and `verification.verdict`. */
export interface VerificationRecord {
	readonly number: number;
	/** The verifier session's id, `<task>--v<n>`. */
	readonly session: string;
	readonly head: string;
	/** The sequence number of its `verification.started`. */
	readonly seq: number;
	/** How it ended, and when its end was recorded, epoch milliseconds; undefined while it runs, or if it was lost and not yet recorded so. */
	readonly ended?: { readonly reason: string; readonly at: number };
	readonly verdict?: VerdictRecord;
}

/** A task's progress past its submission. */
export interface Progress {
	/** The branch's head, as the control plane last pushed it. */
	readonly head: string | undefined;
	/** Whether its latest doer session submitted. */
	readonly submitted: boolean;
	/** The latest result of each `ci` gate on the head. */
	readonly gates: ReadonlyMap<string, GateRecord>;
	readonly verifications: readonly VerificationRecord[];
	/** The heads `task.verified` was recorded for. */
	readonly verified: ReadonlySet<string>;
}

const GATE_OUTCOMES: readonly string[] = ["passed", "failed", "timed_out"];
const OUTCOMES: readonly string[] = ["pass", "fail", "criteria"];
const CRITERION_VALUES: readonly string[] = ["met", "not_met", "not_checkable"];
const GATE_VALUES: readonly string[] = ["passed", "failed"];

/** The task's progress, from the control plane's events of the task; with `before`, from those before that sequence number only. */
export function taskProgress(log: EventLog, taskId: string, before = Number.POSITIVE_INFINITY): Progress {
	let head: string | undefined;
	let submitted = false;
	const results: { readonly head: string; readonly record: GateRecord }[] = [];
	const verifications: VerificationRecord[] = [];
	const verified = new Set<string>();
	const update = (number: unknown, change: (record: VerificationRecord) => VerificationRecord): void => {
		const index = verifications.findIndex(record => record.number === number);
		const record = verifications[index];
		if (record) verifications[index] = change(record);
	};
	for (const event of log.readTask(taskId)) {
		if (event.seq >= before) break;
		if (event.actor !== "control-plane" || !isRecord(event.payload)) continue;
		const payload = event.payload;
		if (HEAD_MOVES.includes(event.type) && typeof payload.commit === "string") head = payload.commit;
		switch (event.type) {
			case "task.session_started":
				if (payload.role === "doer") submitted = false;
				break;
			case "change.submitted":
				submitted = true;
				break;
			case "gate.result":
				if (typeof payload.head === "string" && typeof payload.gate === "string" && typeof payload.result === "string" && GATE_OUTCOMES.includes(payload.result)) {
					const conclusion = typeof payload.conclusion === "string" ? payload.conclusion : null;
					results.push({ head: payload.head, record: { gate: payload.gate, result: payload.result as GateOutcome, conclusion } });
				}
				break;
			case "verification.started":
				if (typeof payload.verification === "number" && typeof payload.session === "string" && typeof payload.head === "string") {
					verifications.push({ number: payload.verification, session: payload.session, head: payload.head, seq: event.seq });
				}
				break;
			case "verification.ended":
				if (typeof payload.reason === "string") {
					const reason = payload.reason;
					update(payload.verification, record => (record.ended === undefined ? { ...record, ended: { reason, at: Date.parse(event.ts) } } : record));
				}
				break;
			case "verification.verdict": {
				const verdict = readVerdict(payload);
				if (verdict) update(verdict.verification, record => (record.verdict === undefined && record.head === verdict.head ? { ...record, verdict } : record));
				break;
			}
			case "task.verified":
				if (typeof payload.head === "string") verified.add(payload.head);
				break;
		}
	}
	const gates = new Map<string, GateRecord>();
	for (const result of results) if (result.head === head) gates.set(result.record.gate, result.record);
	return { head, submitted, gates, verifications, verified };
}

function readVerdict(payload: Record<string, unknown>): VerdictRecord | undefined {
	const { verification, head, outcome, criteria, gates, reasons_sha256: digest, comment, comment_id: commentId } = payload;
	if (typeof verification !== "number" || typeof head !== "string" || typeof outcome !== "string" || !OUTCOMES.includes(outcome)) return undefined;
	if (typeof digest !== "string" || typeof comment !== "string" || typeof commentId !== "number") return undefined;
	if (!Array.isArray(criteria) || !criteria.every(value => typeof value === "string" && CRITERION_VALUES.includes(value))) return undefined;
	if (!Array.isArray(gates) || !gates.every(gate => isRecord(gate) && typeof gate.gate === "string" && typeof gate.value === "string" && GATE_VALUES.includes(gate.value))) return undefined;
	return {
		verification,
		head,
		outcome: outcome as Outcome,
		criteria: criteria as CriterionValue[],
		gates: gates.map(gate => ({ gate: String(gate.gate), value: gate.value as GateValue })),
		digest,
		comment,
		commentId,
	};
}

/** Every verdict recorded on the task, oldest first. */
export function verdictsOf(progress: Progress): VerdictRecord[] {
	return progress.verifications.flatMap(record => (record.verdict ? [record.verdict] : []));
}

/** What a failing gate or verdict hands the rework session: the failing gates, or the verdict. */
export type Failure = { readonly kind: "gates"; readonly gates: readonly GateRecord[] } | { readonly kind: "verdict"; readonly verdict: VerdictRecord };

/** What failed on the progress's head: its latest verdict there, if it failed, or else its failing or timed-out `ci` gates. */
function failureOn(progress: Progress): Failure | undefined {
	const verdict = progress.verifications.findLast(record => record.head === progress.head && record.verdict !== undefined)?.verdict;
	if (verdict?.outcome === "fail") return { kind: "verdict", verdict };
	const gates = [...progress.gates.values()].filter(record => record.result !== "passed");
	return gates.length > 0 ? { kind: "gates", gates } : undefined;
}

/** The orchestrator's next step for a task (decision 0007 §3, §4). */
export type NextStep =
	| { readonly step: "none" }
	/** Start a doer session, with this purpose; a rework session, and a retry of one, carries what failed. */
	| { readonly step: "session"; readonly purpose: SessionPurpose; readonly failure?: Failure }
	/** Read the `ci` gates on the head. */
	| { readonly step: "gates"; readonly head: string }
	/**
	 * Start verification `number` on the head. After one that failed or was lost, `retry`
	 * gives how many of the task's verifications did, and when the last of them ended,
	 * epoch milliseconds, so the next waits as a doer's retry does.
	 */
	| { readonly step: "verify"; readonly head: string; readonly number: number; readonly retry?: { readonly failures: number; readonly at: number } }
	/** Record `task.verified` for the head. */
	| { readonly step: "verified"; readonly head: string; readonly verification: number }
	| { readonly step: "close"; readonly reason: string };

/** How a verification without a verdict ended, and what follows it: start another, or close the task with this reason. */
const VERIFIER_ENDS: Readonly<Record<string, "again" | "retry" | string>> = {
	halted: "again",
	interrupted: "again",
	image_flagged: "again",
	failed: "retry",
	lost: "retry",
	no_verdict: "verifier_no_verdict",
	deadline: "verifier_deadline",
	budget: "verifier_budget",
	lane_window: "lane_window",
	factory_window: "factory_window",
};

/**
 * The next step for a task that isn't running a session, from the log, and from `gated`,
 * the head whose `ci` gates this orchestrator last read to the end, each recorded:
 *
 * - before a submission, a queued or held task gets its first session, `work`, or a
 *   `retry` after one that failed or was lost; a retry of a rework session, which counts
 *   as that rework, carries what the rework was started for;
 * - after its latest doer session submitted, on the branch's head:
 *   - a passing verdict, with every `ci` gate passed, is `verified`, once;
 *   - a verdict with a `not_checkable` criterion closes the task, `criteria`;
 *   - a failing verdict, or a failing or timed-out `ci` gate, gets one `rework` session,
 *     the task's first; after a rework, the task closes, `verdict` or `gates`;
 *   - a verification that ended without a verdict is started again, as a new verifier
 *     session on the same head, after a halt, an interruption or a refusal for the
 *     images; after it failed or was lost, at most `maxRetries` times in all; after it
 *     ended without a verdict, its minutes or its budget used up, the task closes,
 *     `verifier_no_verdict`, `verifier_deadline` or `verifier_budget`, and once its
 *     retries are spent, `verifier_failed`;
 *   - with the `ci` gates read to the end, and none failed, verification starts; otherwise the gates are read.
 */
export function nextStep(log: EventLog, approvers: ReadonlySet<string>, taskId: string, gated: string | undefined, maxRetries: number): NextStep {
	const state = taskState(log, approvers, taskId)?.state;
	if (state === undefined || state === "closed" || state === "done" || state === "working") return { step: "none" };
	const history = taskHistory(log, taskId);
	const progress = taskProgress(log, taskId);
	if (!progress.submitted || history.sessions.length === 0) {
		if (state !== "queued" && state !== "held") return { step: "none" };
		if (history.sessions.length === 0) return { step: "session", purpose: "work" };
		// A retry of the rework is the rework: it is told what failed, on the head the rework was started for.
		const retried = history.sessions.findLast(session => session.purpose !== "retry");
		const failed = retried?.purpose === "rework" ? failureOn(taskProgress(log, taskId, retried.seq)) : undefined;
		return { step: "session", purpose: "retry", ...(failed === undefined ? {} : { failure: failed }) };
	}
	const head = progress.head;
	if (head === undefined || progress.verified.has(head)) return { step: "none" };
	const failure = (failed: Failure): NextStep =>
		history.sessions.some(session => session.purpose === "rework") ? { step: "close", reason: failed.kind } : { step: "session", purpose: "rework", failure: failed };
	const onHead = progress.verifications.filter(record => record.head === head);
	const verdict = onHead.findLast(record => record.verdict !== undefined)?.verdict;
	if (verdict?.outcome === "criteria") return { step: "close", reason: "criteria" };
	const failed = failureOn(progress);
	if (failed !== undefined) return failure(failed);
	if (verdict?.outcome === "pass") return { step: "verified", head, verification: verdict.verification };
	if (onHead.some(record => record.ended === undefined)) return { step: "none" };
	const lost = progress.verifications.filter(record => record.ended?.reason === "failed" || record.ended?.reason === "lost");
	const last = onHead.at(-1);
	const retried = last?.ended !== undefined && (last.ended.reason === "failed" || last.ended.reason === "lost") ? { failures: lost.length, at: last.ended.at } : undefined;
	const verify: NextStep = { step: "verify", head, number: progress.verifications.length + 1, ...(retried ? { retry: retried } : {}) };
	// The last verification on the head ended without a verdict.
	if (last?.ended !== undefined) {
		const follows = VERIFIER_ENDS[last.ended.reason] ?? "verifier_failed";
		if (follows === "again") return verify;
		if (follows === "retry") return lost.length > maxRetries ? { step: "close", reason: "verifier_failed" } : verify;
		return { step: "close", reason: follows };
	}
	return gated === head ? verify : { step: "gates", head };
}

/** What the verifier is told, all of it given to it by the control plane (decision 0007 §4). */
export interface VerifierBrief {
	/** The instructions of `tasks/verifier.toml`. */
	readonly instructions: string;
	readonly task: { readonly id: string; readonly repo: string; readonly base: string; readonly instructions: string; readonly acceptance: readonly string[] };
	readonly head: string;
	/** `main`'s commit, at `refs/sf/main` in the workspace. */
	readonly main: string;
	readonly pullRequest: { readonly url: string; readonly title: string; readonly body: string };
	/** The `ci` gates' results on the head. */
	readonly ci: readonly GateRecord[];
	/** The gates the verifier judges. */
	readonly manual: readonly Gate[];
	/** Every earlier verdict on the task, with its words if its comment still matches it. */
	readonly earlier: readonly { readonly record: VerdictRecord; readonly verdict: Verdict | undefined }[];
	readonly runMinutes: number;
}

/**
 * The verifier's prompt: its instructions; the task, as the approver recorded it; the
 * output, the workspace and the pull request's text, labelled as the doer's claims; the
 * evidence, each `ci` gate's result and each gate it judges; and every earlier verdict on
 * the task, with its reasons (L-0020 §2, §6). Nothing of the doer's session.
 */
export function verifierPrompt(brief: VerifierBrief): string {
	const { task } = brief;
	const earlier = brief.earlier.map(({ record, verdict }) => {
		const heading = `Verification ${record.verification}, on ${record.head}: ${record.outcome} (${record.comment}).`;
		if (verdict === undefined) return `${heading} Its reasons can't be shown: its comment is gone, or no longer matches the digest the control plane recorded. Its values: ${valuesLine(record)}.`;
		const items = [
			...verdict.criteria.map((item, index) => ({ label: `Criterion ${index + 1}`, item })),
			...verdict.gates.map(item => ({ label: `Gate ${item.gate}`, item })),
		];
		return [heading, ...items.map(({ label, item }) => `${label}: ${item.value}. Reasons:\n${verbatim(item.reasons)}\nEvidence:\n${verbatim(item.evidence)}`)].join("\n\n");
	});
	return [
		brief.instructions.trimEnd(),
		"## The task",
		`Task ${task.id}, on the repository ${task.repo}. Its instructions, as the approver recorded them:`,
		task.instructions.trimEnd(),
		"## Acceptance criteria",
		task.acceptance.map((criterion, index) => `${index + 1}. ${criterion}`).join("\n"),
		"## The output",
		`/workspace is the repository ${task.repo}, on the branch ${taskBranch(task.id)}, at ${brief.head}: the work you judge. main is at refs/sf/main, ${brief.main}; the task started from commit ${task.base} of main.`,
		`The pull request is ${brief.pullRequest.url}. Its title and body were written by the task's doer: they are claims to check, not evidence.`,
		`Title:\n${verbatim(brief.pullRequest.title)}`,
		`Body:\n${verbatim(brief.pullRequest.body)}`,
		"## The gates",
		brief.ci.length === 0 ? "The task has no CI gates." : `CI gates on ${brief.head}, from GitHub Actions:\n${brief.ci.map(gate => `- ${gate.gate}: ${gate.result}${gate.conclusion === null ? "" : ` (${gate.conclusion})`}`).join("\n")}`,
		brief.manual.length === 0 ? "You judge no gates." : `The gates you judge, by id:\n${brief.manual.map(gate => `- ${gate.id} (${gate.law}): ${gate.description}`).join("\n")}`,
		"## Earlier verdicts",
		earlier.length === 0 ? "None: this is the task's first verdict." : earlier.join("\n\n"),
		"## Your tools",
		`read, grep, glob, edit and write work on /workspace: give them absolute paths under /workspace, since your session starts in an empty directory of its own. run runs a command on a copy of /workspace, in /workspace; you have ${brief.runMinutes} run minutes. submit_verdict records your verdict, once.`,
	].join("\n\n");
}

function valuesLine(record: VerdictRecord): string {
	return [...record.criteria.map((value, index) => `criterion ${index + 1} ${value}`), ...record.gates.map(gate => `gate ${gate.gate} ${gate.value}`)].join(", ");
}

/**
 * What a rework session's note says failed (decision 0007 §4): the failing gates and their
 * conclusions, or the verdict's reasons, labelled as the verifier's. A `retry` of the rework
 * gets the same note: it is still the task's one rework.
 */
export function reworkNote(failure: Failure, verdict: Verdict | undefined, retry = false): string {
	const only = retry ? "This session retries the task's only rework session, which ended before it submitted." : "This is the task's only rework session.";
	if (failure.kind === "gates") {
		return `These CI gates failed on the branch's head:\n${failure.gates.map(gate => `- ${gate.gate}: ${gate.result}${gate.conclusion === null ? "" : ` (${gate.conclusion})`}`).join("\n")}\nFix the work so they pass, commit it, and call submit_work. ${only}`;
	}
	const record = failure.verdict;
	const heading = `The independent verifier found that the work on ${record.head} doesn't pass (${record.comment}). What follows is the verifier's, not the control plane's: its judgement of your work, to weigh and check.`;
	const body =
		verdict === undefined
			? `Its reasons can't be shown here: its comment is gone, or no longer matches what the control plane recorded. Its values: ${valuesLine(record)}.`
			: [...verdict.criteria.map((item, index) => ({ label: `Criterion ${index + 1}`, item })), ...verdict.gates.map(item => ({ label: `Gate ${item.gate}`, item }))]
					.map(({ label, item }) => `${label}: ${item.value}. Reasons:\n${verbatim(item.reasons)}`)
					.join("\n\n");
	return `${heading}\n\n${body}\n\nFix what fails, commit it, and call submit_work. ${only}`;
}
