import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FACTORY_BOT } from "../control-plane/identity";
import { EventLog } from "../event-log/event-log";
import { kindOf, parseTaxonomy, type TaskKind } from "../tasks/taxonomy";
import { ControlClone } from "./clone";
import { PullRequestEnded, type EndedPullRequest, type Publisher } from "./publish";
import { betterleaks, type Scanner } from "./scan";
import { submitWork, taskBranch, type ExportResult, type HandBackResult, type Submission, type SubmitContext } from "./submit";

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
[kinds.core]
produces = "code-change"
gates = []
network = "none"
writes = ["@protected-core"]
verifier_network = "npm"
`);
const BOT = { GIT_AUTHOR_NAME: FACTORY_BOT.name, GIT_AUTHOR_EMAIL: FACTORY_BOT.email, GIT_COMMITTER_NAME: FACTORY_BOT.name, GIT_COMMITTER_EMAIL: FACTORY_BOT.email };
const GATEWAY_LOCK = `{\n  "packages": {\n    "left-pad": ["left-pad@1.3.0", "http://gateway:4873/left-pad/-/left-pad-1.3.0.tgz", {}, "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQuN/Npr+rAjjc"]\n  }\n}\n`;

/** Plain git, for building the test's own repositories; the code under test uses its own runner. */
function sh(dir: string, args: string[], env: Record<string, string> = {}): string {
	const result = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...env } });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

let scanner: Scanner;
let root: string;
let log: EventLog;
let remote: string;
let work: string;
let base: string;
let pushed: string[];
/** The branches the publisher was asked about before a push. */
let asked: string[];
let pullRequests: { branch: string; title: string; body: string }[];

beforeAll(async () => {
	scanner = await betterleaks();
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-submit-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
	const seed = join(root, "seed");
	mkdirSync(join(seed, "protected"), { recursive: true });
	mkdirSync(join(seed, ".github"), { recursive: true });
	sh(root, ["init", "--quiet", "-b", "main", seed]);
	writeFileSync(join(seed, "README.md"), "# project\n\n![build](https://ci.example/badge.svg)\n");
	writeFileSync(join(seed, ".github/CODEOWNERS"), "/protected/ @approver\n/.github/ @approver\n");
	writeFileSync(join(seed, "protected/rules.md"), "rules\n");
	sh(seed, ["add", "."]);
	sh(seed, ["commit", "--quiet", "-m", "base"], { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com" });
	remote = join(root, "remote.git");
	sh(root, ["clone", "--quiet", "--bare", seed, remote]);
	work = join(root, "work");
	sh(root, ["clone", "--quiet", remote, work]);
	base = sh(work, ["rev-parse", "HEAD"]);
	sh(work, ["checkout", "--quiet", "-b", "task"]);
	pushed = [];
	asked = [];
	pullRequests = [];
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

/** Commits files in the work repository, as the factory bot unless `identity` says otherwise. */
function commit(files: Record<string, string>, message = "work", identity: Record<string, string> = BOT): string {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), content);
	}
	sh(work, ["add", "--all"]);
	sh(work, ["commit", "--quiet", "--allow-empty", "-m", message], identity);
	return sh(work, ["rev-parse", "HEAD"]);
}

interface Options {
	readonly submission?: Submission;
	/** Has the agent commit again while the submission runs, after its work is bundled. */
	readonly movesOn?: boolean;
	/** Runs each time the scanner is asked. */
	readonly duringScan?: () => void;
	/** Runs just after the push. */
	readonly afterPush?: () => void;
	/** Runs when the sandbox is asked for its work. */
	readonly onExport?: () => void;
	/** Runs when the control plane hands a commit back to the sandbox. */
	readonly onHandBack?: () => void;
	/** The lane criteria the task serves. */
	readonly serves?: readonly number[];
	/** The branch's pull request GitHub shows merged or closed when asked before the push. */
	readonly endedBefore?: EndedPullRequest;
	/** The branch's pull request GitHub shows merged or closed only after the push: the publisher opens no second. */
	readonly ended?: PullRequestEnded;
}

/** Submits the work repository's commits. */
async function submit(kind: TaskKind, options: Options = {}) {
	const clone = await ControlClone.open(join(root, "clone.git"), remote);
	await clone.fetchBranch("main", "refs/sf/main");
	const publisher: Publisher = {
		async push(target, commit, branch) {
			await target.run(["push", "--quiet", target.remote, `${commit}:refs/heads/${branch}`]);
			pushed.push(commit);
			options.afterPush?.();
		},
		async pullRequest(branch, title, body) {
			if (options.ended !== undefined) throw options.ended;
			pullRequests.push({ branch, title, body });
			return `https://example.invalid/pull/${pullRequests.length}`;
		},
		async endedPullRequest(branch) {
			asked.push(branch);
			return options.endedBefore;
		},
	};
	// The sandbox's side, played by the work repository: its commits since the base, as a bundle.
	const exportBundle = async (file: string): Promise<ExportResult> => {
		options.onExport?.();
		const result = Bun.spawnSync(["git", "-C", work, "bundle", "create", "--quiet", file, `${base}..HEAD`]);
		if (options.movesOn) commit({ "src/meanwhile.ts": "1\n" }, "meanwhile");
		if (result.exitCode === 0) return "ok";
		return /empty bundle/.test(result.stderr.toString()) ? "empty" : "failed";
	};
	// And what the sandbox does with a commit the control plane hands back: fast-forwards to
	// it only if HEAD hasn't moved and the commit descends from it.
	const handBack = async (file: string, ref: string, head: string): Promise<HandBackResult> => {
		options.onHandBack?.();
		sh(work, ["fetch", "--quiet", "--no-tags", file, `+${ref}:refs/sf/published`]);
		if (sh(work, ["rev-parse", "HEAD"]) !== head) return "fetched";
		const merged = Bun.spawnSync(["git", "-C", work, "merge", "--ff-only", "--quiet", "refs/sf/published"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
		return merged.exitCode === 0 ? "fast_forwarded" : "fetched";
	};
	const scanning: Scanner = {
		commits: (dir, range) => {
			options.duringScan?.();
			return scanner.commits(dir, range);
		},
		text: text => {
			options.duringScan?.();
			return scanner.text(text);
		},
	};
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base, kind, serves: options.serves ?? [] };
	const context: SubmitContext = { log, approvers: new Set(["@approver"]), task, clone, publisher, scanner: scanning, exportBundle, handBack };
	return submitWork(context, options.submission ?? { title: "Do the thing", body: "What and why." });
}

