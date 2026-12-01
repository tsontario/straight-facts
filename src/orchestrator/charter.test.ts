import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { charterCriteria, loadCriterionNumbers } from "./charter";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sf-charter-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A charter as lanes/ writes them: numbered, bold-titled criteria with sub-bullets and Built by sentences. */
const CHARTER = [
	"---",
	"id: lane-0009",
	"title: Charters",
	"status: open",
	"---",
	"",
	"## Goal",
	"",
	"1. Not a criterion: the goal's own list.",
	"",
	"## Success criteria",
	"",
	"1. **An orchestrator runs tasks.** It takes a task recorded with its lane, and records each step as an event. Built by [decision 0007](../docs/decisions/0007-orchestrator.md) steps 1 and 2.",
	"   - It refuses a task that has no acceptance criteria.",
	"   - A required CI test runs a task end to end.",
	"2. **A task is done only when it is verified.**",
	"   - The task counts as done only when the verifier confirms every criterion.",
	"   1. An indented number is a sub-item, not a criterion.",
	"   Built by [decision 0007](../docs/decisions/0007-orchestrator.md) step 3.",
	"4. **Pull requests stay mergeable.** [Decision 0003](../docs/decisions/0003-branch-sync.md) is built. Built by [decision 0003](../docs/decisions/0003-branch-sync.md) steps 1–4.",
	"",
	"## Scope",
	"",
	"1. Not a criterion either.",
	"",
].join("\n");

test("reads each lane's numbered criteria, by its charter's id, as the charter numbers them", async () => {
	writeFileSync(join(dir, "0009-charters.md"), CHARTER);
	writeFileSync(join(dir, "0010-none.md"), "---\nid: lane-0010\ntitle: None\n---\n\n## Goal\n\nNo criteria yet.\n");
	// No id, the README, and anything but Markdown name no lane.
	writeFileSync(join(dir, "0011-no-id.md"), CHARTER.replace("id: lane-0009\n", ""));
	writeFileSync(join(dir, "README.md"), CHARTER.replace("lane-0009", "lane-readme"));
	writeFileSync(join(dir, "carried.toml"), "");
	expect(await loadCriterionNumbers(dir)).toEqual(
		new Map([
			["lane-0009", [1, 2, 4]],
			["lane-0010", []],
		]),
	);
	expect(charterCriteria(CHARTER).map(criterion => [criterion.number, criterion.title])).toEqual([
		[1, "An orchestrator runs tasks."],
		[2, "A task is done only when it is verified."],
		[4, "Pull requests stay mergeable."],
	]);
});

test("reads the repository's own charters: every lane has criteria numbered from 1", async () => {
	const numbers = await loadCriterionNumbers();
	expect([...numbers.keys()]).toEqual(expect.arrayContaining(["lane-0001", "lane-0002", "lane-0003"]));
	for (const list of numbers.values()) {
		expect(list.length).toBeGreaterThan(0);
		expect(list).toEqual(list.map((_, index) => index + 1));
	}
});
