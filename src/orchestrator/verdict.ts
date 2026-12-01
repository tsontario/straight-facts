import { verbatim } from "../approvals/channel";
import { embeddedMedia, outsideReferences } from "../changes/checks";
import type { Scanner } from "../changes/scan";
import { canonicalJson, type JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { HaltState } from "../halt/halt";
import { HostToolError, type HostTool } from "../launcher/host-tool";
import type { Gate } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import type { PullRequests } from "./github";

/**
 * The verdict (decision 0007 §4, L-0019 §2, §5, L-0020 §5, §6): the verifier's
 * `submit_verdict` host tool, and how a verdict is recorded and shown.
 *
 * The verifier gives each criterion, by number, `met`, `not_met` or `not_checkable`, and
 * each manual gate it was given `passed` or `failed`, each with its reasons and the
 * evidence it checked. The tool refuses a verdict that leaves out a criterion or a gate,
 * or names one it wasn't given; whose text mentions people or references other
 * repositories (`outsideReferences`), or shows images or other media (`embeddedMedia`), as
 * `submit_work` refuses a pull request's text; that the pinned scanner flags (L-0038); or
 * that comes while a halt covers the task. A refused verdict is recorded as
 * `verification.verdict_refused` with a code, and isn't changed: the verifier corrects it
 * and submits again.
 *
 * An accepted verdict is posted by the factory's App as a comment on the task's pull
 * request, which shows every reason and piece of evidence only inside a `verbatim()` block,
 * so GitHub renders none of it, and lists every earlier verdict on the task by outcome,
 * head and link. Then `verification.verdict` records the head, each criterion's and gate's
 * value, the outcome, the comment's link, the earlier verdicts, and the SHA-256 of the
 * verdict's text (`verdictDigest`), so an edit to the comment no longer matches it. The
 * verdict's words stay out of the log (L-0025, L-0038).
 *
 * The outcome is `pass` when every criterion is met and every gate passed; `criteria` when
 * any criterion is `not_checkable`; otherwise `fail`. One verdict per verification.
 */

export type CriterionValue = "met" | "not_met" | "not_checkable";
export type GateValue = "passed" | "failed";
export type Outcome = "pass" | "fail" | "criteria";

/** One criterion's or gate's judgement, as the verifier gave it. */
export interface Judgement<V extends string> {
	readonly value: V;
	readonly reasons: string;
	readonly evidence: string;
}

export interface Verdict {
	/** Criterion 1 first. */
	readonly criteria: readonly Judgement<CriterionValue>[];
	/** In the order the gates were given. */
	readonly gates: readonly (Judgement<GateValue> & { readonly gate: string })[];
}

/** An earlier verdict on the task, as a later verdict lists it. */
export interface EarlierVerdict {
	readonly verification: number;
	readonly outcome: Outcome;
	readonly head: string;
	readonly comment: string;
}

const CRITERION_VALUES: readonly string[] = ["met", "not_met", "not_checkable"];
const GATE_VALUES: readonly string[] = ["passed", "failed"];
/** A reason or piece of evidence: GitHub holds a comment of at most 65,536 characters. */
const TEXT_LIMIT = 4_000;
const TOTAL_LIMIT = 50_000;
/** Text a reason may hold: no control characters but tabs and line breaks. GitHub would turn a carriage return into a line break, which no longer matches the digest. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;

export type VerdictRefusal = "invalid" | "missing" | "references" | "media" | "secret" | "halted" | "already";

/** The outcome of a verdict's values (decision 0007 §4). */
export function verdictOutcome(criteria: readonly CriterionValue[], gates: readonly GateValue[]): Outcome {
	if (criteria.includes("not_checkable")) return "criteria";
	return criteria.every(value => value === "met") && gates.every(value => value === "passed") ? "pass" : "fail";
}

/** The text the digest is taken of: every value, reason and piece of evidence, as canonical JSON. */
function verdictDocument(verdict: Verdict): string {
	return canonicalJson({
		criteria: verdict.criteria.map((judged, index) => ({ criterion: index + 1, value: judged.value, reasons: judged.reasons, evidence: judged.evidence })),
		gates: verdict.gates.map(judged => ({ gate: judged.gate, value: judged.value, reasons: judged.reasons, evidence: judged.evidence })),
	});
}

/** The SHA-256 of the verdict's text, hex, which `verification.verdict` records. */
export function verdictDigest(verdict: Verdict): string {
	return new Bun.CryptoHasher("sha256").update(verdictDocument(verdict)).digest("hex");
}

/**
 * Reads the verifier's arguments as a verdict on `criteria` criteria and the manual
 * `gates`; returns a refusal code and what is wrong otherwise.
 */
export function parseVerdict(args: unknown, criteria: number, gates: readonly string[]): Verdict | { readonly code: "invalid" | "missing"; readonly detail: string } {
	const invalid = (detail: string) => ({ code: "invalid" as const, detail });
	if (!isRecord(args) || !Array.isArray(args.criteria) || !Array.isArray(args.gates)) return invalid("submit_verdict takes `criteria` and `gates`, both lists");
	const judged = (item: unknown, values: readonly string[], where: string): Judgement<string> | string => {
		if (!isRecord(item) || typeof item.value !== "string" || typeof item.reasons !== "string" || typeof item.evidence !== "string") return `${where} needs a value, reasons and evidence, as strings`;
		if (!values.includes(item.value)) return `${where}'s value must be one of ${values.join(", ")}`;
		for (const [field, text] of [["reasons", item.reasons], ["evidence", item.evidence]] as const) {
			if (text.trim() === "") return `${where}'s ${field} must not be empty`;
			if (text.length > TEXT_LIMIT) return `${where}'s ${field} must be at most ${TEXT_LIMIT} characters`;
			if (CONTROL.test(text)) return `${where}'s ${field} may hold no control characters but tabs and line breaks`;
		}
		return { value: item.value, reasons: item.reasons, evidence: item.evidence };
	};
	const byCriterion = new Map<number, Judgement<CriterionValue>>();
	for (const item of args.criteria) {
		const number = isRecord(item) ? item.criterion : undefined;
		if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > criteria) return invalid(`each criterion is given by its number, from 1 to ${criteria}`);
		if (byCriterion.has(number)) return invalid(`criterion ${number} is given twice`);
		const result = judged(item, CRITERION_VALUES, `criterion ${number}`);
		if (typeof result === "string") return invalid(result);
		byCriterion.set(number, result as Judgement<CriterionValue>);
	}
	const byGate = new Map<string, Judgement<GateValue>>();
	for (const item of args.gates) {
		const gate = isRecord(item) ? item.gate : undefined;
		if (typeof gate !== "string" || !gates.includes(gate)) return invalid(`each gate is given by its id, one of: ${gates.join(", ") || "(none)"}`);
		if (byGate.has(gate)) return invalid(`gate ${gate} is given twice`);
		const result = judged(item, GATE_VALUES, `gate ${gate}`);
		if (typeof result === "string") return invalid(result);
		byGate.set(gate, result as Judgement<GateValue>);
	}
	const missing = [
		...Array.from({ length: criteria }, (_, index) => index + 1)
			.filter(number => !byCriterion.has(number))
			.map(number => `criterion ${number}`),
		...gates.filter(gate => !byGate.has(gate)).map(gate => `gate ${gate}`),
	];
	if (missing.length > 0) return { code: "missing", detail: `the verdict leaves out ${missing.join(", ")}: judge every criterion and every gate` };
	const verdict: Verdict = {
		criteria: Array.from({ length: criteria }, (_, index) => byCriterion.get(index + 1) as Judgement<CriterionValue>),
		gates: gates.map(gate => ({ gate, ...(byGate.get(gate) as Judgement<GateValue>) })),
	};
	const total = [...verdict.criteria, ...verdict.gates].reduce((sum, item) => sum + item.reasons.length + item.evidence.length, 0);
	if (total > TOTAL_LIMIT) return invalid(`a verdict's reasons and evidence must be at most ${TOTAL_LIMIT} characters in all`);
	return verdict;
}

