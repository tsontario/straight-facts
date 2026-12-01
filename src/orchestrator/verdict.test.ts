import { describe, expect, test } from "bun:test";
import { verbatim } from "../approvals/channel";
import { EventLog } from "../event-log/event-log";
import type { Gate } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import { submitVerdict, submitVerdictTool, verbatimBlocks, verdictComment, verdictDigest, verdictFromComment, verdictOutcome, type Verdict, type VerdictContext } from "./verdict";

const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);
const REPO = "tsontario/straight-facts";
const HEAD = "a".repeat(40);
const GATES: readonly Gate[] = [
	{ id: "independent-verifier", law: "L-0020", enforced: "manual", description: "A separate agent confirms every criterion." },
	{ id: "evidence-review", law: "L-0003", enforced: "manual", description: "Every claim cites evidence." },
];

/** A verdict's arguments as the verifier gives them: two criteria and both gates, all good, with `change` applied to the first criterion. */
function args(change: Record<string, unknown> = {}): { criteria: Record<string, unknown>[]; gates: Record<string, unknown>[] } {
	return {
		criteria: [
			{ criterion: 1, value: "met", reasons: "The file exists.", evidence: "Read docs/x.md.", ...change },
			{ criterion: 2, value: "met", reasons: "The test passes.", evidence: "Ran bun test." },
		],
		gates: GATES.map(gate => ({ gate: gate.id, value: "passed", reasons: "Checked.", evidence: "Ran it." })),
	};
}

function context(log: EventLog, posted: string[], scanner = async (text: string): Promise<boolean> => !text.includes("SECRET-MARKER")): VerdictContext {
	return {
		log,
		approvers: APPROVERS,
		scanner: { text: scanner },
		pullRequests: {
			comment: async (_, body) => {
				posted.push(body);
				return { id: posted.length, url: `https://example.invalid/comment/${posted.length}` };
			},
		},
		task: { id: "t-a", lane: "lane-0002", repo: REPO },
		verification: 2,
		session: "t-a--v2",
		head: HEAD,
		pullRequest: "https://example.invalid/pull/1",
		criteria: 2,
		gates: GATES,
		earlier: [{ verification: 1, outcome: "fail", head: "b".repeat(40), comment: "https://example.invalid/comment/0" }],
	};
}

const refusals = (log: EventLog): unknown[] => [...log.read()].filter(event => event.type === "verification.verdict_refused").map(event => event.payload);

describe("submit_verdict", () => {
	test.each([
		["leaves out a criterion", { criteria: args().criteria.slice(1), gates: args().gates }, "missing", "criterion 1"],
		["leaves out a gate", { criteria: args().criteria, gates: args().gates.slice(0, 1) }, "missing", "gate evidence-review"],
		["names a gate it wasn't given", { criteria: args().criteria, gates: [...args().gates, { gate: "checks", value: "passed", reasons: "x", evidence: "y" }] }, "invalid", "one of: independent-verifier, evidence-review"],
		["gives a criterion twice", { criteria: [...args().criteria, ...args().criteria.slice(0, 1)], gates: args().gates }, "invalid", "criterion 1 is given twice"],
		["gives a value that isn't one", args({ value: "mostly" }), "invalid", "met, not_met, not_checkable"],
		["mentions a person", args({ reasons: "As @someone said, it works." }), "references", "@someone"],
		["references another repository's issue", args({ evidence: "See other/repo#12." }), "references", "other/repo#12"],
		["links another repository's pull request", args({ evidence: "See https://github.com/other/repo/pull/3." }), "references", "github.com/other/repo/pull/3"],
		["shows a Markdown image", args({ reasons: "![proof](https://example.com/x.png)" }), "media", "!["],
		["shows an HTML image", args({ evidence: '<img src="https://example.com/x.png">' }), "media", "<img"],
		["holds what the scanner flags", args({ evidence: "SECRET-MARKER" }), "secret", "scanner"],
		["holds a carriage return, which GitHub would change", args({ reasons: "one\r\ntwo" }), "invalid", "control characters"],
	])("refuses a verdict that %s, recording only its code, and posts nothing", async (_, given, code, detail) => {
		const log = EventLog.open(":memory:");
		const posted: string[] = [];
		const result = await submitVerdict(context(log, posted), given);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe(code as typeof result.code);
			expect(result.detail).toContain(detail);
		}
		expect(refusals(log)).toEqual([{ verification: 2, code }]);
		expect(posted).toEqual([]);
		expect([...log.read()].some(event => event.type === "verification.verdict")).toBe(false);
	});

	test("refuses a verdict while a halt covers the task", async () => {
		const log = EventLog.open(":memory:");
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0002", reason: "test" } });
		const posted: string[] = [];
		const result = await submitVerdict(context(log, posted), args());
		expect(result).toEqual({ ok: false, code: "halted", detail: "a halt covers this task" });
		expect(posted).toEqual([]);
	});

	test("records an accepted verdict once: its values, outcome, comment, earlier verdicts and digest, and none of its words", async () => {
		const log = EventLog.open(":memory:");
		const posted: string[] = [];
		const tool = submitVerdictTool(context(log, posted));
		const given = args({ value: "not_met", reasons: "The file says the `opposite`." });
		expect(await tool.run(given, new AbortController().signal)).toBe("Recorded: the outcome is fail. Your verdict is on the pull request, at https://example.invalid/comment/1. The verification ends here.");
		const recorded = [...log.read()].filter(event => event.type === "verification.verdict");
		expect(recorded).toHaveLength(1);
		const payload = recorded[0]?.payload;
		expect(isRecord(payload) && payload.reasons_sha256).toMatch(/^[0-9a-f]{64}$/);
		const shown: unknown = isRecord(payload) ? { ...payload, reasons_sha256: "digest" } : payload;
		expect(shown).toEqual({
			verification: 2,
			session: "t-a--v2",
			head: HEAD,
			criteria: ["not_met", "met"],
			gates: [
				{ gate: "independent-verifier", value: "passed" },
				{ gate: "evidence-review", value: "passed" },
			],
			outcome: "fail",
			reasons_sha256: "digest",
			comment: "https://example.invalid/comment/1",
			comment_id: 1,
			earlier: [{ verification: 1, outcome: "fail", head: "b".repeat(40), comment: "https://example.invalid/comment/0" }],
		});
		expect(JSON.stringify(payload)).not.toContain("opposite");
		// A second verdict for the same verification is refused.
		const again = await tool.run(args(), new AbortController().signal).catch((error: unknown) => error);
		expect(again).toBeInstanceOf(Error);
		expect(again instanceof Error ? again.message : "").toStartWith("Not recorded (already)");
		expect(posted).toHaveLength(1);
	});
});

