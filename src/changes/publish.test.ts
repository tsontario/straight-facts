import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClone } from "./clone";
import { FACTORY_REMOTE, PublishError, PullRequestEnded, factoryPublisher, type Publisher } from "./publish";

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

/** A publisher whose `gh` lists `listed` as the branch's pull requests, and which keeps every command it was asked to run. */
function publisherListing(listed: unknown[]): { readonly publisher: Publisher; readonly ran: string[][] } {
	const ran: string[][] = [];
	const publisher = factoryPublisher(async command => {
		ran.push([...command]);
		if (command.includes("list")) return JSON.stringify(listed);
		return command.includes("create") ? "https://github.com/o/r/pull/3\n" : "";
	});
	return { publisher, ran };
}

test("updates the branch's open pull request, opens one for a branch with none, and opens no second for a branch whose pull request was merged or closed", async () => {
	const verb = (ran: string[][]): string[] => ran.map(command => command.slice(0, 3).join(" "));
	const open = publisherListing([
		{ number: 2, url: "https://github.com/o/r/pull/2", state: "OPEN" },
		{ number: 1, url: "https://github.com/o/r/pull/1", state: "CLOSED" },
	]);
	expect(await open.publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/2");
	expect(verb(open.ran)).toEqual(["gh pr list", "gh api -X"]);
	expect(open.ran[0]).toContain("all");

	const none = publisherListing([]);
	expect(await none.publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/3");
	expect(verb(none.ran)).toEqual(["gh pr list", "gh pr create"]);

	for (const [state, ended] of [
		["MERGED", "merged"],
		["CLOSED", "closed"],
	] as const) {
		const gone = publisherListing([{ number: 1, url: "https://github.com/o/r/pull/1", state }]);
		const error = await gone.publisher.pullRequest("sf/t-1", "Title", "Body").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PullRequestEnded);
		expect([(error as PullRequestEnded).url, (error as PullRequestEnded).state]).toEqual(["https://github.com/o/r/pull/1", ended]);
		expect(verb(gone.ran)).toEqual(["gh pr list"]);
	}
});