/** What the comment says of the verdict, for the task `task`. */
export interface CommentFacts {
	readonly task: string;
	readonly verification: number;
	readonly head: string;
	readonly outcome: Outcome;
	readonly digest: string;
	readonly earlier: readonly EarlierVerdict[];
}

/**
 * The verdict's comment on the pull request: fixed text of the control plane's, and each
 * reason and piece of evidence only inside a `verbatim()` block, in the verdict's order,
 * then every earlier verdict on the task.
 */
export function verdictComment(facts: CommentFacts, verdict: Verdict): string {
	const block = (label: string, item: Judgement<string>): string[] => [`#### ${label}: ${item.value}`, "", "Reasons:", verbatim(item.reasons), "", "Evidence:", verbatim(item.evidence), ""];
	return [
		`### Verification ${facts.verification} of task \`${facts.task}\`: ${facts.outcome}`,
		"",
		`The independent verifier's verdict on \`${facts.head}\`. Its reasons and evidence are its own words, shown as written. The control plane recorded the verdict's SHA-256, \`${facts.digest}\`, in its event log; an edit to this comment no longer matches it.`,
		"",
		...verdict.criteria.flatMap((item, index) => block(`Criterion ${index + 1}`, item)),
		...verdict.gates.flatMap(item => block(`Gate \`${item.gate}\``, item)),
		"#### Earlier verdicts on this task",
		"",
		...(facts.earlier.length === 0 ? ["None."] : facts.earlier.map(earlier => `- Verification ${earlier.verification}, on \`${earlier.head}\`: ${earlier.outcome}, ${earlier.comment}`)),
	].join("\n");
}

