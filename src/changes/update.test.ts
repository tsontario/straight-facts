import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTORY_BOT } from "../control-plane/identity";
import { EventLog } from "../event-log/event-log";
import { ControlClone } from "./clone";
import { deliverScript } from "./tool";
import { updateFromMain, type DeliveryResult, type UpdateContext } from "./update";

const BOT = { GIT_AUTHOR_NAME: FACTORY_BOT.name, GIT_AUTHOR_EMAIL: FACTORY_BOT.email, GIT_COMMITTER_NAME: FACTORY_BOT.name, GIT_COMMITTER_EMAIL: FACTORY_BOT.email };
const PERSON = { GIT_AUTHOR_NAME: "A Person", GIT_AUTHOR_EMAIL: "person@example.com", GIT_COMMITTER_NAME: "A Person", GIT_COMMITTER_EMAIL: "person@example.com" };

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
/** What each delivery handed the sandbox: its bundle's prerequisites, or none without a bundle. */
let deliveries: (string[] | undefined)[];
let failSandbox: boolean;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-update-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
	const seed = join(root, "seed");
	sh(root, ["init", "--quiet", "-b", "main", seed]);
	writeFileSync(join(seed, "README.md"), "# project\n");
	sh(seed, ["add", "."]);
	sh(seed, ["commit", "--quiet", "-m", "base"], PERSON);
	remote = join(root, "remote.git");
	sh(root, ["clone", "--quiet", "--bare", seed, remote]);
	work = join(root, "work");
	sh(root, ["clone", "--quiet", remote, work]);
	base = sh(work, ["rev-parse", "HEAD"]);
	sh(work, ["checkout", "--quiet", "-b", "task"]);
	deliveries = [];
	failSandbox = false;
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

/** Commits a file in the work repository as the factory bot. */
function commit(path: string, content: string): string {
	writeFileSync(join(work, path), content);
	sh(work, ["add", "--all"]);
	sh(work, ["commit", "--quiet", "-m", "work"], BOT);
	return sh(work, ["rev-parse", "HEAD"]);
}

/** Puts the work repository's HEAD on the task's branch on the remote, as an accepted submission does. */
function publish(): string {
	sh(work, ["push", "--quiet", "origin", "HEAD:refs/heads/sf/t-1"]);
	return sh(work, ["rev-parse", "HEAD"]);
}

/** Commits a file to the remote's main as a person, as another task's merged pull request would. */
function moveMain(path: string, content: string): string {
	const other = mkdtempSync(join(root, "main-"));
	sh(root, ["clone", "--quiet", remote, other]);
	writeFileSync(join(other, path), content);
	sh(other, ["add", "--all"]);
	sh(other, ["commit", "--quiet", "-m", "another task"], PERSON);
	sh(other, ["push", "--quiet", "origin", "HEAD:main"]);
	return sh(other, ["rev-parse", "HEAD"]);
}

/** The commits the latest bundle was made to exclude: its prerequisites, of which git lists in it only those its commits' parents need. */
let excluded: string[] = [];

/**
 * The sandbox's side: the delivery script itself, run against the work repository, with
 * the workspace's hooks and fsmonitor off as in the sandbox.
 */
