import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { FACTORY_BOT } from "../control-plane/identity";
import { CodeownersError, protectedCore } from "../control-plane/codeowners";
import { HaltState } from "../halt/halt";
import { CARRIED_FILE, titleLinks } from "../read-model/history";
import { writesAllowed, type TaskKind } from "../tasks/taxonomy";
import { isRecord } from "../util/guards";
import type { ControlClone } from "./clone";
import { GitError, GitOutputLimit } from "./git";
import {
	COMMIT_FORMAT,
	commitMessage,
	embeddedMedia,
	foreignCommits,
	isLockfile,
	isMarkdownPath,
	isPackageFile,
	isWorkflowPath,
	namesGateway,
	outsideImages,
	outsideReferences,
	parseCommits,
	rewriteLockfile,
	unexpectedHeaders,
} from "./checks";
import { PullRequestEnded, withServes, type Publisher } from "./publish";
import type { Scanner } from "./scan";

/**
 * A task's submission of its work (decision 0002 §5). The agent asks with a host tool;
 * the sandbox writes its commits as a git bundle; and the control plane:
 *
 * 1. fetches the bundle into its own clone, which has no hooks and a fixed remote, and
 *    fetches `main` and the task's branch from that remote itself (decision 0003 §2);
 * 2. checks that the work builds on the task's base. It judges only the commits the work
 *    adds to `main` and the task's branch, and refuses them if what they add is too large
 *    to read, once inflated, or if any, merges included, isn't authored and committed by
 *    the factory bot, with no other headers;
 * 3. checks every path any judged commit changes, and every path of the net change from
 *    the newest `main` commit the work contains, against the task kind's `writes`, reading
 *    the protected core from the base commit, so a task can't widen it by editing
 *    `CODEOWNERS`. A merge's change is measured from its parent on `main`, else its parent
 *    on the task's branch, else its first parent. No task may change CI workflows or
 *    actions, which run on its pull request before anyone reviews it, nor
 *    `lanes/carried.toml`, the approver's record of how merged work links;
 * 4. empties every lockfile tarball URL on the gateway's npm endpoint, as bun records a
 *    package from the default registry, in a commit of its own, and refuses a package file
 *    that still names the gateway;
 * 5. refuses a commit that makes a Markdown file show an image or other media from
 *    outside the repository, which GitHub would fetch whenever anyone views the file;
 * 6. scans, with the pinned scanner, the judged commits' changes and the net change
 *    (binary files, merges and file names included), the commits as stored, and the pull
 *    request's title and body. It refuses mentions of people and references to other
 *    repositories in the pull request and the commit messages (L-0006 §1.4), images or
 *    other media in the pull request, and a title that names a lane criterion or a
 *    decision step as the read model reads old titles (`titleLinks`), since only the
 *    task's record links its work (decision 0005 §6);
 * 7. checks that the push fast-forwards the task's own branch, then pushes it; hands any
 *    commit of its own back to the sandbox, so the agent's next submission still
 *    fast-forwards the branch; and opens or updates the branch's pull request, its body
 *    ending with the control plane's `Serves:` lines for the task (`withServes`). If the
 *    work doesn't fast-forward the branch, say because it has moved on GitHub, it hands
 *    the branch's head back instead, for the agent to merge, and refuses the work. Either
 *    way, if neither the work nor the branch contains `main`, it says so, pointing the
 *    agent to `update_from_main` (decision 0003 §3);
 * 8. refuses the work if the task's pull request was merged or closed: a task has one pull
 *    request, and the factory opens no second (decision 0007 §5). It checks what the log
 *    records before it exports the work, and asks the publisher what GitHub shows before
 *    the push, since a merged pull request's branch is deleted and a push would bring it
 *    back with no pull request; the publisher finds an end that comes even later.
 *
 * A halt covering the task stops it before it starts, before the push, and before the
 * pull request (decision 0002 §4). Every outcome is recorded with a fixed code; nothing
 * the agent wrote enters the log.
 */

export interface SubmitTask {
	readonly taskId: string;
	readonly laneId: string;
	readonly repo: string;
	/** The commit the task's workspace started from. */
	readonly base: string;
	readonly kind: TaskKind;
	/** The numbers of its lane's criteria the task serves: its pull request's body ends with a `Serves:` line for each (`withServes`). */
	readonly serves: readonly number[];
}