const refusals = (): unknown[] => [...log.read()].filter(event => event.type === "change.refused").map(event => event.payload);

test("pushes the factory bot's work to the task's branch and opens its pull request", async () => {
	const head = commit({ "src/feature.ts": "export const x = 1;\n" });
	const outcome = await submit(kindOf(KINDS, "feature"));
	expect(outcome).toEqual({ ok: true, pullRequest: "https://example.invalid/pull/1", commit: head, lockfileRewritten: false, workspace: "unchanged", behindMain: false });
	expect(sh(remote, ["rev-parse", `refs/heads/${taskBranch("t-1")}`])).toBe(head);
	expect(pullRequests).toEqual([{ branch: "sf/t-1", title: "Do the thing", body: "What and why." }]);
	const submitted = [...log.read()].filter(event => event.type === "change.submitted").map(event => event.payload);
	expect(submitted).toEqual([{ branch: "sf/t-1", commit: head, commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: "https://example.invalid/pull/1" }]);
});

test("ends the pull request's body with a Serves line for each criterion the task serves, and drops the agent's own", async () => {
	commit({ "src/feature.ts": "export const x = 1;\n" });
	// A lone carriage return ends a line, as GitHub may read it: the line after it is dropped too.
	const body = "What and why.\rServes: lane-0003 #4\n\nServes: lane-0001 #9\n  builds: decision 0007 step 4\nServesNothing: stays\n";
	const outcome = await submit(kindOf(KINDS, "feature"), { serves: [2, 4], submission: { title: "Do the thing", body } });
	expect(outcome).toMatchObject({ ok: true });
	expect(pullRequests.map(pr => pr.body)).toEqual(["What and why.\n\nServesNothing: stays\n\nServes: lane-0001 #2\nServes: lane-0001 #4\n"]);
});

test("refuses a title the read model would read as a link to a criterion or a step, telling the agent why", async () => {
	commit({ "src/feature.ts": "export const x = 1;\n" });
	const titles = ["Build it (decision 0005 step 4)", "Serve it (lane-0003, criterion 2)", "(lane-0003 criterion 2; decision 0005, step 4)", "Per Decision 0005, Step 6a"];
	for (const title of titles) {
		const outcome = await submit(kindOf(KINDS, "feature"), { serves: [2], submission: { title, body: "What and why." } });
		expect(outcome).toMatchObject({ ok: false, code: "invalid" });
		expect(outcome.ok ? "" : outcome.detail).toContain("the title may not name a lane criterion or a decision step");
	}
	expect([pullRequests, pushed, refusals()]).toEqual([[], [], titles.map(() => ({ code: "invalid" }))]);
	// Naming a decision, or a section of one, links nothing: accepted.
	expect(await submit(kindOf(KINDS, "feature"), { serves: [2], submission: { title: "Follow decision 0005 §6", body: "What and why." } })).toMatchObject({ ok: true });
});

test("refuses commits that anyone but the factory bot authored or committed", async () => {
	const other = { ...BOT, GIT_AUTHOR_NAME: "A Person", GIT_AUTHOR_EMAIL: "person@example.com" };
	commit({ "a.ts": "1\n" });
	const theirs = commit({ "b.ts": "2\n" }, "theirs", other);
	const outcome = await submit(kindOf(KINDS, "feature"));
	expect(outcome).toMatchObject({ ok: false, code: "author" });
	expect(outcome.ok ? "" : outcome.detail).toContain(theirs);
	const committed = { ...BOT, GIT_COMMITTER_EMAIL: "person@example.com" };
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "c.ts": "3\n" }, "committed by someone", committed);
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "author" });
	expect([pushed, refusals()]).toEqual([[], [{ code: "author" }, { code: "author" }]]);
});

test("refuses paths outside the kind's writes, judging the protected core by the base's CODEOWNERS", async () => {
	commit({ "docs/guide.md": "ok\n", "src/app.ts": "not ok\n" });
	const outcome = await submit(kindOf(KINDS, "docs"));
	expect(outcome).toMatchObject({ ok: false, code: "writes" });
	expect(outcome.ok ? "" : outcome.detail).toBe("a docs task may not change: src/app.ts");
	// A task that may write only the protected core can't widen it by editing CODEOWNERS.
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "protected/rules.md": "changed\n" });
	expect(await submit(kindOf(KINDS, "core"))).toMatchObject({ ok: true });
	commit({ ".github/CODEOWNERS": "/protected/ @approver\n/.github/ @approver\n/src/ @approver\n", "src/app.ts": "x\n" });
	expect(await submit(kindOf(KINDS, "core"))).toMatchObject({ ok: false, code: "writes", detail: "a core task may not change: src/app.ts" });
});

test("refuses any change to lanes/carried.toml, the approver's link record, even for a kind that may write it", async () => {
	commit({ "lanes/carried.toml": 'title_links_before = "0000000000000000000000000000000000000000"\n' });
	const outcome = await submit(kindOf(KINDS, "feature"));
	expect(outcome).toMatchObject({ ok: false, code: "writes" });
	expect(outcome.ok ? "" : outcome.detail).toStartWith("no task may change lanes/carried.toml: it is the approver's record");
	expect([pushed, pullRequests]).toEqual([[], []]);
	// Another file under lanes/ is the kind's to write.
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "lanes/notes.md": "x\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: true });
});

