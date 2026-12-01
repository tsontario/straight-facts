import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FACTORY_BOT } from "../control-plane/identity";
import { EventLog } from "../event-log/event-log";
import { kindOf, parseTaxonomy, type TaskKind } from "../tasks/taxonomy";
import { catchUp, type CatchUpContext } from "./catch-up";
import { ControlClone } from "./clone";
import type { Publisher } from "./publish";
import type { Scanner } from "./scan";
import { submitWork, type ExportResult, type HandBackResult } from "./submit";
import { taskQueue } from "./tool";

const KINDS = parseTaxonomy(`
required_for_all = []
[gates.checks]
law = "L-0014"
enforced = "ci"
description = "checks"
[network.none]
hosts = []
methods = []
read_only = []
[network.npm]
hosts = []
methods = []
read_only = ["registry.npmjs.org"]
[[path_gates]]
paths = ["@protected-core"]
gates = ["checks"]
[kinds.feature]
produces = "code-change"
gates = []
network = "none"
writes = ["**"]
verifier_network = "npm"
[kinds.docs]
produces = "document"
gates = []
network = "none"
writes = ["**/*.md"]
verifier_network = "npm"
`);
const BOT = { GIT_AUTHOR_NAME: FACTORY_BOT.name, GIT_AUTHOR_EMAIL: FACTORY_BOT.email, GIT_COMMITTER_NAME: FACTORY_BOT.name, GIT_COMMITTER_EMAIL: FACTORY_BOT.email };
const PERSON = { GIT_AUTHOR_NAME: "A Person", GIT_AUTHOR_EMAIL: "person@example.com", GIT_COMMITTER_NAME: "A Person", GIT_COMMITTER_EMAIL: "person@example.com" };
/** A file long enough that git still sees it as renamed once a line of it changes. */
const GUIDE = Array.from({ length: 12 }, (_, line) => `Step ${line + 1} of the guide.\n`).join("");

/** Plain git, for building the test's own repositories; the code under test uses its own runner. */
function sh(dir: string, args: string[], env: Record<string, string> = {}): string {
	const result = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...env } });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

const succeeds = (dir: string, args: string[]): boolean => Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).exitCode === 0;

let root: string;
let log: EventLog;
let remote: string;
/** The work repository, which plays the sandbox's workspace. */
let work: string;
let base: string;
let pushed: string[];
let handedBack: number;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-catch-up-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
	const seed = join(root, "seed");
	sh(root, ["init", "--quiet", "-b", "main", seed]);
	writeFileSync(join(seed, "README.md"), "# project\n\nThe first line.\n");
	mkdirSync(join(seed, "docs"));
	writeFileSync(join(seed, "docs/guide.md"), GUIDE);
	sh(seed, ["add", "."]);
	sh(seed, ["commit", "--quiet", "-m", "base"], PERSON);
	remote = join(root, "remote.git");
	sh(root, ["clone", "--quiet", "--bare", seed, remote]);
	work = join(root, "work");
	sh(root, ["clone", "--quiet", remote, work]);
	base = sh(work, ["rev-parse", "HEAD"]);
	sh(work, ["checkout", "--quiet", "-b", "task"]);
	pushed = [];
	handedBack = 0;
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

/** Commits files in the work repository as the factory bot. */
function commit(files: Record<string, string>): string {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), content);
	}
	sh(work, ["add", "--all"]);
	sh(work, ["commit", "--quiet", "-m", "work"], BOT);
	return sh(work, ["rev-parse", "HEAD"]);
}

/** Puts the work repository's HEAD on the task's branch on the remote, as an accepted submission does. */
function publish(): string {
	sh(work, ["push", "--quiet", "origin", "HEAD:refs/heads/sf/t-1"]);
	return sh(work, ["rev-parse", "HEAD"]);
}

/** Changes the remote's main as a person, as another task's merged pull request would: `change` runs in a clone of it. */
function moveMain(change: (dir: string) => void): string {
	const other = mkdtempSync(join(root, "main-"));
	sh(root, ["clone", "--quiet", remote, other]);
	change(other);
	sh(other, ["add", "--all"]);
	sh(other, ["commit", "--quiet", "-m", "another task"], PERSON);
	sh(other, ["push", "--quiet", "origin", "HEAD:main"]);
	return sh(other, ["rev-parse", "HEAD"]);
}