/** The contents of each `verbatim()` block in `text`, in order. */
export function verbatimBlocks(text: string): string[] {
	const blocks: string[] = [];
	let fence: string | undefined;
	let lines: string[] = [];
	for (const line of text.split("\n")) {
		if (fence === undefined) {
			const open = /^(`{3,})text$/.exec(line);
			if (open) {
				fence = open[1];
				lines = [];
			}
		} else if (line === fence) {
			blocks.push(lines.join("\n"));
			fence = undefined;
		} else {
			lines.push(line);
		}
	}
	return blocks;
}

/**
 * A recorded verdict's reasons and evidence, read back from its comment: the verdict, if
 * the comment's blocks, with the recorded values, match the recorded digest; undefined if
 * the comment was changed, or isn't the verdict's.
 */
export function verdictFromComment(body: string, values: { readonly criteria: readonly CriterionValue[]; readonly gates: readonly { readonly gate: string; readonly value: GateValue }[] }, digest: string): Verdict | undefined {
	const blocks = verbatimBlocks(body);
	if (blocks.length !== 2 * (values.criteria.length + values.gates.length)) return undefined;
	const at = (index: number): { reasons: string; evidence: string } => ({ reasons: blocks[2 * index] ?? "", evidence: blocks[2 * index + 1] ?? "" });
	const verdict: Verdict = {
		criteria: values.criteria.map((value, index) => ({ value, ...at(index) })),
		gates: values.gates.map((gate, index) => ({ gate: gate.gate, value: gate.value, ...at(values.criteria.length + index) })),
	};
	return verdictDigest(verdict) === digest ? verdict : undefined;
}

export interface VerdictContext {
	readonly log: EventLog;
	readonly approvers: ReadonlySet<string>;
	readonly scanner: Pick<Scanner, "text">;
	readonly pullRequests: Pick<PullRequests, "comment">;
	readonly task: { readonly id: string; readonly lane: string; readonly repo: string };
	readonly verification: number;
	/** The verifier session's id, `<task>--v<n>`. */
	readonly session: string;
	readonly head: string;
	readonly pullRequest: string;
	/** How many criteria the task has. */
	readonly criteria: number;
	/** The manual gates the verifier judges. */
	readonly gates: readonly Gate[];
	/** Every earlier verdict on the task, oldest first. */
	readonly earlier: readonly EarlierVerdict[];
}

export type VerdictResult = { readonly ok: true; readonly outcome: Outcome; readonly comment: string } | { readonly ok: false; readonly code: VerdictRefusal; readonly detail: string };

/** Checks, posts and records a verdict; see the module's comment. */
export async function submitVerdict(context: VerdictContext, args: unknown): Promise<VerdictResult> {
	const { log, task } = context;
	const record = (type: string, payload: JsonValue): void => {
		log.append({ type, actor: "control-plane", task: task.id, lane: task.lane, payload });
	};
	const refuse = (code: VerdictRefusal, detail: string): VerdictResult => {
		record("verification.verdict_refused", { verification: context.verification, code });
		return { ok: false, code, detail };
	};
	if (verdictRecorded(log, task.id, context.verification)) return refuse("already", "this verification's verdict is already recorded");
	const parsed = parseVerdict(
		args,
		context.criteria,
		context.gates.map(gate => gate.id),
	);
	if ("code" in parsed) return refuse(parsed.code, parsed.detail);
	const all = [...parsed.criteria, ...parsed.gates].flatMap(item => [item.reasons, item.evidence]);
	const mentioned = all.flatMap(text => outsideReferences(text, task.repo));
	if (mentioned.length > 0) return refuse("references", `a verdict may not mention people or reference other repositories: ${mentioned.join(", ")}`);
	const media = all.flatMap(embeddedMedia);
	if (media.length > 0) return refuse("media", `a verdict may not show images or other media: ${media.join(", ")}`);
	if (!(await context.scanner.text(all.join("\n")))) return refuse("secret", "the scanner found a secret or personal data in the verdict");
	if (new HaltState(log, context.approvers).refresh().covers({ lane: task.lane, repo: task.repo })) return refuse("halted", "a halt covers this task");
	const outcome = verdictOutcome(
		parsed.criteria.map(item => item.value),
		parsed.gates.map(item => item.value),
	);
	const digest = verdictDigest(parsed);
	const comment = await context.pullRequests.comment(context.pullRequest, verdictComment({ task: task.id, verification: context.verification, head: context.head, outcome, digest, earlier: context.earlier }, parsed));
	// Another call may have recorded one while this one posted its comment.
	if (verdictRecorded(log, task.id, context.verification)) return refuse("already", "this verification's verdict is already recorded");
	record("verification.verdict", {
		verification: context.verification,
		session: context.session,
		head: context.head,
		criteria: parsed.criteria.map(item => item.value),
		gates: parsed.gates.map(item => ({ gate: item.gate, value: item.value })),
		outcome,
		reasons_sha256: digest,
		comment: comment.url,
		comment_id: comment.id,
		earlier: context.earlier.map(earlier => ({ verification: earlier.verification, outcome: earlier.outcome, head: earlier.head, comment: earlier.comment })),
	});
	return { ok: true, outcome, comment: comment.url };
}

/** Whether the control plane has recorded the verdict of the task's verification `verification`. */
export function verdictRecorded(log: EventLog, taskId: string, verification: number): boolean {
	for (const event of log.readTask(taskId)) {
		if (event.type === "verification.verdict" && event.actor === "control-plane" && isRecord(event.payload) && event.payload.verification === verification) return true;
	}
	return false;
}

const judgedItem = (value: readonly string[], key: Record<string, unknown>) => ({
	type: "object",
	properties: {
		...key,
		value: { type: "string", enum: value },
		reasons: { type: "string", description: "Why: what you found, in plain words." },
		evidence: { type: "string", description: "The evidence you checked: the files, the commands you ran and their results." },
	},
	required: [...Object.keys(key), "value", "reasons", "evidence"],
	additionalProperties: false,
});

/** The `submit_verdict` host tool, for one verification. Calls run one at a time. */
export function submitVerdictTool(context: VerdictContext): HostTool {
	let previous: Promise<unknown> = Promise.resolve();
	return {
		name: "submit_verdict",
		label: "Submit verdict",
		description:
			"Record your verdict, once, when you have judged everything: each acceptance criterion by number, met, not_met or not_checkable, and each gate you were given, passed or failed, each with your reasons and the evidence you checked. A verdict that leaves anything out, mentions people, references other repositories, or shows images or other media is refused: correct it and submit again.",
		parameters: {
			type: "object",
			properties: {
				criteria: { type: "array", items: judgedItem(CRITERION_VALUES, { criterion: { type: "integer", minimum: 1, description: "The criterion's number." } }) },
				gates: { type: "array", items: judgedItem(GATE_VALUES, { gate: { type: "string", description: "The gate's id." } }) },
			},
			required: ["criteria", "gates"],
			additionalProperties: false,
		},
		async run(args) {
			const turn = previous.then(() => submitVerdict(context, args));
			previous = turn.catch(() => {});
			const result = await turn;
			if (!result.ok) throw new HostToolError(`Not recorded (${result.code}): ${result.detail}`);
			return `Recorded: the outcome is ${result.outcome}. Your verdict is on the pull request, at ${result.comment}. The verification ends here.`;
		},
	};
}
