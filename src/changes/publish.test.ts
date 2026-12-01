import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergedPullRequests } from "../read-model/history";
import { ControlClone } from "./clone";
import { FACTORY_REMOTE, PublishError, factoryPublisher, withServes } from "./publish";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-publish-test-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("publishes only to the factory's own repository, the one the submission was checked against", async () => {
	const other = await ControlClone.open(join(root, "other.git"), "https://github.com/someone/else.git");
	const error = await factoryPublisher()
		.push(other, "a".repeat(40), "sf/t-1")
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(PublishError);
	expect((error as Error).message).toBe(`the factory publishes only to ${FACTORY_REMOTE}, not https://github.com/someone/else.git`);
});

test("closes a code fence the agent's body leaves open, so the read model reads the Serves lines after it", () => {
	const served = (body: string) => mergedPullRequests([{ commit: "c", date: "2026-12-01T00:00:00.000Z", message: `Work (#80)\n\n${body}` }], undefined)[0]?.serves;
	const backticks = withServes("What and why.\n\n```", "lane-0003", [2, 4]);
	expect(backticks).toBe("What and why.\n\n```\n```\n\nServes: lane-0003 #2\nServes: lane-0003 #4\n");
	// A longer tilde fence isn't closed by a shorter one, nor by backticks.
	const tildes = withServes("Run it:\n\n~~~~ sh\nbun test\n~~~\n```\n", "lane-0003", [2]);
	expect(tildes).toBe("Run it:\n\n~~~~ sh\nbun test\n~~~\n```\n~~~~\n\nServes: lane-0003 #2\n");
	expect([served(backticks), served(tildes)]).toEqual([
		[
			{ lane: "lane-0003", criterion: 2 },
			{ lane: "lane-0003", criterion: 4 },
		],
		[{ lane: "lane-0003", criterion: 2 }],
	]);
	// A body whose fences close is left as it is; with nothing to serve, nothing is added.
	expect(withServes("Code:\n```\nx\n```", "lane-0003", [1])).toBe("Code:\n```\nx\n```\n\nServes: lane-0003 #1\n");
	// Indented four spaces, a line of backticks is no fence: there is nothing to close.
	expect(withServes("Indented code:\n    ```", "lane-0003", [1])).toBe("Indented code:\n    ```\n\nServes: lane-0003 #1\n");
	// A longer run of the other character doesn't close a fence either.
	expect(withServes("Code:\n```\n~~~~", "lane-0003", [1])).toBe("Code:\n```\n~~~~\n```\n\nServes: lane-0003 #1\n");
	expect(withServes("What and why.\n\n```", "lane-0003", [])).toBe("What and why.\n\n```");
});