export type ExportResult = "ok" | "empty" | "too_large" | "failed";

/**
 * How the control plane's own commit reached the sandbox: its branch fast-forwarded to it,
 * or, since the agent had moved on, it waits at `refs/sf/published`; or it couldn't.
 */
export type HandBackResult = "fast_forwarded" | "fetched" | "failed";

export interface SubmitContext {
	readonly log: EventLog;
	/** The approver roster, whose halts stop a submission. */
	readonly approvers: ReadonlySet<string>;
	readonly task: SubmitTask;
	readonly clone: ControlClone;
	readonly publisher: Publisher;
	readonly scanner: Scanner;
	/** Writes the sandbox's commits since the base to `file`, as a git bundle. */
	readonly exportBundle: (file: string) => Promise<ExportResult>;
	/**
	 * Gives the sandbox the bundle at `file`, whose one ref, `ref`, is a commit the sandbox
	 * lacks: the pushed commit on top of the sandbox's `head`, or the task branch's head.
	 * Fetched to `refs/sf/published`, and fast-forwarded to if the sandbox's HEAD is still
	 * `head` and the commit descends from it.
	 */
	readonly handBack: (file: string, ref: string, head: string) => Promise<HandBackResult>;
}

export interface Submission {
	readonly title: string;
	readonly body: string;
}

export type SubmitRefusal =
	| "invalid"
	| "references"
	| "media"
	| "halted"
	| "empty"
	| "too_large"
	| "bundle"
	| "not_on_base"
	| "author"
	| "headers"
	| "codeowners"
	| "workflows"
	| "writes"
	| "lockfile"
	| "secret"
	| "not_fast_forward"
	| "pull_request_ended";

/** `behindMain`: the fetched `main` isn't in what was pushed, and the pull request can't merge until it is. */
export type SubmitOutcome =
	| { readonly ok: true; readonly pullRequest: string; readonly commit: string; readonly lockfileRewritten: boolean; readonly workspace: "unchanged" | HandBackResult; readonly behindMain: boolean }
	| { readonly ok: false; readonly code: SubmitRefusal; readonly detail: string };

const TITLE_LIMIT = 200;
const BODY_LIMIT = 20_000;
/** What a submission may add, once inflated: the control plane reads all of it. */
const MAX_OBJECT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_COMMITS = 500;
/**
 * How much git output about a submission the control plane reads. A blob shows again in
 * every commit that adds or removes it, so a patch can be far larger than what was added.
 */
const MAX_LISTING_BYTES = 16 * 1024 * 1024;
const MAX_PATCH_BYTES = 96 * 1024 * 1024;
const LOCKFILE_MESSAGE = "Drop the gateway's tarball URLs from the lockfile\n\nThe sandbox installed packages through its gateway, which exists only there. Each is now recorded as bun records a package from the default registry, without a tarball URL; the integrity hashes are unchanged.\n";

/** The branch a task's work is pushed to. */
export function taskBranch(taskId: string): string {
	return `sf/${taskId}`;
}

/** The task's pull request, if the control plane has recorded it merged or closed, from the log. */
function endedPullRequest(log: EventLog, taskId: string): { readonly url: string; readonly state: "merged" | "closed" } | undefined {
	for (const event of log.readTask(taskId)) {
		if ((event.type !== "change.merged" && event.type !== "change.closed") || event.actor !== "control-plane" || !isRecord(event.payload) || typeof event.payload.pull_request !== "string") continue;
		return { url: event.payload.pull_request, state: event.type === "change.merged" ? "merged" : "closed" };
	}
	return undefined;
}

/** What the agent is told when its task's pull request has ended. */
function noSecondPullRequest(url: string, state: "merged" | "closed"): string {
	return `this task's pull request, ${url}, was ${state}, and the factory doesn't open a second pull request for a task: the task is over, so stop here.`;
}