test("refuses work that doesn't build on the base, or doesn't fast-forward the task's branch", async () => {
	sh(work, ["checkout", "--quiet", "--orphan", "elsewhere"]);
	commit({ "x.ts": "x\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "not_on_base" });
	sh(work, ["checkout", "--quiet", "task"]);
	// A first submission is on the task's branch: later work must build on it.
	const first = commit({ "a.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: true, commit: first });
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "b.ts": "2\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "not_fast_forward" });
	expect(sh(remote, ["rev-parse", "refs/heads/sf/t-1"])).toBe(first);
});

test("drops a lockfile's gateway tarball URLs, as bun records a package from the default registry, in a commit of its own", async () => {
	const work1 = commit({ "bun.lock": GATEWAY_LOCK, "pkg/bun.lock": GATEWAY_LOCK.replace("left-pad", "left-pad") });
	const outcome = await submit(kindOf(KINDS, "feature"));
	expect(outcome).toMatchObject({ ok: true, lockfileRewritten: true, workspace: "fast_forwarded" });
	const head = outcome.ok ? outcome.commit : "";
	expect(head).not.toBe(work1);
	expect(sh(remote, ["rev-parse", `${head}^`])).toBe(work1);
	for (const path of ["bun.lock", "pkg/bun.lock"]) {
		expect(sh(remote, ["show", `${head}:${path}`])).toBe(GATEWAY_LOCK.replace('"http://gateway:4873/left-pad/-/left-pad-1.3.0.tgz"', '""').trimEnd());
	}
	expect(sh(remote, ["log", "-1", "--format=%s", head])).toBe("Drop the gateway's tarball URLs from the lockfile");
	expect(sh(remote, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", head])).toBe(`${FACTORY_BOT.name} <${FACTORY_BOT.email}>|${FACTORY_BOT.name} <${FACTORY_BOT.email}>`);
});

test("hands a lockfile rewrite back to the sandbox, so the agent's next submission still fast-forwards the branch", async () => {
	const feature = kindOf(KINDS, "feature");
	commit({ "bun.lock": GATEWAY_LOCK });
	const first = await submit(feature);
	const rewritten = first.ok ? first.commit : "";
	expect(first).toMatchObject({ ok: true, lockfileRewritten: true, workspace: "fast_forwarded" });
	expect(sh(work, ["rev-parse", "HEAD"])).toBe(rewritten);
	const next = commit({ "src/more.ts": "1\n" });
	expect(await submit(feature)).toMatchObject({ ok: true, commit: next, lockfileRewritten: false, workspace: "unchanged" });

	// The agent commits again while a rewrite is being submitted: the rewrite waits at
	// refs/sf/published, and the agent's next submission must merge it first.
	commit({ "pkg/bun.lock": GATEWAY_LOCK });
	const second = await submit(feature, { movesOn: true });
	expect(second).toMatchObject({ ok: true, lockfileRewritten: true, workspace: "fetched" });
	expect(sh(work, ["rev-parse", "refs/sf/published"])).toBe(second.ok ? second.commit : "");
	expect(await submit(feature)).toMatchObject({ ok: false, code: "not_fast_forward" });
	sh(work, ["merge", "--quiet", "--no-edit", "refs/sf/published"], BOT);
	expect(await submit(feature)).toMatchObject({ ok: true, workspace: "unchanged" });
});

test("refuses a secret or personal data in the commits, their messages, or the pull request", async () => {
	// Built at run time, so no address appears in this file for the repository's own scan.
	const address = ["someone", ".", Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 6) || "x", "@", "realmail", ".", "com"].join("");
	commit({ "notes.ts": `// owner: ${address}\n` });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "secret" });
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "ok.ts": "1\n" }, `ask ${address}`);
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "secret" });
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "ok.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"), { submission: { title: "A change", body: `Ping ${address}` } })).toMatchObject({ ok: false, code: "secret" });
	expect(pushed).toEqual([]);
	expect(JSON.stringify(refusals())).not.toContain(address);
});

test("refuses an empty submission and a malformed title or body, recording only a code", async () => {
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "empty" });
	commit({ "a.ts": "1\n" });
	const malformed = [
		{ title: "", body: "" },
		{ title: "two\nlines", body: "" },
		{ title: "a\u0000b", body: "" },
		{ title: "a\rb", body: "" },
		{ title: "x".repeat(201), body: "" },
		{ title: "ok", body: "x".repeat(20_001) },
		{ title: "ok", body: "a\u0000b" },
	];
	for (const submission of malformed) expect(await submit(kindOf(KINDS, "feature"), { submission })).toMatchObject({ ok: false, code: "invalid" });
	expect(refusals()).toEqual([{ code: "empty" }, ...malformed.map(() => ({ code: "invalid" }))]);
});

const someAddress = (): string => ["someone", ".", Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 6) || "x", "@", "realmail", ".", "com"].join("");