const remoteBranch = (): string | undefined => (succeeds(remote, ["rev-parse", "--verify", "--quiet", "refs/heads/sf/t-1"]) ? sh(remote, ["rev-parse", "refs/heads/sf/t-1"]) : undefined);
const recorded = (type: string): unknown[] => [...log.read()].filter(event => event.type === type).map(event => event.payload);
const halt = (): void => {
	log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0001", reason: "test" } });
};

const publisher: Publisher = {
	async push(target, commit, branch) {
		await target.run(["push", "--quiet", target.remote, `${commit}:refs/heads/${branch}`]);
		pushed.push(commit);
	},
	async pullRequest() {
		return "https://example.invalid/pull/1";
	},
	endedPullRequest: async () => undefined,
};

/** What the sandbox, played by the work repository, does with a commit handed back: fast-forwards to it only if HEAD hasn't moved and the commit descends from it. */
const handBack = async (file: string, ref: string, head: string): Promise<HandBackResult> => {
	handedBack += 1;
	sh(work, ["fetch", "--quiet", "--no-tags", file, `+${ref}:refs/sf/published`]);
	if (sh(work, ["rev-parse", "HEAD"]) !== head) return "fetched";
	return succeeds(work, ["merge", "--ff-only", "--quiet", "refs/sf/published"]) ? "fast_forwarded" : "fetched";
};

interface Options {
	readonly kind?: TaskKind;
	/** Without a running session, nothing is handed back. */
	readonly session?: boolean;
	/** Runs as the control plane commits the merge. */
	readonly onCommit?: () => void;
	/** Runs just after the push. */
	readonly afterPush?: () => void;
	readonly clone?: ControlClone;
}

async function catchUpTask(options: Options = {}) {
	const clone = options.clone ?? (await ControlClone.open(join(root, "clone.git"), remote));
	const run = clone.run.bind(clone);
	clone.run = (args, runOptions) => {
		if (args[0] === "commit-tree") options.onCommit?.();
		return run(args, runOptions);
	};
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base, kind: options.kind ?? kindOf(KINDS, "feature") };
	const pushing: Publisher = {
		...publisher,
		async push(target, commit, branch) {
			await publisher.push(target, commit, branch);
			options.afterPush?.();
		},
	};
	const context: CatchUpContext = { log, approvers: new Set(["@approver"]), task, clone, publisher: pushing, ...(options.session === false ? {} : { handBack }) };
	return catchUp(context);
}