describe("the verdict's comment", () => {
	const verdict: Verdict = {
		criteria: [
			{ value: "met", reasons: "Fine. ```\n@someone\n![x](y)\n```", evidence: "Ran ````bun test````." },
			{ value: "not_met", reasons: "Line one\n\nLine three\n", evidence: "" },
		],
		gates: [{ gate: "independent-verifier", value: "failed", reasons: "See above.", evidence: "All of it." }],
	};
	const facts = { task: "t-a", verification: 3, head: HEAD, outcome: "fail" as const, digest: verdictDigest(verdict), earlier: [{ verification: 1, outcome: "fail" as const, head: "b".repeat(40), comment: "https://example.invalid/c/1" }, { verification: 2, outcome: "criteria" as const, head: "c".repeat(40), comment: "https://example.invalid/c/2" }] };

	test("shows each reason and piece of evidence only inside a verbatim block, and lists every earlier verdict", () => {
		const body = verdictComment(facts, verdict);
		expect(verbatimBlocks(body)).toEqual(["Fine. ```\n@someone\n![x](y)\n```", "Ran ````bun test````.", "Line one\n\nLine three\n", "", "See above.", "All of it."]);
		for (const text of ["Fine.", "Ran ````bun test````.", "Line one", "@someone", "![x](y)"]) expect(body.split(verbatim(text)).length).toBeLessThanOrEqual(2);
		let outside = body;
		for (const block of verbatimBlocks(body)) outside = outside.replace(block, "");
		expect(outside).not.toMatch(/@someone|!\[|Line one|See above/);
		expect(body).toContain("- Verification 1, on `" + "b".repeat(40) + "`: fail, https://example.invalid/c/1\n- Verification 2, on `" + "c".repeat(40) + "`: criteria, https://example.invalid/c/2");
		expect(body).toStartWith("### Verification 3 of task `t-a`: fail");
		expect(body).toContain(facts.digest);
	});

	test("reads a verdict's words back from its comment only while they match the recorded digest", () => {
		const body = verdictComment(facts, verdict);
		const values = { criteria: verdict.criteria.map(item => item.value), gates: verdict.gates.map(item => ({ gate: item.gate, value: item.value })) };
		expect(verdictFromComment(body, values, facts.digest)).toEqual(verdict);
		expect(verdictFromComment(body.replace("See above.", "See below."), values, facts.digest)).toBeUndefined();
		expect(verdictFromComment(body, { ...values, criteria: ["met", "met"] }, facts.digest)).toBeUndefined();
		expect(verdictFromComment("no blocks", values, facts.digest)).toBeUndefined();
	});

	test("the outcome: pass only when every criterion is met and every gate passed; criteria for any not_checkable", () => {
		expect(verdictOutcome(["met", "met"], ["passed"])).toBe("pass");
		expect(verdictOutcome(["met"], [])).toBe("pass");
		expect(verdictOutcome(["met", "not_met"], ["passed"])).toBe("fail");
		expect(verdictOutcome(["met"], ["failed"])).toBe("fail");
		expect(verdictOutcome(["not_met", "not_checkable"], ["failed"])).toBe("criteria");
	});
});
