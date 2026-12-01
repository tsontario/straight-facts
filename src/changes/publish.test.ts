import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCE_REPO } from "../images/images";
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
	const ours = (number: number, state: string): Record<string, unknown> => ({ number, url: `https://github.com/o/r/pull/${number}`, state, isCrossRepository: false });
	const open = publisherListing([ours(2, "OPEN"), ours(1, "CLOSED")]);
	expect(await open.publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/2");
	expect(verb(open.ran)).toEqual(["gh pr list", "gh api -X"]);
	expect(open.ran[0]).toEqual(["gh", "pr", "list", "--repo", SOURCE_REPO, "--head", "sf/t-1", "--state", "all", "--json", "number,url,state,isCrossRepository"]);
	expect(open.ran[1]).toContain(`repos/${SOURCE_REPO}/pulls/2`);
	expect(await open.publisher.endedPullRequest("sf/t-1")).toBeUndefined();

	const none = publisherListing([]);
	expect(await none.publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/3");
	expect(verb(none.ran)).toEqual(["gh pr list", "gh pr create"]);
	expect(await none.publisher.endedPullRequest("sf/t-1")).toBeUndefined();

	for (const [state, ended] of [
		["MERGED", "merged"],
		["CLOSED", "closed"],
	] as const) {
		const gone = publisherListing([ours(1, state)]);
		const error = await gone.publisher.pullRequest("sf/t-1", "Title", "Body").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PullRequestEnded);
		expect([(error as PullRequestEnded).url, (error as PullRequestEnded).state]).toEqual(["https://github.com/o/r/pull/1", ended]);
		expect(verb(gone.ran)).toEqual(["gh pr list"]);
		expect(await gone.publisher.endedPullRequest("sf/t-1")).toEqual({ url: "https://github.com/o/r/pull/1", state: ended });
	}
});

test("leaves out pull requests from forks whose branch has the task branch's name, open or closed, which anyone can open", async () => {
	const fork = (number: number, state: string): Record<string, unknown> => ({ number, url: `https://github.com/o/r/pull/${number}`, state, isCrossRepository: true });
	// A stranger's closed fork pull request doesn't end the task's, and their open one isn't taken for it.
	for (const listed of [[fork(7, "CLOSED")], [fork(8, "OPEN")], [fork(8, "OPEN"), fork(7, "MERGED")], [{ number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN" }]]) {
		const { publisher, ran } = publisherListing(listed);
		expect(await publisher.endedPullRequest("sf/t-1")).toBeUndefined();
		expect(await publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/3");
		expect(ran.filter(command => command.includes("PATCH"))).toEqual([]);
	}
	// The task's own pull request is still found beside them.
	const { publisher } = publisherListing([fork(8, "OPEN"), { number: 2, url: "https://github.com/o/r/pull/2", state: "OPEN", isCrossRepository: false }]);
	expect(await publisher.pullRequest("sf/t-1", "Title", "Body")).toBe("https://github.com/o/r/pull/2");
});