test("scans what a plain git log leaves out: binary files, merges' own changes, file names and commit headers", async () => {
	const feature = kindOf(KINDS, "feature");
	const address = someAddress();
	commit({ "blob.bin": `x\u0000y owner ${address}\n` });
	const inChanges = { ok: false, code: "secret", detail: "the scanner found a secret or personal data in the commits' changes or file names" };
	expect(await submit(feature)).toMatchObject(inChanges);

	// Content added only while resolving a merge.
	sh(work, ["reset", "--quiet", "--hard", base]);
	sh(work, ["checkout", "--quiet", "-b", "side"]);
	commit({ "side.ts": "1\n" });
	sh(work, ["checkout", "--quiet", "task"]);
	commit({ "main.ts": "1\n" });
	sh(work, ["merge", "--quiet", "--no-commit", "side"], BOT);
	writeFileSync(join(work, "merged.txt"), `owner ${address}\n`);
	sh(work, ["add", "merged.txt"]);
	sh(work, ["commit", "--quiet", "--no-edit"], BOT);
	expect(await submit(feature)).toMatchObject(inChanges);

	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ [`${address}.txt`]: "1\n" });
	expect(await submit(feature)).toMatchObject(inChanges);

	// A header git keeps but `git log` doesn't show.
	sh(work, ["reset", "--quiet", "--hard", base]);
	const tree = sh(work, ["rev-parse", `${commit({ "ok.ts": "1\n" })}^{tree}`]);
	const identity = `${FACTORY_BOT.name} <${FACTORY_BOT.email}> 1700000000 +0000`;
	const raw = `tree ${tree}\nparent ${base}\nauthor ${identity}\ncommitter ${identity}\nx-note hello\n\nwork\n`;
	const crafted = Bun.spawnSync(["git", "-C", work, "hash-object", "-t", "commit", "-w", "--stdin"], { stdin: new TextEncoder().encode(raw) }).stdout.toString().trim();
	sh(work, ["reset", "--quiet", "--hard", crafted]);
	expect(await submit(feature)).toMatchObject({ ok: false, code: "headers" });
	expect(pushed).toEqual([]);
});

test("refuses CI workflows and actions for every kind, and judges writes by every commit, not just the net change", async () => {
	commit({ ".github/workflows/x.yml": "on: pull_request\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "workflows", detail: "no task may change CI workflows or actions: .github/workflows/x.yml" });
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ ".github/actions/a/action.yml": "runs: {}\n" });
	expect(await submit(kindOf(KINDS, "core"))).toMatchObject({ ok: false, code: "workflows" });
	// A change outside the kind's writes, undone by a later commit, is still pushed with it.
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "src/app.ts": "x\n" });
	sh(work, ["rm", "--quiet", "src/app.ts"]);
	commit({ "docs/guide.md": "ok\n" });
	expect(await submit(kindOf(KINDS, "docs"))).toMatchObject({ ok: false, code: "writes", detail: "a docs task may not change: src/app.ts" });
});

test("judges writes by the net change too, which a merge onto an older main commit hides from every commit's own change", async () => {
	// main: an old commit with a vulnerable file, then the task's base, which fixes it.
	sh(work, ["checkout", "--quiet", "-b", "mainline", base]);
	const old = commit({ "src/a.ts": "vulnerable\n" }, "old");
	const fixed = commit({ "src/a.ts": "fixed\n" }, "fix");
	sh(work, ["push", "--quiet", "origin", "mainline:main"]);
	base = fixed;
	// A docs change on the base, the same change on the old commit, and a merge that keeps the old side.
	sh(work, ["checkout", "--quiet", "-b", "on-base", fixed]);
	const onBase = commit({ "docs/x.md": "doc\n" });
	sh(work, ["checkout", "--quiet", "-b", "hidden", old]);
	commit({ "docs/x.md": "doc\n" });
	sh(work, ["merge", "--quiet", "-s", "ours", "--no-edit", onBase], BOT);
	expect(sh(work, ["show", "HEAD:src/a.ts"])).toBe("vulnerable");
	expect(await submit(kindOf(KINDS, "docs"))).toMatchObject({ ok: false, code: "writes", detail: "a docs task may not change: src/a.ts" });
	expect(pushed).toEqual([]);
});

test("scans the net change too, so a merge can't bring back content no commit's own change shows", async () => {
	// main: an old commit with an address in it, then the task's base, which removes it.
	const address = someAddress();
	sh(work, ["checkout", "--quiet", "-b", "mainline", base]);
	const old = commit({ "notes.ts": `// owner: ${address}\n` }, "old");
	const removed = commit({ "notes.ts": "// owner: the team\n" }, "remove the address");
	sh(work, ["push", "--quiet", "origin", "mainline:main"]);
	base = removed;
	sh(work, ["checkout", "--quiet", "-b", "on-base", removed]);
	const onBase = commit({ "src/a.ts": "1\n" });
	sh(work, ["checkout", "--quiet", "-b", "hidden", old]);
	commit({ "src/a.ts": "1\n" });
	sh(work, ["merge", "--quiet", "-s", "ours", "--no-edit", onBase], BOT);
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "secret", detail: "the scanner found a secret or personal data in the commits' changes or file names" });
	expect(pushed).toEqual([]);
});

test("refuses a package file that still names the gateway, which the rewrite doesn't cover", async () => {
	// A dependency on a tarball URL is recorded in the lockfile as its own specifier, not as a registry package's tarball URL.
	const tarballLock = `{\n  "packages": {\n    "left-pad": ["left-pad@http://gateway:4873/left-pad/-/left-pad-1.3.0.tgz", {}, "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA=="],\n  }\n}\n`;
	commit({ "package.json": `{ "dependencies": { "left-pad": "http://gateway:4873/left-pad/-/left-pad-1.3.0.tgz" } }\n`, ".npmrc": "registry=http://gateway:4873/\n", "bun.lock": GATEWAY_LOCK, "pkg/bun.lock": tarballLock });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "lockfile", detail: "these files name the sandbox's gateway, which exists only in the sandbox: .npmrc, package.json, pkg/bun.lock" });
});

