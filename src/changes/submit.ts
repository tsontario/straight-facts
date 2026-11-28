import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import type { EventLog } from "../event-log/event-log";
import { FACTORY_BOT } from "../control-plane/identity";
import { CodeownersError, protectedCore } from "../control-plane/codeowners";
import { writesAllowed, type TaskKind } from "../tasks/taxonomy";
import type { ControlClone } from "./clone";
import { COMMIT_FORMAT, foreignCommits, isLockfile, parseCommits, rewriteLockfile } from "./checks";
import type { Publisher } from "./publish";
import type { Scanner } from "./scan";

/**
 * A task's submission of its work (decision 0002 §5). The agent asks with a host tool;
 * the sandbox writes its commits as a git bundle; and the control plane:
 *
 * 1. fetches the bundle into its own clone, which has no hooks and a fixed remote;
 * 2. checks that the work builds on the task's base, and that every commit's author and
 *    committer is the factory bot;
 * 3. checks every changed path against the task kind's `writes`, reading the protected
 *    core from the base commit, so a task can't widen it by editing `CODEOWNERS`;
 * 4. points any lockfile that names the gateway back at the public registry, in a commit
 *    of its own;
 * 5. scans the commits' contents, messages and metadata, and the pull request's title
 *    and body, with the pinned scanner;
 * 6. checks that the push fast-forwards the task's own branch, then pushes it; hands any
 *    commit of its own back to the sandbox, so the agent's next submission still
 *    fast-forwards the branch; and opens or updates the branch's pull request.
 *
 * Every outcome is recorded with a fixed code; nothing the agent wrote enters the log.
 */

export interface SubmitTask {
	readonly taskId: string;
	readonly laneId: string;
	readonly repo: string;
	/** The commit the task's workspace started from. */
	readonly base: string;
	readonly kind: TaskKind;
}

export type ExportResult = "ok" | "empty" | "too_large" | "failed";

/**
 * How the control plane's own commit reached the sandbox: its branch fast-forwarded to it,
 * or, since the agent had moved on, it waits at `refs/sf/published`; or it couldn't.
 */
export type HandBackResult = "fast_forwarded" | "fetched" | "failed";

export interface SubmitContext {
	readonly log: EventLog;
	readonly task: SubmitTask;
	readonly clone: ControlClone;
	readonly publisher: Publisher;
	readonly scanner: Scanner;
	/** Writes the sandbox's commits since the base to `file`, as a git bundle. */
	readonly exportBundle: (file: string) => Promise<ExportResult>;
	/**
	 * Gives the sandbox the bundle at `file`, whose one ref, `ref`, is the pushed commit on
	 * top of the sandbox's `head`: fetched to `refs/sf/published`, and fast-forwarded to if
	 * the sandbox's HEAD is still `head`.
	 */
	readonly handBack: (file: string, ref: string, head: string) => Promise<HandBackResult>;
}

export interface Submission {
	readonly title: string;
	readonly body: string;
}

export type SubmitRefusal = "invalid" | "empty" | "too_large" | "bundle" | "not_on_base" | "author" | "codeowners" | "writes" | "secret" | "not_fast_forward";

export type SubmitOutcome =
	| { readonly ok: true; readonly pullRequest: string; readonly commit: string; readonly lockfileRewritten: boolean; readonly workspace: "unchanged" | HandBackResult }
	| { readonly ok: false; readonly code: SubmitRefusal; readonly detail: string };

const TITLE_LIMIT = 200;
const BODY_LIMIT = 20_000;
const LOCKFILE_MESSAGE = "Point the lockfile at the public npm registry\n\nThe sandbox installed packages through its gateway; the integrity hashes are unchanged.\n";

/** The branch a task's work is pushed to. */
export function taskBranch(taskId: string): string {
	return `sf/${taskId}`;
}

