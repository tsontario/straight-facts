import { describe, expect, test } from "bun:test";
import { taskPrompt } from "./session";

const REPO = "tsontario/straight-facts";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const task = { id: "t-docs-0001", base: BASE, instructions: "Do it.\n", acceptance: ["first `thing`", "second"] };

describe("a task's prompt", () => {
	test("is, for its first session, the fixed preamble, the instructions, and the criteria numbered, verbatim", () => {
		const prompt = taskPrompt(task, REPO, { from: "base", head: BASE });
		expect(prompt).toStartWith(`You are working on one task in a sandbox. /workspace is the repository ${REPO}, on the branch sf/t-docs-0001, at commit ${BASE} of its main branch.`);
		expect(prompt).toContain("call submit_work with a title and a body");
		expect(prompt).toContain("request_approval is your only route to anything reserved");
		expect(prompt).not.toContain("## Why this session was started");
		expect(prompt).toEndWith("## Instructions\n\nDo it.\n\n## Acceptance criteria\n\n1. first `thing`\n2. second");
	});

	test("says, for a later session, what its workspace was filled from and why the session was started, before the same instructions and criteria", () => {
		const fromBranch = taskPrompt(task, REPO, { from: "branch", head: HEAD, main: "c".repeat(40) }, { number: 2, purpose: "retry" });
		expect(fromBranch).toStartWith(
			`You are working on one task in a sandbox. /workspace is the repository ${REPO}, on the branch sf/t-docs-0001, at ${HEAD}, as an earlier session of this task pushed it. The task started from commit ${BASE} of its main branch; main is now at refs/sf/main.`,
		);
		expect(fromBranch).toContain("## Why this session was started\n\nThis is session 2 of the task, a retry session. The previous session ended before it submitted");
		expect(fromBranch).toEndWith("## Instructions\n\nDo it.\n\n## Acceptance criteria\n\n1. first `thing`\n2. second");
		// A retry whose earlier session pushed nothing starts from the base, and says so.
		const fromBase = taskPrompt(task, REPO, { from: "base", head: BASE }, { number: 3, purpose: "retry" });
		expect(fromBase).toContain(`at commit ${BASE} of its main branch.`);
		expect(fromBase).toContain("This is session 3 of the task, a retry session.");
	});
});