test("refuses mentions of people and references to other repositories in the pull request and the commit messages", async () => {
	const feature = kindOf(KINDS, "feature");
	commit({ "a.ts": "1\n" });
	// Markdown code is no exemption: whether GitHub reads text as code is hard to tell exactly.
	const loud = ["Thanks @someone", "Thanks.@someone", "@@someone", "Uses `@decorator`", "```\n@Component\n```", "Fixes other/repo#1", "See https://github.com/other/repo/issues/2"];
	for (const body of loud) expect(await submit(feature, { submission: { title: "A change", body } })).toMatchObject({ ok: false, code: "references" });
	// The title and body are read apart, so neither can hide the other's mention.
	expect(await submit(feature, { submission: { title: "```", body: "Thanks @someone\n```" } })).toMatchObject({ ok: false, code: "references" });
	// About this repository, or in an address, nothing reaches anyone.
	const quiet = "Fixes #3 and o/r#4, see https://github.com/o/r/pull/5, for ops@example.com.";
	expect(await submit(feature, { submission: { title: "A change", body: quiet } })).toMatchObject({ ok: true });
	commit({ "b.ts": "2\n" }, "Fixes other/repo#1");
	expect(await submit(feature)).toMatchObject({ ok: false, code: "references" });
});

test("refuses images and other media in the pull request, which GitHub would fetch when anyone looks", async () => {
	const feature = kindOf(KINDS, "feature");
	commit({ "a.ts": "1\n" });
	const shown = ["![x](https://h.example/a?d=1)", "![x][ref]\n\n[ref]: https://h.example/a", '<img src="https://h.example/a">', "< IMG src=x>", "<image src=x>", "<picture><source srcset=x>", "<video src=x>", "<audio src=x>"];
	for (const body of shown) expect(await submit(feature, { submission: { title: "A change", body } })).toMatchObject({ ok: false, code: "media" });
	expect(await submit(feature, { submission: { title: "![x](https://h.example/a)", body: "" } })).toMatchObject({ ok: false, code: "media" });
	// A link is followed only by someone who clicks it, and `!` or `<` alone is prose.
	const quiet = "See [the docs](https://h.example/a)! x < y, <imgs> and <sources> aside.";
	expect(await submit(feature, { submission: { title: "A change", body: quiet } })).toMatchObject({ ok: true });
});

// Nineteen submissions, each fetching main and the task's branch: longer than the default timeout.
test("refuses images from outside the repository that a Markdown file newly shows, at any commit", async () => {
	const docs = kindOf(KINDS, "docs");
	const shown = [
		"![x](https://h.example/a?d=1)",
		"![x][r]\n\n> [r]: //h.example/a",
		"![x]\n\n- - [x]: https://h.example/a",
		"![x]\n\n- > [x]: https://h.example/a",
		"![x]\n\n1. 2. [x]: https://h.example/a",
		"![x y]\n\n[x\ny]: https://h.example/a",
		"![x]\n\n[note\n\n[x]: https://h.example/a",
		"![a [b](c) d](https://h.example/a)",
		"![x][ẞ]\n\n[SS]: https://h.example/a",
		"![x][r]\n\n[r]: https://h.example/a\n[r]: docs/a.png",
		// Raw HTML outranks a code span, so this backtick opens none, and the image is real.
		"![a<span title='`'>](https://h.example/a) `",
		"![`a]`](https:h.example/a)",
		'<img alt="a>b" src="https://h.example/a">',
		'<img src="a.png"src="https://h.example/a">',
		'<picture><source srcset="a.png 1x, https://h.example/a 2x"></picture>',
		'<image src="https://h.example/a">',
	];
	for (const image of shown) {
		sh(work, ["reset", "--quiet", "--hard", base]);
		commit({ "docs/guide.md": `# guide\n\n${image}\n` });
		expect(await submit(docs)).toMatchObject({ ok: false, code: "media" });
	}
	// An image a later commit takes out was still shown at the commit that added it.
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "docs/guide.md": "![x](https://h.example/a)\n" });
	commit({ "docs/guide.md": "no image\n" });
	const outcome = await submit(docs);
	expect(outcome.ok ? "" : outcome.detail).toContain("docs/guide.md: https://h.example/a");
	// A root commit, from merging an unrelated history, shows every image it has anew.
	sh(work, ["reset", "--quiet", "--hard", base]);
	sh(work, ["checkout", "--quiet", "--orphan", "unrelated"]);
	sh(work, ["rm", "-r", "-f", "--quiet", "."]);
	const root = commit({ "docs/other.md": "![x](https://h.example/a)\n" });
	sh(work, ["checkout", "--quiet", "--detach", base]);
	sh(work, ["merge", "--quiet", "--allow-unrelated-histories", "--no-edit", root], BOT);
	expect(await submit(docs)).toMatchObject({ ok: false, code: "media" });
	// The base's badge may stay; images from the repository, and links, may be added.
	sh(work, ["reset", "--quiet", "--hard", base]);
	commit({ "README.md": "# project\n\n![build](https://ci.example/badge.svg)\n\n![flow](docs/flow.png) See [the docs](https://h.example/a).\n" });
	expect(await submit(docs)).toMatchObject({ ok: true });
}, 20_000);

test("refuses work too large to read once inflated, before reading it", async () => {
	commit({ "big.txt": "a".repeat(17 * 1024 * 1024) });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "too_large" });
});

test("refuses work whose patch outgrows what the control plane reads, though its objects are small", async () => {
	// One 4 MiB blob, added and removed again and again: each commit's patch repeats it.
	const blob = "b".repeat(4 * 1024 * 1024);
	for (let round = 0; round < 13; round += 1) {
		commit({ "big.txt": blob });
		sh(work, ["rm", "--quiet", "big.txt"]);
		commit({});
	}
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "too_large", detail: "the work is too large to check" });
});

test("judges a path by its exact name, a leading line break included", async () => {
	// Without its line break, this would be the protected core a core task may write.
	commit({ "\nprotected/x.ts": "x\n" });
	expect(await submit(kindOf(KINDS, "core"))).toMatchObject({ ok: false, code: "writes", detail: "a core task may not change: \nprotected/x.ts" });
});

