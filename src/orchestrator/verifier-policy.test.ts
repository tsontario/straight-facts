import { describe, expect, test } from "bun:test";
import { loadPricePolicy } from "../model-proxy/policy";
import { VERIFIER_POLICY_PATH, VerifierPolicyError, loadVerifierPolicy, parseVerifierPolicy, verifierModel } from "./verifier-policy";

// Model ids come from the shipped files, not from this test.
const priceModels = new Set((await loadPricePolicy()).models.keys());
const shipped = await loadVerifierPolicy(priceModels);
const [first, second] = shipped.models;

/** A valid policy over the shipped file's models, with `extra` lines added at the top level and `replace` applied. */
function policyText(replace: Record<string, string> = {}, extra = ""): string {
	let text = `models = ${JSON.stringify(shipped.models)}
runtime = "omp"
auth = "api_key"
instructions = "Judge the output."
${extra}
[budget]
money_usd = 5
tokens = 4000000
session_minutes = 90
run_minutes = 60

[runs]
minutes = 15
output_bytes = 65536
at_once = 1
`;
	for (const [from, to] of Object.entries(replace)) {
		if (!text.includes(from)) throw new Error(`the policy text has no ${JSON.stringify(from)}`);
		text = text.replace(from, to);
	}
	return text;
}

function problemsOf(text: string, models: ReadonlySet<string> = priceModels): string {
	try {
		parseVerifierPolicy(text, models, "verifier.toml");
	} catch (error) {
		if (error instanceof VerifierPolicyError) return error.message;
		throw error;
	}
	throw new Error("expected the policy to be refused");
}

/** The listed problems of a refusal, in order. */
function listed(message: string): string[] {
	return message.split("\n- ").slice(1);
}

describe("the shipped tasks/verifier.toml", () => {
	test("loads against the price policy, with the decided limits", () => {
		expect(shipped.models).toHaveLength(2);
		expect(shipped.runtime).toBe("omp");
		expect(shipped.auth).toBe("api_key");
		expect(shipped.budget).toEqual({ nanoUsd: 5_000_000_000, tokens: 4_000_000 });
		expect(shipped.sessionMinutes).toBe(90);
		expect(shipped.runMinutes).toBe(60);
		expect(shipped.run).toEqual({ minutes: 15, outputBytes: 65536, atOnce: 1 });
		expect(shipped.instructions).toContain("submit_verdict");
	});

	test("is refused against a price policy without its models", async () => {
		const text = await Bun.file(VERIFIER_POLICY_PATH).text();
		expect(listed(problemsOf(text, new Set([first!])))).toEqual([`models: ${JSON.stringify(second)} is not in policy/models.toml`]);
	});
});

describe("parseVerifierPolicy", () => {
	test("reads a valid policy, counting money in nano-USD", () => {
		const policy = parseVerifierPolicy(policyText({ "money_usd = 5": "money_usd = 2.5" }), priceModels);
		expect(policy.budget).toEqual({ nanoUsd: 2_500_000_000, tokens: 4_000_000 });
		expect(policy.instructions).toBe("Judge the output.");
		expect(policy.models).toEqual(shipped.models);
	});

	test("refuses session minutes equal to or fewer than the run minutes", () => {
		const problem = "budget.session_minutes must be greater than budget.run_minutes: the session's minutes run while it waits on its runs";
		expect(listed(problemsOf(policyText({ "session_minutes = 90": "session_minutes = 60" })))).toEqual([problem]);
		expect(listed(problemsOf(policyText({ "session_minutes = 90": "session_minutes = 30" })))).toEqual([problem]);
	});

	test("refuses a run longer than the run minutes", () => {
		expect(listed(problemsOf(policyText({ "minutes = 15": "minutes = 61" })))).toEqual(["runs.minutes must be at most budget.run_minutes"]);
	});

	test("refuses a runtime or auth that isn't built, saying why", () => {
		expect(listed(problemsOf(policyText({ 'runtime = "omp"': 'runtime = "claude-code"', 'auth = "api_key"': 'auth = "plan"' })))).toEqual([
			`runtime must be "omp": a verifier on Claude Code isn't built until decision 0006 step 3`,
			`auth must be "api_key": plan auth isn't built until decision 0006 step 4`,
		]);
	});

	test("refuses bad models", () => {
		const models = `models = ${JSON.stringify(shipped.models)}`;
		for (const bad of ["models = []", "models = [1]", 'models = "x"']) {
			expect(listed(problemsOf(policyText({ [models]: bad })))).toEqual(["models must be a non-empty list of model ids"]);
		}
		expect(listed(problemsOf(policyText({ [models]: `models = ${JSON.stringify([first, first])}` })))).toEqual(["models must not list a model twice"]);
		expect(listed(problemsOf(policyText({ [models]: 'models = ["no-such-model"]' })))).toEqual(['models: "no-such-model" is not in policy/models.toml']);
	});

	test("refuses every bad value, all at once", () => {
		const problems = problemsOf(
			policyText({
				'instructions = "Judge the output."': 'instructions = "  "',
				"money_usd = 5": "money_usd = 0",
				"tokens = 4000000": "tokens = 1.5",
				"session_minutes = 90": "session_minutes = -1",
				"run_minutes = 60": 'run_minutes = "60"',
				"minutes = 15": "minutes = nan",
				"output_bytes = 65536": "output_bytes = 0",
				"at_once = 1": "at_once = 2",
			}),
		);
		expect(listed(problems)).toEqual([
			"instructions must be a non-empty string",
			"budget.money_usd must be a positive number",
			"budget.tokens must be a whole number from 1",
			"budget.session_minutes must be a positive number",
			"budget.run_minutes must be a positive number",
			"runs.minutes must be a positive number",
			"runs.output_bytes must be a whole number from 1",
			"runs.at_once must be 1: the control plane runs one run at a time per verification",
		]);
		expect(listed(problemsOf(policyText({ "money_usd = 5": "money_usd = inf" })))).toEqual(["budget.money_usd must be a positive number"]);
	});

	test("refuses unknown and missing keys at every level", () => {
		const problems = problemsOf(policyText({ "tokens = 4000000\n": "", "at_once = 1\n": "at_once = 1\nparallel = 2\n", 'auth = "api_key"\n': "" }, "extra = 1\n"));
		expect(listed(problems)).toEqual(["unknown key: extra", "missing key: auth", "missing key: budget.tokens", "unknown key: runs.parallel"]);
		expect(listed(problemsOf("budget = 1\nruns = []"))).toEqual([
			"missing key: models",
			"missing key: runtime",
			"missing key: auth",
			"missing key: instructions",
			"budget must be a table",
			"runs must be a table",
		]);
	});

	test("refuses text that isn't TOML", () => {
		expect(problemsOf("models = [unclosed")).toStartWith("verifier.toml: ");
	});
});

describe("verifierModel", () => {
	test("takes the first model that differs from the doer's", () => {
		expect(verifierModel(shipped, second!)).toBe(first);
		expect(verifierModel(shipped, first!)).toBe(second);
	});

	test("gives none when the policy has only the doer's model", () => {
		expect(verifierModel({ models: [first!] }, first!)).toBeUndefined();
	});
});