export async function submitWork(context: SubmitContext, submission: Submission): Promise<SubmitOutcome> {
	const { task, clone, log } = context;
	const record = (type: string, payload: JsonValue): void => {
		log.append({ type, actor: "control-plane", task: task.taskId, lane: task.laneId, payload });
	};
	const refuse = (code: SubmitRefusal, detail: string, recorded: { readonly [key: string]: JsonValue } = {}): SubmitOutcome => {
		record("change.refused", { code, ...recorded });
		return { ok: false, code, detail };
	};
	const halted = (): boolean => new HaltState(log, context.approvers).refresh().covers({ lane: task.laneId, repo: task.repo });
	const { title, body } = submission;
	if (title.trim() === "" || title.length > TITLE_LIMIT || /[\x00-\x1f\x7f]/.test(title)) {
		return refuse("invalid", `the title must be one line of 1 to ${TITLE_LIMIT} characters, with no control characters`);
	}
	const links = titleLinks(title);
	if (links.length > 0) {
		return refuse(
			"invalid",
			`the title may not name a lane criterion or a decision step (${links.join(", ")}): the read model would read it as a link, and only the task's record links its work, through the Serves: lines the control plane adds to the body. Say what the work does instead`,
		);
	}
	if (body.length > BODY_LIMIT || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body)) {
		return refuse("invalid", `the body must be at most ${BODY_LIMIT} characters, with no control characters but tabs and line breaks`);
	}
	const mentioned = [...outsideReferences(title, task.repo), ...outsideReferences(body, task.repo)];
	if (mentioned.length > 0) return refuse("references", `the pull request may not mention people or reference other repositories: ${mentioned.join(", ")}`);
	const media = [...embeddedMedia(title), ...embeddedMedia(body)];
	if (media.length > 0) return refuse("media", `the pull request may not show images or other media, which GitHub would fetch: ${media.join(", ")}`);
	if (halted()) return refuse("halted", "a halt covers this task");
	const ended = endedPullRequest(log, task.taskId);
	if (ended !== undefined) return refuse("pull_request_ended", noSecondPullRequest(ended.url, ended.state));

	const dir = await mkdtemp(join(tmpdir(), "sf-submit-"));
	try {
		const bundle = join(dir, "work.bundle");
		const exported = await context.exportBundle(bundle);
		if (exported === "empty") return refuse("empty", "there are no commits since the task's base");
		if (exported === "too_large") return refuse("too_large", "the work is too large to submit");
		if (exported === "failed") return refuse("bundle", "the sandbox's commits could not be bundled");
		const incoming = await clone.fetchBundle(bundle, `refs/sf/incoming/${task.taskId}`).catch(() => undefined);
		if (incoming === undefined) return refuse("bundle", "the sandbox's bundle could not be read");
		// Fetched from the fixed remote, never from the sandbox, whose refs/sf/main the agent
		// controls; into the task's own refs, so tasks submitting at once don't contend for one.
		const branch = taskBranch(task.taskId);
		const main = await clone.fetchBranch("main", `refs/sf/remote-main/${task.taskId}`);
		if (main === undefined) throw new GitError("the remote has no main branch");
		const published = await clone.fetchBranch(branch, `refs/sf/remote/${task.taskId}`);
		if (!(await clone.isAncestor(task.base, incoming))) return refuse("not_on_base", "the work does not build on the task's base commit");

		// The commits judged: the work's, less what is on main or already on the task's branch,
		// which an earlier submission, the control plane or someone with write access put there.
		const excluded = [`^${main}`, ...(published === undefined ? [] : [`^${published}`])];
		const judged = [incoming, ...excluded];
		// Before anything reads their content: how large the new objects are, once inflated.
		const sizes = await objectSizes(clone, judged);
		if (sizes.largest > MAX_OBJECT_BYTES || sizes.total > MAX_TOTAL_BYTES || sizes.commits > MAX_COMMITS) {
			return refuse("too_large", `a submission may add at most ${MAX_COMMITS} commits and ${MAX_TOTAL_BYTES} bytes, none of its files over ${MAX_OBJECT_BYTES} bytes`);
		}

		// Every judged commit must be the factory bot's, merges included.
		const foreign = foreignCommits(parseCommits(await clone.run(["log", `--format=${COMMIT_FORMAT}`, ...judged], { maxBytes: MAX_LISTING_BYTES })));
		if (foreign.length > 0) return refuse("author", `commits not authored and committed as ${FACTORY_BOT.name}: ${foreign.join(", ")}`);
		const changes = await judgedChanges(clone, judged, main, published);
		const commits: { sha: string; raw: string }[] = [];
		for (const { sha } of changes) commits.push({ sha, raw: await clone.run(["cat-file", "commit", sha]) });
		const odd = commits.filter(commit => unexpectedHeaders(commit.raw).length > 0).map(commit => commit.sha);
		if (odd.length > 0) return refuse("headers", `commits with headers other than tree, parent, author and committer: ${odd.join(", ")}`);
		const referenced = commits.flatMap(commit => outsideReferences(commitMessage(commit.raw), task.repo));
		if (referenced.length > 0) return refuse("references", `commit messages may not mention people or reference other repositories: ${referenced.join(", ")}`);

		let isProtected: (path: string) => boolean;
		try {
			isProtected = await protectedCoreAt(clone, task.base);
		} catch (error) {
			if (error instanceof CodeownersError) return refuse("codeowners", "the base commit's CODEOWNERS can't be read exactly");
			throw error;
		}
		// The net change: from the newest main commit the work contains, which is what the
		// squash will put on main once the branch is up to date.
		const netBase = (await clone.run(["merge-base", main, incoming])).trim();
		const paths = await changedPaths(clone, changes, netBase, incoming);
		const forbidden = forbiddenPaths(task.kind, paths, isProtected);
		if (forbidden?.code === "workflows") return refuse("workflows", `no task may change CI workflows or actions: ${forbidden.paths.join(", ")}`);
		if (forbidden?.paths.includes(CARRIED_FILE)) return refuse("writes", `no task may change ${CARRIED_FILE}: it is the approver's record of how merged work links to criteria and steps (decision 0005 §6)`);
		if (forbidden) return refuse("writes", `a ${task.kind.name} task may not change: ${forbidden.paths.join(", ")}`);

		const changed = new Set(paths);
		const head = await rewriteLockfiles(context, incoming, changed, dir);
		const gateway: string[] = [];
		for (const [sha, files] of await blobsAt(clone, head, path => changed.has(path) && isPackageFile(path))) {
			if (namesGateway(await clone.run(["cat-file", "blob", sha]))) gateway.push(...files.map(file => file.path));
		}
		if (gateway.length > 0) return refuse("lockfile", `these files name the sandbox's gateway, which exists only in the sandbox: ${gateway.sort().join(", ")}`);
		// GitHub fetches a Markdown file's images when anyone views it rendered, at any commit,
		// from wherever they point: outside the task's network profile (L-0024 §2). Each judged
		// commit may show only the outside images the commit its change is measured from already
		// did; a root commit, from merging an unrelated history, has none, and shows all of them anew.
		const finalChanges = head === incoming ? changes : [...changes, { sha: head, parent: incoming }];
		const shown = new Set<string>();
		for (const { sha, parent } of finalChanges) for (const found of await newOutsideImages(clone, sha, parent)) shown.add(found);
		if (shown.size > 0) return refuse("media", `Markdown files may not show images or other media from outside the repository, which GitHub would fetch: ${[...shown].join(", ")}`);

		// git leaves out binary files and merges' changes unless asked; the scanner reads the
		// patches as text, each judged commit's and the net one. Their headers name every file
		// changed. Betterleaks' own git scan adds its rules that match on a path alone.
		const text = ["-U0", "--text", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv"];
		const patch = await clone.run(["diff-tree", "--stdin", "-r", "--root", "-p", ...text], { stdin: changeLines(finalChanges), maxBytes: MAX_PATCH_BYTES });
		const net = await clone.run(["diff", ...text, netBase, head], { maxBytes: MAX_PATCH_BYTES });
		const finalRange = [head, ...excluded].join(" ");
		if (!(await context.scanner.text(patch)) || !(await context.scanner.text(net)) || !(await context.scanner.commits(clone.dir, finalRange))) {
			return refuse("secret", "the scanner found a secret or personal data in the commits' changes or file names");
		}
		if (!(await context.scanner.text(commits.map(commit => commit.raw).join("\n")))) {
			return refuse("secret", "the scanner found a secret or personal data in the commits' messages, identities or headers");
		}
		if (!(await context.scanner.text(`${title}\n\n${body}`))) return refuse("secret", "the scanner found a secret or personal data in the pull request's title or body");

		if (published !== undefined && !(await clone.isAncestor(published, head))) {
			// The branch moved on GitHub, or the agent's work left it behind: the agent gets its
			// head, to merge. A head the sandbox already has costs nothing to hand back.
			if (halted()) return refuse("halted", "a halt covers this task");
			const workspace = await handBack(context, incoming, published, dir);
			const behind = !(await clone.isAncestor(main, incoming)) && !(await clone.isAncestor(main, published));
			const detail =
				(workspace === "failed"
					? `the work does not fast-forward ${branch}, and the branch's head couldn't be added to your workspace`
					: `the work does not fast-forward ${branch}: the branch's head is at refs/sf/published in your workspace. Merge it, with \`git merge refs/sf/published\`, and submit again`) +
				(behind ? `. main has moved on too: call update_from_main, which delivers it and the branch's head, and merge main as well, with \`git merge refs/sf/main\`` : "");
			return refuse("not_fast_forward", detail, { workspace });
		}
		const behindMain = !(await clone.isAncestor(main, head));
		const gone = await context.publisher.endedPullRequest(branch);
		if (gone !== undefined) return refuse("pull_request_ended", noSecondPullRequest(gone.url, gone.state));
		if (halted()) return refuse("halted", "a halt covers this task");
		await context.publisher.push(clone, head, branch);
		record("change.pushed", { branch, commit: head });
		const pushedOnly = `a halt covers this task; the work is on ${branch}, but its pull request was not opened or updated`;
		if (halted()) return refuse("halted", pushedOnly);
		// The commit the control plane added must reach the sandbox before anything else can fail.
		const workspace = head === incoming ? "unchanged" : await handBack(context, incoming, head, dir);
		if (halted()) return refuse("halted", pushedOnly);
		let pullRequest: string;
		try {
			pullRequest = await context.publisher.pullRequest(branch, title, withServes(body, task.laneId, task.serves));
		} catch (error) {
			if (error instanceof PullRequestEnded) return refuse("pull_request_ended", `${noSecondPullRequest(error.url, error.state)} The work is on ${branch}, but no pull request was opened.`);
			throw error;
		}
		const lockfileRewritten = head !== incoming;
		record("change.submitted", { branch, commit: head, commits: commits.length, paths: paths.length, lockfile_rewritten: lockfileRewritten, workspace, pull_request: pullRequest });
		return { ok: true, pullRequest, commit: head, lockfileRewritten, workspace, behindMain };
	} catch (error) {
		if (error instanceof GitOutputLimit) return refuse("too_large", "the work is too large to check");
		throw error;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * The protected core as `base`'s `.github/CODEOWNERS` describes it, or none if it has no
 * such file. Read from the task's base, so a task can't widen it by editing that file.
 * Throws `CodeownersError` if the file can't be read exactly.
 */
export async function protectedCoreAt(clone: ControlClone, base: string): Promise<(path: string) => boolean> {
	const codeowners = await clone.show(base, ".github/CODEOWNERS");
	return codeowners === undefined ? () => false : protectedCore(codeowners);
}

/**
 * The paths of a change that a task of `kind` may not make: any CI workflow or action,
 * which no task may change, else any outside the kind's `writes`, and `lanes/carried.toml`,
 * the approver's record of how merged work links, which no task may change either;
 * undefined if there are none.
 */
export function forbiddenPaths(kind: TaskKind, paths: readonly string[], isProtected: (path: string) => boolean): { readonly code: "workflows" | "writes"; readonly paths: string[] } | undefined {
	const workflows = paths.filter(isWorkflowPath);
	if (workflows.length > 0) return { code: "workflows", paths: workflows };
	const outside = paths.filter(path => path === CARRIED_FILE || !writesAllowed(kind, [path], isProtected));
	return outside.length > 0 ? { code: "writes", paths: outside } : undefined;
}

/**
 * The outside images, as `path: address`, that the Markdown files `commit` changes show and
 * `parent` didn't; with no parent, a root commit's, all of them.
 */
export async function newOutsideImages(clone: ControlClone, commit: string, parent: string | undefined): Promise<string[]> {
	const listing = parent ? ["diff", "--name-only", "-z", "--no-renames", parent, commit] : ["ls-tree", "-r", "--name-only", "-z", commit];
	const shown: string[] = [];
	for (const path of (await clone.run(listing, { maxBytes: MAX_LISTING_BYTES })).split("\0").filter(isMarkdownPath)) {
		const after = await clone.show(commit, path);
		if (after === undefined) continue;
		const before = new Set(outsideImages((parent && (await clone.show(parent, path))) || ""));
		for (const address of outsideImages(after)) if (!before.has(address)) shown.push(`${path}: ${address}`);
	}
	return shown;
}

/** The objects `revisions` reach, and the largest and total size of them, inflated. */
async function objectSizes(clone: ControlClone, revisions: readonly string[]): Promise<{ commits: number; largest: number; total: number }> {
	const objects = await clone.run(["rev-list", "--objects", "--no-object-names", ...revisions], { maxBytes: MAX_LISTING_BYTES });
	const listed = await clone.run(["cat-file", "--batch-check=%(objecttype) %(objectsize)"], { stdin: objects, maxBytes: MAX_LISTING_BYTES });
	let commits = 0;
	let largest = 0;
	let total = 0;
	for (const line of listed.split("\n")) {
		const [type, size] = line.split(" ");
		if (size === undefined) continue;
		if (type === "commit") commits += 1;
		largest = Math.max(largest, Number(size));
		total += Number(size);
	}
	return { commits, largest, total };
}

/** A judged commit, and the commit its change is measured from: none for a root commit, which is measured from the empty tree. */
interface Change {
	readonly sha: string;
	readonly parent: string | undefined;
}

/**
 * The commits `revisions` reach, each with the commit its change is measured from: its
 * parent; for a merge, its parent on `main` (the newest, if several), else its parent on
 * the task's branch, else its first parent. That is what a merge adds to what was already
 * accepted, conflict resolutions included, and not what `main` brought in.
 */
async function judgedChanges(clone: ControlClone, revisions: readonly string[], main: string, published: string | undefined): Promise<Change[]> {
	const changes: Change[] = [];
	for (const line of (await clone.run(["rev-list", "--parents", ...revisions], { maxBytes: MAX_LISTING_BYTES })).split("\n").filter(Boolean)) {
		const [sha = "", ...parents] = line.split(" ");
		changes.push({ sha, parent: parents.length > 1 ? await mergeParent(clone, parents, main, published) : parents[0] });
	}
	return changes;
}

async function mergeParent(clone: ControlClone, parents: readonly string[], main: string, published: string | undefined): Promise<string> {
	const onMain: string[] = [];
	for (const parent of parents) if (await clone.isAncestor(parent, main)) onMain.push(parent);
	if (onMain.length > 0) return newest(clone, onMain);
	const onBranch: string[] = [];
	if (published !== undefined) for (const parent of parents) if (await clone.isAncestor(parent, published)) onBranch.push(parent);
	if (onBranch.length > 0) return newest(clone, onBranch);
	return parents[0] ?? "";
}

/**
 * The newest of `commits`: the one the others are ancestors of. Of two that aren't related,
 * which `main`, a straight line, never gives, the later by committer date, or the earlier
 * parent if they tie.
 */
async function newest(clone: ControlClone, commits: readonly string[]): Promise<string> {
	const committed = async (commit: string): Promise<number> => Number((await clone.run(["log", "-1", "--format=%ct", commit])).trim());
	let best = commits[0] ?? "";
	for (const commit of commits.slice(1)) {
		if (await clone.isAncestor(best, commit)) best = commit;
		else if (!(await clone.isAncestor(commit, best)) && (await committed(commit)) > (await committed(best))) best = commit;
	}
	return best;
}

/** `git diff-tree --stdin` lines: each commit, followed by the one parent its change is measured from. */
function changeLines(changes: readonly Change[]): string {
	return changes.map(({ sha, parent }) => (parent === undefined ? `${sha}\n` : `${sha} ${parent}\n`)).join("");
}

/**
 * Every path the work changes: each judged commit's own change, and the net change from
 * `netBase`. A merge can bring back an older version of a file that no single commit's
 * change shows; the net change shows it.
 */
async function changedPaths(clone: ControlClone, changes: readonly Change[], netBase: string, incoming: string): Promise<string[]> {
	const options = { maxBytes: MAX_LISTING_BYTES };
	const perCommit = await clone.run(["diff-tree", "--stdin", "-r", "--root", "--no-commit-id", "--name-only", "-z", "--no-renames"], { ...options, stdin: changeLines(changes) });
	const net = await clone.run(["diff", "--name-only", "-z", "--no-renames", netBase, incoming], options);
	return [...new Set(`${perCommit}\0${net}`.split("\0").filter(Boolean))];
}

/**
 * The distinct blobs at `commit` for the paths `wanted` accepts, each with its paths and
 * their modes, so a blob is read once however many paths share it.
 */
async function blobsAt(clone: ControlClone, commit: string, wanted: (path: string) => boolean): Promise<Map<string, { path: string; mode: string }[]>> {
	const listed = await clone.run(["ls-tree", "-r", "-z", "--full-tree", commit], { maxBytes: MAX_LISTING_BYTES });
	const blobs = new Map<string, { path: string; mode: string }[]>();
	for (const entry of listed.split("\0")) {
		const tab = entry.indexOf("\t");
		const [mode = "", type = "", sha = ""] = entry.slice(0, tab).split(" ");
		const path = entry.slice(tab + 1);
		if (tab === -1 || type !== "blob" || !wanted(path)) continue;
		blobs.set(sha, [...(blobs.get(sha) ?? []), { path, mode }]);
	}
	return blobs;
}

/**
 * Rewrites every changed lockfile that names the gateway, in one commit on top of
 * `incoming`, made with git's plumbing in the bare clone and its own index, so nothing is
 * checked out. Returns the commit to push.
 */
async function rewriteLockfiles(context: SubmitContext, incoming: string, changed: ReadonlySet<string>, dir: string): Promise<string> {
	const { clone } = context;
	const entries: string[] = [];
	for (const [sha, files] of await blobsAt(clone, incoming, path => changed.has(path) && isLockfile(path))) {
		const rewritten = rewriteLockfile(await clone.run(["cat-file", "blob", sha]));
		if (rewritten === undefined) continue;
		const blob = (await clone.run(["hash-object", "-w", "--stdin"], { stdin: rewritten })).trim();
		for (const { path, mode } of files) entries.push(`${mode} ${blob}\t${path}\0`);
	}
	if (entries.length === 0) return incoming;
	const env = {
		GIT_INDEX_FILE: join(dir, "index"),
		GIT_AUTHOR_NAME: FACTORY_BOT.name,
		GIT_AUTHOR_EMAIL: FACTORY_BOT.email,
		GIT_COMMITTER_NAME: FACTORY_BOT.name,
		GIT_COMMITTER_EMAIL: FACTORY_BOT.email,
	};
	await clone.run(["read-tree", incoming], { env });
	await clone.run(["update-index", "-z", "--index-info"], { env, stdin: entries.join("") });
	const tree = (await clone.run(["write-tree"], { env })).trim();
	return (await clone.run(["commit-tree", tree, "-p", incoming, "-F", "-"], { env, stdin: LOCKFILE_MESSAGE })).trim();
}

/**
 * Hands `head`, a commit the sandbox lacks, back to the sandbox, as a bundle of what it
 * reaches that the sandbox's `incoming` doesn't: the control plane's commit on top of
 * `incoming`, or the task branch's head once it has moved on. The sandbox fast-forwards to
 * it only if its HEAD is still `incoming` and `head` descends from it.
 */
export async function handBack(context: Pick<SubmitContext, "clone" | "handBack"> & { readonly task: Pick<SubmitTask, "taskId"> }, incoming: string, head: string, dir: string): Promise<HandBackResult> {
	const ref = `refs/sf/published/${context.task.taskId}`;
	const file = join(dir, "published.bundle");
	await context.clone.run(["update-ref", ref, head]);
	await context.clone.run(["bundle", "create", "--quiet", file, ref, `^${incoming}`]);
	return context.handBack(file, ref, incoming);
}