test("refuses a file the scanner flags by its path alone, even one added only in a merge", async () => {
	commit({ "keys/store.pfx": "not really a keystore\n" });
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "secret" });
	sh(work, ["reset", "--quiet", "--hard", base]);
	sh(work, ["checkout", "--quiet", "-b", "side"]);
	commit({ "side.ts": "1\n" });
	sh(work, ["checkout", "--quiet", "task"]);
	commit({ "main.ts": "1\n" });
	sh(work, ["merge", "--quiet", "--no-commit", "side"], BOT);
	mkdirSync(join(work, "keys"), { recursive: true });
	writeFileSync(join(work, "keys/store.pfx"), "not really a keystore\n");
	sh(work, ["add", "keys/store.pfx"]);
	sh(work, ["commit", "--quiet", "--no-edit"], BOT);
	expect(await submit(kindOf(KINDS, "feature"))).toMatchObject({ ok: false, code: "secret" });
});

const halt = (): void => {
	log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0001", reason: "test" } });
};

test("a halt stops a submission before it asks the sandbox for anything", async () => {
	commit({ "a.ts": "1\n" });
	halt();
	let exported = false;
	expect(await submit(kindOf(KINDS, "feature"), { onExport: () => (exported = true) })).toMatchObject({ ok: false, code: "halted" });
	expect([exported, pushed]).toEqual([false, []]);
});

test("a halt raised while a submission is checked stops it before the push", async () => {
	commit({ "a.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"), { duringScan: halt })).toMatchObject({ ok: false, code: "halted" });
	expect(pushed).toEqual([]);
});

test("a halt raised just after the push stops the pull request, and the push is on record", async () => {
	const head = commit({ "a.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"), { afterPush: halt })).toMatchObject({ ok: false, code: "halted" });
	expect([pushed, pullRequests]).toEqual([[head], []]);
	const recorded = [...log.read()].filter(event => event.type.startsWith("change.")).map(event => [event.type, event.payload]);
	expect(recorded).toEqual([
		["change.pushed", { branch: "sf/t-1", commit: head }],
		["change.refused", { code: "halted" }],
	]);
});

test("a halt raised while a commit is handed back stops the pull request", async () => {
	commit({ "bun.lock": GATEWAY_LOCK });
	let handedBack = false;
	const outcome = await submit(kindOf(KINDS, "feature"), {
		onHandBack: () => {
			handedBack = true;
			halt();
		},
	});
	expect(outcome).toMatchObject({ ok: false, code: "halted" });
	expect([handedBack, pushed.length, pullRequests]).toEqual([true, 1, []]);
});

test("a halt raised just after the push stops the hand-back and the pull request", async () => {
	commit({ "bun.lock": GATEWAY_LOCK });
	let handedBack = false;
	expect(await submit(kindOf(KINDS, "feature"), { afterPush: halt, onHandBack: () => (handedBack = true) })).toMatchObject({ ok: false, code: "halted" });
	expect([handedBack, pushed.length, pullRequests]).toEqual([false, 1, []]);
});

test("refuses a submission to a task whose pull request the control plane recorded merged or closed, before it asks the sandbox for anything", async () => {
	commit({ "a.ts": "1\n" });
	// Anyone else's claim, and another task's pull request, count for nothing.
	log.append({ type: "change.closed", actor: "@someone", task: "t-1", lane: "lane-0001", payload: { pull_request: "https://example.invalid/pull/9" } });
	log.append({ type: "change.merged", actor: "control-plane", task: "t-other", lane: "lane-0001", payload: { pull_request: "https://example.invalid/pull/8" } });
	expect((await submit(kindOf(KINDS, "feature"))).ok).toBe(true);
	log.append({ type: "change.merged", actor: "control-plane", task: "t-1", lane: "lane-0001", payload: { pull_request: "https://example.invalid/pull/1" } });
	let exported = false;
	expect(await submit(kindOf(KINDS, "feature"), { onExport: () => (exported = true) })).toEqual({
		ok: false,
		code: "pull_request_ended",
		detail: "this task's pull request, https://example.invalid/pull/1, was merged, and the factory doesn't open a second pull request for a task: the task is over, so stop here.",
	});
	expect([exported, pushed.length, pullRequests.length]).toEqual([false, 1, 1]);
	expect(refusals()).toEqual([{ code: "pull_request_ended" }]);
});

test("refuses a submission whose branch's pull request the publisher finds merged before the push, pushing nothing, which would bring back the merged pull request's deleted branch", async () => {
	commit({ "a.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"), { endedBefore: { url: "https://example.invalid/pull/1", state: "merged" } })).toEqual({
		ok: false,
		code: "pull_request_ended",
		detail: "this task's pull request, https://example.invalid/pull/1, was merged, and the factory doesn't open a second pull request for a task: the task is over, so stop here.",
	});
	expect([asked, pushed, pullRequests]).toEqual([["sf/t-1"], [], []]);
	expect([...log.read()].filter(event => event.type.startsWith("change.")).map(event => [event.type, event.payload])).toEqual([["change.refused", { code: "pull_request_ended" }]]);
});

test("refuses a submission whose branch's pull request the publisher finds closed on GitHub only after the push, opening no second", async () => {
	const head = commit({ "a.ts": "1\n" });
	expect(await submit(kindOf(KINDS, "feature"), { ended: new PullRequestEnded("https://example.invalid/pull/1", "closed") })).toEqual({
		ok: false,
		code: "pull_request_ended",
		detail: "this task's pull request, https://example.invalid/pull/1, was closed, and the factory doesn't open a second pull request for a task: the task is over, so stop here. The work is on sf/t-1, but no pull request was opened.",
	});
	expect([pushed, pullRequests]).toEqual([[head], []]);
	const recorded = [...log.read()].filter(event => event.type.startsWith("change.")).map(event => [event.type, event.payload]);
	expect(recorded).toEqual([
		["change.pushed", { branch: "sf/t-1", commit: head }],
		["change.refused", { code: "pull_request_ended" }],
	]);
});

