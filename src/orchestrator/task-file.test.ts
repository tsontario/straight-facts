import { beforeAll, describe, expect, test } from "bun:test";
import { loadPricePolicy } from "../model-proxy/policy";
import { TaskFileError, parseTaskFile, taskBudget } from "./task-file";
import { taskToml as taskFile } from "./test-support";

/** The first model in the real price policy, so no model id is written into source (L-0018). */
let model: string;

beforeAll(async () => {
	model = [...(await loadPricePolicy()).models.keys()][0] ?? "";
});

const taskToml = (fields: Readonly<Record<string, unknown>> = {}): string => taskFile(model, fields);

/** The problems a task file is refused for. */
function problems(text: string): readonly string[] {
	const error = (() => {
		try {
			parseTaskFile(text);
		} catch (caught) {
			return caught;
		}
	})();
	expect(error).toBeInstanceOf(TaskFileError);
	return (error as TaskFileError).problems;
}

describe("a task file", () => {
	test("is read into the task it states", () => {
		const task = parseTaskFile(taskToml({ acceptance: ["one", "two"], instructions: "Do it.\nCarefully.\n" }));
		expect({ ...task, source: "" }).toEqual({
			id: "t-docs-0001",
			lane: "lane-0002",
			kind: "docs",
			base: "main",
			model,
			deadlineMinutes: 10,
			budget: { moneyUsd: 2, tokens: 2_000_000 },
			acceptance: ["one", "two"],
			serves: [],
			instructions: "Do it.\nCarefully.\n",
			source: "",
		});
		// No criteria is the check's refusal to make (L-0019 §1), not a malformed file.
		expect(parseTaskFile(taskToml({ acceptance: undefined })).acceptance).toEqual([]);
		// The lane criteria it serves; whether its lane's charter numbers them is the check's to say.
		expect(parseTaskFile(taskToml({ serves: [4, 2] })).serves).toEqual([4, 2]);
	});

	test("is refused, with every problem at once, if it is malformed or has keys of its own", () => {
		expect(problems(taskToml({ priority: 1, id: "T 1", base: "HEAD~1", deadline_minutes: 0, acceptance: ["ok", " "] }))).toEqual([
			"unknown key: priority",
			'id must be lowercase letters, digits and hyphens, at most 50: "T 1"',
			'base must be "main" or a full commit id: "HEAD~1"',
			"deadline_minutes must be a whole number of minutes from 1 to 34560",
			"acceptance must be a list of non-empty strings",
		]);
		// Keys after [budget] belong to it, in TOML: said so, not taken as the task's.
		const late = `${taskToml({ instructions: undefined })}instructions = "Do it."\nretries = 2\n`;
		expect(problems(late)).toEqual(["instructions must be a non-empty string", "instructions is inside [budget]: put [budget] after every other key", "unknown key: budget.retries"]);
		expect(problems(taskToml().replace("money_usd = 2\n", "money_usd = -1\n"))).toEqual(["budget.money_usd must be a positive number of US dollars"]);
		expect(problems("id = ")[0]).toStartWith("TOML Parse error");
		for (const serves of [[0], [1.5], ["2"], [2, 2], 2]) {
			expect([serves, problems(taskToml({ serves }))]).toEqual([serves, ["serves must be a list of different whole numbers from 1: the lane's criteria the task serves"]]);
		}
	});

	test("takes a task id of 50 characters, and refuses one of 51, so a verifier's run sandbox's id still fits 63", () => {
		const fifty = `t-${"a".repeat(48)}`;
		expect(parseTaskFile(taskToml({ id: fifty })).id).toBe(fifty);
		// `<task>--v<n>--r<m>`, with one digit each, is the task's id plus 8.
		expect(`${fifty}--v1--r1`).toHaveLength(58);
		const fiftyOne = `${fifty}a`;
		expect(problems(taskToml({ id: fiftyOne }))).toEqual([`id must be lowercase letters, digits and hyphens, at most 50: "${fiftyOne}"`]);
	});

	test("refuses a task id with --, which only a verifier's session or run has", () => {
		for (const id of ["t-docs--v1", "t--x", "t-docs-0001--"]) {
			expect(problems(taskToml({ id }))).toEqual([`id must not contain "--", which only a verifier's session or run has: "${id}"`]);
		}
		// A single hyphen anywhere is still an id.
		expect(parseTaskFile(taskToml({ id: "t-docs-0001-" })).id).toBe("t-docs-0001-");
	});

	test("gives its budget in nano-dollars and tokens, as the model proxy counts them", () => {
		expect(taskBudget(parseTaskFile(taskFile(model, {}, { money_usd: 7.000000001, tokens: 700_001 })))).toEqual({ nanoUsd: 7_000_000_001, tokens: 700_001 });
		// $0.255000007 is 255,000,006.99999997 nano-dollars in floating point: rounded, not cut.
		expect(taskBudget(parseTaskFile(taskFile(model, {}, { money_usd: 0.255000007, tokens: 1 })))).toEqual({ nanoUsd: 255_000_007, tokens: 1 });
	});
});
