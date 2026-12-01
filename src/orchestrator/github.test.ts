import { expect, test } from "bun:test";
import { GitHubError, latestActionsRuns, pullRequestNumber, pullRequestState } from "./github";

test("reads only GitHub Actions' check runs, the newest of each name", () => {
	const run = (id: number, name: string, conclusion: string | null, app = "github-actions") => ({ id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, app: { slug: app } });
	const listing = {
		total_count: 5,
		check_runs: [
			run(1, "checks", "failure"),
			run(3, "checks", "success"),
			run(2, "secret-scan", null),
			// Another App's check run of the same name counts for nothing.
			run(9, "secret-scan", "success", "someone-elses-app"),
			{ id: 4, name: "no-app", status: "completed", conclusion: "success" },
		],
	};
	expect(latestActionsRuns(listing)).toEqual([
		{ id: 3, name: "checks", status: "completed", conclusion: "success" },
		{ id: 2, name: "secret-scan", status: "in_progress", conclusion: null },
	]);
	expect(() => latestActionsRuns({ message: "Not Found" })).toThrow(GitHubError);
});

test("takes a pull request's number only from a link to the repository's own pull request", () => {
	expect(pullRequestNumber("tsontario/straight-facts", "https://github.com/tsontario/straight-facts/pull/54")).toBe(54);
	expect(pullRequestNumber("tsontario/straight-facts", "https://github.com/TSontario/Straight-Facts/pull/7")).toBe(7);
	for (const url of ["https://github.com/other/repo/pull/54", "https://github.com/tsontario/straight-facts/issues/54", "https://github.com/tsontario/straight-facts/pull/54/files", "https://example.invalid/pull/1"]) {
		expect(() => pullRequestNumber("tsontario/straight-facts", url)).toThrow(GitHubError);
	}
});

test("reads a pull request as merged once GitHub says so, else as open or closed", () => {
	const sha = "f".repeat(40);
	expect(pullRequestState({ state: "open", merged: false, merge_commit_sha: sha })).toEqual({ state: "open" });
	expect(pullRequestState({ state: "closed", merged: true, merge_commit_sha: sha })).toEqual({ state: "merged", mergeCommit: sha });
	expect(pullRequestState({ state: "closed", merged: true })).toEqual({ state: "merged", mergeCommit: null });
	// A test merge commit of a closed, unmerged pull request isn't a merge.
	expect(pullRequestState({ state: "closed", merged: false, merge_commit_sha: sha })).toEqual({ state: "closed" });
	for (const found of [{ message: "Not Found" }, { state: "draft", merged: false }, null]) expect(() => pullRequestState(found)).toThrow(GitHubError);
});