export async function submitWork(context: SubmitContext, submission: Submission): Promise<SubmitOutcome> {
	const { task, clone, log } = context;
	const record = (type: string, payload: JsonValue): void => {
		log.append({ type, actor: "control-plane", task: task.taskId, lane: task.laneId, payload });
	};
	const refuse = (code: SubmitRefusal, detail: string): SubmitOutcome => {
		record("change.refused", { code });
		return { ok: false, code, detail };
	};
	const { title, body } = submission;
	if (title.trim() === "" || title.length > TITLE_LIMIT || /[\r\n]/.test(title)) return refuse("invalid", `the title must be one line of 1 to ${TITLE_LIMIT} characters`);
	if (body.length > BODY_LIMIT) return refuse("invalid", `the body must be at most ${BODY_LIMIT} characters`);

	const dir = await mkdtemp(join(tmpdir(), "sf-submit-"));
	try {
		const bundle = join(dir, "work.bundle");
		const exported = await context.exportBundle(bundle);
		if (exported === "empty") return refuse("empty", "there are no commits since the task's base");
		if (exported === "too_large") return refuse("too_large", "the work is too large to submit");
		if (exported === "failed") return refuse("bundle", "the sandbox's commits could not be bundled");
		const incoming = await clone.fetchBundle(bundle, `refs/sf/incoming/${task.taskId}`).catch(() => undefined);
		if (incoming === undefined) return refuse("bundle", "the sandbox's bundle could not be read");
		if (!(await clone.isAncestor(task.base, incoming))) return refuse("not_on_base", "the work does not build on the task's base commit");

		const range = `${task.base}..${incoming}`;
		const foreign = foreignCommits(parseCommits(await clone.run(["log", `--format=${COMMIT_FORMAT}`, range])));
		if (foreign.length > 0) return refuse("author", `commits not authored and committed as ${FACTORY_BOT.name}: ${foreign.join(", ")}`);

		let isProtected: (path: string) => boolean = () => false;
		const codeowners = await clone.show(task.base, ".github/CODEOWNERS");
		if (codeowners !== undefined) {
			try {
				isProtected = protectedCore(codeowners);
			} catch (error) {
				if (error instanceof CodeownersError) return refuse("codeowners", "the base commit's CODEOWNERS can't be read exactly");
				throw error;
			}
		}
		const paths = (await clone.run(["diff", "--name-only", "-z", "--no-renames", task.base, incoming])).split("\0").filter(Boolean);
		const outside = paths.filter(path => !writesAllowed(task.kind, [path], isProtected));
		if (outside.length > 0) return refuse("writes", `a ${task.kind.name} task may not change: ${outside.join(", ")}`);

		const head = await rewriteLockfiles(context, incoming, paths.filter(isLockfile), dir);
		const finalRange = `${task.base}..${head}`;
		const metadata = await clone.run(["log", "--format=%an <%ae>%n%cn <%ce>%n%B", finalRange]);
		if (!(await context.scanner.commits(clone.dir, finalRange))) return refuse("secret", "the scanner found a secret or personal data in the commits");
		if (!(await context.scanner.text(metadata))) return refuse("secret", "the scanner found a secret or personal data in the commit messages or identities");
		if (!(await context.scanner.text(`${title}\n\n${body}`))) return refuse("secret", "the scanner found a secret or personal data in the pull request's title or body");

		const branch = taskBranch(task.taskId);
		const published = await clone.fetchBranch(branch, `refs/sf/remote/${task.taskId}`);
		if (published !== undefined && !(await clone.isAncestor(published, head))) {
			return refuse("not_fast_forward", `the work does not fast-forward ${branch}: build on the branch as last submitted, with any commit the control plane added (refs/sf/published)`);
		}
		await context.publisher.push(clone, head, branch);
		// The commit the control plane added must reach the sandbox before anything else can fail.
		const workspace = head === incoming ? "unchanged" : await handBack(context, incoming, head, dir);
		const pullRequest = await context.publisher.pullRequest(branch, title, body);
		const commits = Number((await clone.run(["rev-list", "--count", range])).trim());
		const lockfileRewritten = head !== incoming;
		record("change.submitted", { branch, commit: head, commits, paths: paths.length, lockfile_rewritten: lockfileRewritten, workspace, pull_request: pullRequest });
		return { ok: true, pullRequest, commit: head, lockfileRewritten, workspace };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * Rewrites every lockfile that names the gateway, in one commit on top of `incoming`,
 * made with git's plumbing in the bare clone and its own index, so nothing is checked
 * out. Returns the commit to push.
 */
async function rewriteLockfiles(context: SubmitContext, incoming: string, lockfiles: readonly string[], dir: string): Promise<string> {
	const { clone } = context;
	const changed: { path: string; mode: string; blob: string }[] = [];
	for (const path of lockfiles) {
		const text = await clone.show(incoming, path);
		const rewritten = text === undefined ? undefined : rewriteLockfile(text);
		if (rewritten === undefined) continue;
		const mode = (await clone.run(["ls-tree", incoming, "--", path])).split(/\s/)[0] ?? "100644";
		const blob = (await clone.run(["hash-object", "-w", "--stdin"], { stdin: rewritten })).trim();
		changed.push({ path, mode, blob });
	}
	if (changed.length === 0) return incoming;
	const env = {
		GIT_INDEX_FILE: join(dir, "index"),
		GIT_AUTHOR_NAME: FACTORY_BOT.name,
		GIT_AUTHOR_EMAIL: FACTORY_BOT.email,
		GIT_COMMITTER_NAME: FACTORY_BOT.name,
		GIT_COMMITTER_EMAIL: FACTORY_BOT.email,
	};
	await clone.run(["read-tree", incoming], { env });
	for (const { path, mode, blob } of changed) await clone.run(["update-index", "--cacheinfo", `${mode},${blob},${path}`], { env });
	const tree = (await clone.run(["write-tree"], { env })).trim();
	return (await clone.run(["commit-tree", tree, "-p", incoming, "-F", "-"], { env, stdin: LOCKFILE_MESSAGE })).trim();
}

/** Hands `head`, the control plane's commit on top of the sandbox's `incoming`, back to the sandbox. */
async function handBack(context: SubmitContext, incoming: string, head: string, dir: string): Promise<HandBackResult> {
	const ref = `refs/sf/published/${context.task.taskId}`;
	const file = join(dir, "published.bundle");
	await context.clone.run(["update-ref", ref, head]);
	await context.clone.run(["bundle", "create", "--quiet", file, ref, `^${incoming}`]);
	return context.handBack(file, ref, incoming);
}