const PERSON = { GIT_AUTHOR_NAME: "A Person", GIT_AUTHOR_EMAIL: "person@example.com", GIT_COMMITTER_NAME: "A Person", GIT_COMMITTER_EMAIL: "person@example.com" };

/** Commits files to the remote's main as a person, as another task's merged pull request would. */
function moveMain(files: Record<string, string>): string {
	const other = mkdtempSync(join(root, "main-"));
	sh(root, ["clone", "--quiet", remote, other]);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(other, path)), { recursive: true });
		writeFileSync(join(other, path), content);
	}
	sh(other, ["add", "--all"]);
	sh(other, ["commit", "--quiet", "-m", "another task"], PERSON);
	sh(other, ["push", "--quiet", "origin", "HEAD:main"]);
	return sh(other, ["rev-parse", "HEAD"]);
}

/**
 * Merges the remote's main into the task's branch on the remote, as GitHub's "Update
 * branch" does: authored by the person who clicked, committed by GitHub, and signed.
 */
function updateBranch(): string {
	const tip = sh(remote, ["rev-parse", "refs/heads/sf/t-1"]);
	const main = sh(remote, ["rev-parse", "refs/heads/main"]);
	const tree = sh(remote, ["merge-tree", "--write-tree", tip, main]);
	const github = `GitHub <${["noreply", "@", "github", ".", "com"].join("")}> 1700000000 +0000`;
	const signature = ["-----BEGIN SSH SIGNATURE-----", " not a real signature", " -----END SSH SIGNATURE-----"].join("\n");
	const raw = `tree ${tree}\nparent ${tip}\nparent ${main}\nauthor A Person <person@example.com> 1700000000 +0000\ncommitter ${github}\ngpgsig ${signature}\n\nMerge branch 'main' into sf/t-1\n`;
	const merge = Bun.spawnSync(["git", "-C", remote, "hash-object", "-t", "commit", "-w", "--stdin"], { stdin: new TextEncoder().encode(raw) }).stdout.toString().trim();
	sh(remote, ["update-ref", "refs/heads/sf/t-1", merge, tip]);
	return merge;
}

/** Merges the remote's main into the work, as the factory bot unless `identity` says otherwise; `resolve` runs before the merge is committed. */
function mergeMain(identity: Record<string, string> = BOT, resolve?: () => void): string {
	sh(work, ["fetch", "--quiet", "origin"]);
	sh(work, ["merge", "--quiet", "--no-commit", "origin/main"], identity);
	resolve?.();
	sh(work, ["add", "--all"]);
	sh(work, ["commit", "--quiet", "--no-edit"], identity);
	return sh(work, ["rev-parse", "HEAD"]);
}

const submissions = (): unknown[] => [...log.read()].filter(event => event.type === "change.submitted").map(event => event.payload);

test("accepts a branch with main merged in, without judging main's commits", async () => {
	const docs = kindOf(KINDS, "docs");
	commit({ "docs/x.md": "doc\n" });
	expect(await submit(docs)).toMatchObject({ ok: true });
	// Another task's change, by a person and outside a docs task's writes, lands on main.
	const theirs = moveMain({ "src/other.ts": "1\n" });
	const merged = mergeMain();
	expect(await submit(docs)).toMatchObject({ ok: true, commit: merged });
	expect(sh(remote, ["rev-parse", "refs/heads/sf/t-1"])).toBe(merged);
	sh(remote, ["merge-base", "--is-ancestor", theirs, "refs/heads/sf/t-1"]);
	// Only the merge was judged.
	expect(submissions()).toMatchObject([{ commits: 1 }, { commits: 1 }]);
});

test("accepts a GitHub \"Update branch\" merge already on the task's branch", async () => {
	const docs = kindOf(KINDS, "docs");
	commit({ "docs/x.md": "doc\n" });
	expect(await submit(docs)).toMatchObject({ ok: true });
	moveMain({ "src/other.ts": "1\n" });
	const update = updateBranch();
	// The agent has the merge, as a hand-back gives it, and works on top of it.
	sh(work, ["fetch", "--quiet", "origin", "sf/t-1"]);
	sh(work, ["reset", "--quiet", "--hard", update]);
	const next = commit({ "docs/y.md": "more\n" });
	expect(await submit(docs)).toMatchObject({ ok: true, commit: next });
	expect(submissions()).toMatchObject([{ commits: 1 }, { commits: 1 }]);
});

test("refuses a merge of main the agent made under someone else's identity, however clean it is", async () => {
	commit({ "docs/x.md": "doc\n" });
	moveMain({ "docs/other.md": "1\n" });
	const merged = mergeMain(PERSON);
	const outcome = await submit(kindOf(KINDS, "docs"));
	expect(outcome).toMatchObject({ ok: false, code: "author" });
	expect(outcome.ok ? "" : outcome.detail).toContain(merged);
	expect(pushed).toEqual([]);
});

test("refuses a merge resolution that changes a path outside the kind's writes", async () => {
	commit({ "docs/x.md": "doc\n" });
	moveMain({ "src/other.ts": "1\n" });
	mergeMain(BOT, () => writeFileSync(join(work, "src/other.ts"), "2\n"));
	expect(await submit(kindOf(KINDS, "docs"))).toMatchObject({ ok: false, code: "writes", detail: "a docs task may not change: src/other.ts" });
	expect(pushed).toEqual([]);
});