test("a clean catch-up is pushed as the factory bot's merge, recorded, and handed back to the sandbox", async () => {
	const head = commit({ "src/a.ts": "1\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	const outcome = await catchUpTask();
	if (outcome.result !== "synced") throw new Error(`not synced: ${outcome.result}`);
	expect(outcome).toEqual({ result: "synced", main: theirs, commit: outcome.commit, workspace: "fast_forwarded" });
	expect(pushed).toEqual([outcome.commit]);
	expect(remoteBranch()).toBe(outcome.commit);
	expect(sh(remote, ["rev-list", "--parents", "-n", "1", outcome.commit]).split(" ")).toEqual([outcome.commit, head, theirs]);
	expect(sh(remote, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s", outcome.commit])).toBe(`${FACTORY_BOT.name} <${FACTORY_BOT.email}>|${FACTORY_BOT.name} <${FACTORY_BOT.email}>|Merge main into sf/t-1`);
	expect(recorded("change.synced")).toEqual([{ branch: "sf/t-1", commit: outcome.commit, main: theirs, head }]);
	// The sandbox's HEAD was the old head: its branch now has the merge.
	expect(sh(work, ["rev-parse", "HEAD"])).toBe(outcome.commit);
});

test("a sandbox whose agent has moved on only fetches the merge", async () => {
	commit({ "src/a.ts": "1\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	const meanwhile = commit({ "src/b.ts": "1\n" });
	const outcome = await catchUpTask();
	expect(outcome).toMatchObject({ result: "synced", main: theirs, workspace: "fetched" });
	expect(sh(work, ["rev-parse", "HEAD"])).toBe(meanwhile);
	expect(sh(work, ["rev-parse", "refs/sf/published"])).toBe(remoteBranch() ?? "");
});

test("with no session running, the merge is pushed and nothing is handed back", async () => {
	commit({ "src/a.ts": "1\n" });
	publish();
	moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	expect(await catchUpTask({ session: false })).toMatchObject({ result: "synced", workspace: "no_session" });
	expect([pushed.length, handedBack]).toEqual([1, 0]);
});

test("a conflicted branch is recorded once per main commit and branch head, and left alone", async () => {
	const head = commit({ "README.md": "# project\n\nThe task's line.\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "README.md"), "# project\n\nmain's line.\n"));
	const conflicted = { result: "conflicted", main: theirs, branch: head, reason: "conflict" } as const;
	expect(await catchUpTask()).toEqual(conflicted);
	expect(await catchUpTask()).toEqual(conflicted);
	expect([pushed, remoteBranch(), handedBack]).toEqual([[], head, 0]);
	expect(recorded("change.conflicted")).toEqual([{ branch: "sf/t-1", head, main: theirs, reason: "conflict" }]);
	expect(recorded("change.synced")).toEqual([]);
	// main moves again: a new pair, recorded anew.
	const later = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	expect(await catchUpTask()).toEqual({ ...conflicted, main: later });
	expect(recorded("change.conflicted")).toHaveLength(2);
});

test("a clean merge whose net change leaves the kind's writes is treated as conflicted", async () => {
	// A docs task edits the guide; main moves it to a path a docs task may not write, and
	// the clean merge carries the task's edit there.
	const head = commit({ "docs/guide.md": GUIDE.replace("Step 3 of", "Step three of") });
	publish();
	const theirs = moveMain(dir => sh(dir, ["mv", "docs/guide.md", "guide.txt"]));
	expect(await catchUpTask({ kind: kindOf(KINDS, "docs") })).toEqual({ result: "conflicted", main: theirs, branch: head, reason: "writes" });
	expect([pushed, remoteBranch(), handedBack]).toEqual([[], head, 0]);
	expect(recorded("change.conflicted")).toEqual([{ branch: "sf/t-1", head, main: theirs, reason: "writes" }]);
	// The same merge is clean for a kind that may write there.
	expect(await catchUpTask()).toMatchObject({ result: "synced", main: theirs });
});

test("judges only what the merge adds to main, so main's own changes outside the kind's writes don't count", async () => {
	commit({ "docs/x.md": "doc\n" });
	publish();
	const theirs = moveMain(dir => {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/other.ts"), "1\n");
	});
	expect(await catchUpTask({ kind: kindOf(KINDS, "docs") })).toMatchObject({ result: "synced", main: theirs });
});

test("counts the path an approver's rename on the branch took away, as a submission would", async () => {
	// main gains a file a docs task may not write; an approver merges it into the branch and
	// renames it to one a docs task may. Measured with renames, only the new path would show.
	const notes = Array.from({ length: 12 }, (_, line) => `Note ${line + 1} of the project.\n`).join("");
	const first = moveMain(dir => writeFileSync(join(dir, "notes.txt"), notes));
	commit({ "docs/x.md": "doc\n" });
	sh(work, ["fetch", "--quiet", "origin"]);
	sh(work, ["merge", "--quiet", "--no-edit", first], PERSON);
	sh(work, ["mv", "notes.txt", "notes.md"]);
	sh(work, ["commit", "--quiet", "-m", "rename the notes"], PERSON);
	const head = publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	expect(await catchUpTask({ kind: kindOf(KINDS, "docs") })).toEqual({ result: "conflicted", main: theirs, branch: head, reason: "writes" });
});

test("under a halt, a catch-up fetches, pushes and records nothing", async () => {
	commit({ "src/a.ts": "1\n" });
	const head = publish();
	moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	halt();
	expect(await catchUpTask()).toEqual({ result: "halted" });
	expect(succeeds(join(root, "clone.git"), ["rev-parse", "--verify", "--quiet", "refs/sf/remote-main/t-1"])).toBe(false);
	expect([pushed, remoteBranch(), handedBack, recorded("change.synced"), recorded("change.conflicted")]).toEqual([[], head, 0, [], []]);
});

test("a halt raised between the merge and the push stops the catch-up", async () => {
	commit({ "src/a.ts": "1\n" });
	const head = publish();
	moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	expect(await catchUpTask({ onCommit: halt })).toEqual({ result: "halted" });
	expect([pushed, remoteBranch(), handedBack, recorded("change.synced"), recorded("change.conflicted")]).toEqual([[], head, 0, [], []]);
});

test("a halt raised after the push keeps the merge from being handed back", async () => {
	commit({ "src/a.ts": "1\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	expect(await catchUpTask({ afterPush: halt })).toMatchObject({ result: "synced", main: theirs, workspace: "halted" });
	expect(handedBack).toBe(0);
});

test("a clean merge that makes a Markdown file show an outside image main didn't is treated as conflicted", async () => {
	// The task's README defines a reference no image uses; main then uses it. Merged, the file
	// shows the outside image, as a submission of the same merge would be refused for.
	const head = commit({ "README.md": "# project\n\nThe first line.\n\n[badge]: https://h.example/a\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "README.md"), "# project\n\n![badge]\n\nThe first line.\n"));
	expect(await catchUpTask({ kind: kindOf(KINDS, "docs") })).toEqual({ result: "conflicted", main: theirs, branch: head, reason: "media" });
	expect([pushed, remoteBranch()]).toEqual([[], head]);
});

test("a catch-up waits for a submission in progress, then merges main into what it pushed", async () => {
	commit({ "src/a.ts": "1\n" });
	publish();
	const theirs = moveMain(dir => writeFileSync(join(dir, "other.md"), "1\n"));
	const second = commit({ "src/b.ts": "1\n" });
	// The clone has the base, as the launcher leaves it. The trace is what it fetches and
	// pushes, in order.
	const clone = await ControlClone.open(join(root, "clone.git"), remote);
	await clone.fetchBranch("main", "refs/sf/main");
	const trace: string[] = [];
	const fetchBranch = clone.fetchBranch.bind(clone);
	clone.fetchBranch = (branch, ref) => {
		trace.push(`fetch ${branch}`);
		return fetchBranch(branch, ref);
	};
	const run = clone.run.bind(clone);
	clone.run = (args, options) => {
		if (args[0] === "push") trace.push(`push ${args.at(-1)?.split(":")[0]}`);
		return run(args, options);
	};
	// The submission is held at its scan until released.
	const reachedScan = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const scanner: Scanner = {
		commits: async () => true,
		text: async () => {
			reachedScan.resolve();
			await released.promise;
			return true;
		},
	};
	const exportBundle = async (file: string): Promise<ExportResult> => (succeeds(work, ["bundle", "create", "--quiet", file, `${base}..HEAD`]) ? "ok" : "failed");
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base, kind: kindOf(KINDS, "feature"), serves: [] };
	const queue = taskQueue();
	const submission = queue(() => submitWork({ log, approvers: new Set(["@approver"]), task, clone, publisher, scanner, exportBundle, handBack }, { title: "Do the thing", body: "What and why." }));
	// A submission refused before its scan settles instead, and fails the test below.
	await Promise.race([reachedScan.promise, submission]);
	// Started while the submission is held: it fetches nothing until the submission ends.
	const catchingUp = queue(() => catchUpTask({ clone }));
	released.resolve();
	expect(await submission).toMatchObject({ ok: true, commit: second, behindMain: true });
	const outcome = await catchingUp;
	if (outcome.result !== "synced") throw new Error(`not synced: ${outcome.result}`);
	expect(trace).toEqual(["fetch main", "fetch sf/t-1", `push ${second}`, "fetch main", "fetch sf/t-1", `push ${outcome.commit}`]);
	expect(pushed).toEqual([second, outcome.commit]);
	expect(sh(remote, ["rev-list", "--parents", "-n", "1", outcome.commit]).split(" ")).toEqual([outcome.commit, second, theirs]);
	expect(outcome.workspace).toBe("fast_forwarded");
	expect(sh(work, ["rev-parse", "HEAD"])).toBe(outcome.commit);
});

test("a branch already containing main, or no branch yet, is left as it is", async () => {
	expect(await catchUpTask()).toEqual({ result: "no_branch", main: base });
	const head = commit({ "src/a.ts": "1\n" });
	publish();
	expect(await catchUpTask()).toEqual({ result: "up_to_date", main: base, branch: head });
	expect([pushed, handedBack, recorded("change.synced"), recorded("change.conflicted")]).toEqual([[], 0, [], []]);
});