const deliver: UpdateContext["deliver"] = async (file, prefix, main, branch): Promise<DeliveryResult> => {
	deliveries.push(file === undefined ? undefined : excluded);
	if (failSandbox) return "failed";
	const script = deliverScript(["git", "-C", work, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
	const run = Bun.spawnSync(["sh", "-c", script, "sh", prefix, main, branch ?? ""], {
		stdin: file === undefined ? new Uint8Array() : readFileSync(file),
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
	});
	const result = run.stdout.toString().trim();
	return run.exitCode === 0 && (result === "delivered" || result === "branch_moved" || result === "lacking") ? result : "failed";
};

/** Delivers main to the work repository; `onBundle` runs as the control plane makes the bundle. */
async function update(options: { readonly onBundle?: () => void } = {}) {
	const clone = await ControlClone.open(join(root, "clone.git"), remote);
	const run = clone.run.bind(clone);
	clone.run = (args, runOptions) => {
		if (args[0] === "bundle") {
			excluded = args.filter(arg => arg.startsWith("^")).map(arg => arg.slice(1)).sort();
			options.onBundle?.();
		}
		return run(args, runOptions);
	};
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base };
	return updateFromMain({ log, approvers: new Set(["@approver"]), task, clone, deliver });
}

const delivered = (): unknown[] => [...log.read()].filter(event => event.type === "change.delivered").map(event => event.payload);
const ref = (name: string): string => sh(work, ["rev-parse", "--verify", "--quiet", name]);

test("a first delivery bundles main and the task's branch beyond the task's base, and records them", async () => {
	const theirs = moveMain("other.md", "1\n");
	const head = commit("a.ts", "1\n");
	publish();
	expect(await update()).toEqual({ ok: true, main: theirs, branch: head, branchMoved: false });
	expect(deliveries).toEqual([[base]]);
	expect([ref("refs/sf/main"), ref("refs/sf/published"), ref("HEAD")]).toEqual([theirs, head, head]);
	expect(delivered()).toEqual([{ main: theirs, branch: head }]);
	// The agent merges it; nothing was checked out until then.
	sh(work, ["merge", "--quiet", "--no-edit", "refs/sf/main"], BOT);
	sh(work, ["merge-base", "--is-ancestor", theirs, "HEAD"]);
});

test("a task with no branch yet gets main alone", async () => {
	const theirs = moveMain("other.md", "1\n");
	expect(await update()).toEqual({ ok: true, main: theirs, branch: undefined, branchMoved: false });
	expect(succeeds(work, ["rev-parse", "--verify", "--quiet", "refs/sf/published"])).toBe(false);
	expect(delivered()).toEqual([{ main: theirs, branch: null }]);
});

test("the next delivery's prerequisites come from the control plane's record, never from the sandbox, whose forged refs are overwritten", async () => {
	const first = moveMain("other.md", "1\n");
	const head = commit("a.ts", "1\n");
	publish();
	expect(await update()).toMatchObject({ ok: true });
	// The agent points refs/sf/main at a commit of its own, and deletes refs/sf/published.
	const forged = commit("b.ts", "1\n");
	sh(work, ["update-ref", "refs/sf/main", forged]);
	sh(work, ["update-ref", "-d", "refs/sf/published"]);
	const second = moveMain("other.md", "2\n");
	expect(await update()).toEqual({ ok: true, main: second, branch: head, branchMoved: false });
	expect(deliveries).toEqual([[base], [first, head].sort()]);
	// The branch hadn't moved, so the bundle left it out; the sandbox's ref is put back all the same.
	expect([ref("refs/sf/main"), ref("refs/sf/published")]).toEqual([second, head]);
	expect(delivered()).toEqual([
		{ main: first, branch: head },
		{ main: second, branch: head },
	]);

	// With nothing new, there is no bundle, and the sandbox's refs are only moved back.
	sh(work, ["update-ref", "refs/sf/main", forged]);
	expect(await update()).toEqual({ ok: true, main: second, branch: head, branchMoved: false });
	expect(deliveries.at(-1)).toBeUndefined();
	expect(ref("refs/sf/main")).toBe(second);
});

test("drops a recorded commit that is no longer on main or the task's branch", async () => {
	const head = commit("a.ts", "1\n");
	publish();
	// A commit the control plane's clone has, on neither main nor the branch.
	const side = mkdtempSync(join(root, "side-"));
	sh(root, ["clone", "--quiet", remote, side]);
	writeFileSync(join(side, "side.md"), "1\n");
	sh(side, ["add", "--all"]);
	sh(side, ["commit", "--quiet", "-m", "side"], PERSON);
	sh(side, ["push", "--quiet", "origin", "HEAD:refs/heads/side"]);
	const elsewhere = sh(side, ["rev-parse", "HEAD"]);
	const clone = await ControlClone.open(join(root, "clone.git"), remote);
	await clone.fetchBranch("side", "refs/sf/side");
	log.append({ type: "change.delivered", actor: "control-plane", task: "t-1", lane: "lane-0001", payload: { main: elsewhere, branch: head } });
	const theirs = moveMain("other.md", "1\n");
	expect(await update()).toMatchObject({ ok: true, main: theirs });
	expect(deliveries).toEqual([[head]]);

	// And with no recorded commit left, the base.
	log.append({ type: "change.delivered", actor: "control-plane", task: "t-1", lane: "lane-0001", payload: { main: elsewhere, branch: null } });
	moveMain("other.md", "2\n");
	expect(await update()).toMatchObject({ ok: true });
	expect(deliveries.at(-1)).toEqual([base]);
});

test("tries once more with only the base when the sandbox lacks a commit it was delivered", async () => {
	const first = moveMain("other.md", "1\n");
	const head = commit("a.ts", "1\n");
	publish();
	expect(await update()).toMatchObject({ ok: true });
	// The agent drops main and prunes what only main reached.
	sh(work, ["update-ref", "-d", "refs/sf/main"]);
	rmSync(join(work, ".git/FETCH_HEAD"), { force: true });
	sh(work, ["reflog", "expire", "--expire=now", "--all"]);
	sh(work, ["gc", "--quiet", "--prune=now"]);
	expect(succeeds(work, ["cat-file", "-e", first])).toBe(false);
	const second = moveMain("other.md", "2\n");
	expect(await update()).toEqual({ ok: true, main: second, branch: head, branchMoved: false });
	expect(deliveries).toEqual([[base], [first, head].sort(), [base]]);
	expect(ref("refs/sf/main")).toBe(second);
	expect(delivered()).toHaveLength(2);
});

test("tries once more with only the base when the sandbox lacks a commit the bundle leaves out", async () => {
	const theirs = moveMain("other.md", "1\n");
	commit("a.ts", "1\n");
	const head = publish();
	expect(await update()).toMatchObject({ ok: true, branch: head });
	// The agent leaves the branch's head behind and prunes it. Nothing has moved since, so
	// the next bundle would leave it out, and the sandbox couldn't point its ref at it.
	sh(work, ["reset", "--quiet", "--hard", base]);
	for (const name of sh(work, ["for-each-ref", "--format=%(refname)", "--contains", head]).split("\n").filter(Boolean)) sh(work, ["update-ref", "-d", name]);
	rmSync(join(work, ".git/FETCH_HEAD"), { force: true });
	sh(work, ["reflog", "expire", "--expire=now", "--all"]);
	sh(work, ["gc", "--quiet", "--prune=now"]);
	expect(succeeds(work, ["cat-file", "-e", head])).toBe(false);
	expect(await update()).toEqual({ ok: true, main: theirs, branch: head, branchMoved: true });
	expect(deliveries).toEqual([[base], undefined, [base]]);
	expect(ref("refs/sf/published")).toBe(head);
});

test("says when the task's branch has commits the sandbox's HEAD lacks", async () => {
	commit("a.ts", "1\n");
	const head = publish();
	sh(work, ["reset", "--quiet", "--hard", base]);
	expect(await update()).toEqual({ ok: true, main: base, branch: head, branchMoved: true });
});

test("under a halt, fetches, delivers and records nothing", async () => {
	moveMain("other.md", "1\n");
	log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0001", reason: "test" } });
	expect(await update()).toEqual({ ok: false, code: "halted", detail: "a halt covers this task" });
	expect([deliveries, delivered()]).toEqual([[], []]);
	expect(succeeds(join(root, "clone.git"), ["rev-parse", "--verify", "--quiet", "refs/sf/remote-main/t-1"])).toBe(false);
	expect(succeeds(work, ["rev-parse", "--verify", "--quiet", "refs/sf/main"])).toBe(false);
});

test("a halt raised while the bundle is made stops the delivery", async () => {
	moveMain("other.md", "1\n");
	const halt = (): void => {
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0001", reason: "test" } });
	};
	expect(await update({ onBundle: halt })).toEqual({ ok: false, code: "halted", detail: "a halt covers this task" });
	expect([deliveries, delivered()]).toEqual([[], []]);
});

test("counts only the control plane's own records of this task's deliveries", async () => {
	const theirs = moveMain("other.md", "1\n");
	// Records naming main's tip, by someone else and for another task: neither may spare the base.
	log.append({ type: "change.delivered", actor: "@someone", task: "t-1", lane: "lane-0001", payload: { main: theirs, branch: null } });
	log.append({ type: "change.delivered", actor: "control-plane", task: "t-2", lane: "lane-0001", payload: { main: theirs, branch: null } });
	expect(await update()).toMatchObject({ ok: true, main: theirs });
	expect(deliveries).toEqual([[base]]);
});

test("records nothing when the sandbox can't take the delivery", async () => {
	moveMain("other.md", "1\n");
	failSandbox = true;
	expect(await update()).toEqual({ ok: false, code: "failed", detail: "main couldn't be added to your workspace" });
	expect([deliveries, delivered()]).toEqual([[[base]], []]);
});