test("refuses a merge of main that keeps an older main commit's file outside the kind's writes", async () => {
	const docs = kindOf(KINDS, "docs");
	const old = moveMain({ "src/a.ts": "vulnerable\n" });
	moveMain({ "src/a.ts": "fixed\n" });
	commit({ "docs/x.md": "doc\n" });
	// The agent merges the older main commit, then the newer one keeping its own side.
	sh(work, ["fetch", "--quiet", "origin"]);
	sh(work, ["merge", "--quiet", "--no-edit", old], BOT);
	expect(await submit(docs)).toMatchObject({ ok: true });
	sh(work, ["merge", "--quiet", "-s", "ours", "--no-edit", "origin/main"], BOT);
	expect(sh(work, ["show", "HEAD:src/a.ts"])).toBe("vulnerable");
	expect(await submit(docs)).toMatchObject({ ok: false, code: "writes", detail: "a docs task may not change: src/a.ts" });
	expect(pushed).toHaveLength(1);
});

test("finds a secret added while resolving a merge of main", async () => {
	const feature = kindOf(KINDS, "feature");
	const address = someAddress();
	commit({ "src/a.ts": "1\n" });
	expect(await submit(feature)).toMatchObject({ ok: true });
	moveMain({ "src/other.ts": "1\n" });
	mergeMain(BOT, () => writeFileSync(join(work, "merged.txt"), `owner ${address}\n`));
	expect(await submit(feature)).toMatchObject({ ok: false, code: "secret", detail: "the scanner found a secret or personal data in the commits' changes or file names" });
	expect(pushed).toHaveLength(1);
	expect(JSON.stringify(refusals())).not.toContain(address);
});

test("hands the branch's head back when the branch has moved on GitHub", async () => {
	const docs = kindOf(KINDS, "docs");
	const first = commit({ "docs/x.md": "doc\n" });
	expect(await submit(docs)).toMatchObject({ ok: true, commit: first });
	moveMain({ "src/other.ts": "1\n" });
	const update = updateBranch();
	// The agent, not having the merge, works on.
	const next = commit({ "docs/y.md": "more\n" });
	const outcome = await submit(docs);
	expect(outcome).toMatchObject({ ok: false, code: "not_fast_forward" });
	expect(outcome.ok ? "" : outcome.detail).toContain("refs/sf/published");
	// The merge on the branch brought main in, so there is nothing more to fetch.
	expect(outcome.ok ? "" : outcome.detail).not.toContain("update_from_main");
	expect(sh(work, ["rev-parse", "refs/sf/published"])).toBe(update);
	expect(sh(work, ["rev-parse", "HEAD"])).toBe(next);
	expect(refusals()).toEqual([{ code: "not_fast_forward", workspace: "fetched" }]);
	expect(sh(remote, ["rev-parse", "refs/heads/sf/t-1"])).toBe(update);
	// The agent merges it and submits again.
	sh(work, ["merge", "--quiet", "--no-edit", "refs/sf/published"], BOT);
	expect(await submit(docs)).toMatchObject({ ok: true, commit: sh(work, ["rev-parse", "HEAD"]) });
});

test("points the agent to update_from_main when neither its work nor the branch contains main", async () => {
	const docs = kindOf(KINDS, "docs");
	commit({ "docs/x.md": "doc\n" });
	expect(await submit(docs)).toMatchObject({ ok: true, behindMain: false });
	moveMain({ "src/other.ts": "1\n" });
	// Accepted, but the pull request can't merge until it contains main.
	commit({ "docs/y.md": "more\n" });
	expect(await submit(docs)).toMatchObject({ ok: true, behindMain: true });
	// Someone with write access commits to the branch on GitHub, a suggested change say, while the agent works on.
	const other = mkdtempSync(join(root, "suggestion-"));
	sh(root, ["clone", "--quiet", "--branch", "sf/t-1", remote, other]);
	writeFileSync(join(other, "docs/y.md"), "suggested\n");
	sh(other, ["commit", "--quiet", "--all", "-m", "suggestion"], PERSON);
	sh(other, ["push", "--quiet", "origin", "HEAD:sf/t-1"]);
	commit({ "docs/z.md": "even more\n" });
	const outcome = await submit(docs);
	expect(outcome).toMatchObject({ ok: false, code: "not_fast_forward" });
	expect(outcome.ok ? "" : outcome.detail).toContain("main has moved on too: call update_from_main");
	expect(refusals()).toEqual([{ code: "not_fast_forward", workspace: "fetched" }]);
	// Once the agent has merged both, its work is no longer behind.
	sh(work, ["merge", "--quiet", "--no-edit", "refs/sf/published"], BOT);
	mergeMain();
	expect(await submit(docs)).toMatchObject({ ok: true, behindMain: false });
});

test("hands nothing back under a halt, even when the branch has moved on GitHub", async () => {
	const docs = kindOf(KINDS, "docs");
	commit({ "docs/x.md": "doc\n" });
	expect(await submit(docs)).toMatchObject({ ok: true });
	moveMain({ "src/other.ts": "1\n" });
	updateBranch();
	commit({ "docs/y.md": "more\n" });
	let handedBack = false;
	expect(await submit(docs, { duringScan: halt, onHandBack: () => (handedBack = true) })).toMatchObject({ ok: false, code: "halted" });
	expect(handedBack).toBe(false);
});

test("measures a merge with more than one parent on main from the newest of them", async () => {
	commit({ "docs/x.md": "doc\n" });
	const older = moveMain({ "docs/older.md": "1\n" });
	const newer = moveMain({ "src/other.ts": "1\n" });
	sh(work, ["fetch", "--quiet", "origin"]);
	// git merge would drop the older parent, so the merge is made by hand: from the newer
	// main commit it adds only the task's own change, not main's src/other.ts.
	const tree = sh(work, ["merge-tree", "--write-tree", "HEAD", newer]);
	const merge = sh(work, ["commit-tree", tree, "-p", "HEAD", "-p", older, "-p", newer, "-m", "merge main"], BOT);
	sh(work, ["reset", "--quiet", "--hard", merge]);
	expect(await submit(kindOf(KINDS, "docs"))).toMatchObject({ ok: true, commit: merge });
});
