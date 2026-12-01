import { dockerClientEnv } from "../sandbox/sandbox";
import { isRecord } from "../util/guards";
import { HostToolError, type HostTool } from "../launcher/host-tool";
import { readCapped } from "./stream";
import { submitWork, taskBranch, type ExportResult, type HandBackResult, type SubmitContext } from "./submit";
import { updateFromMain, type DeliveryResult, type UpdateContext } from "./update";

/**
 * The `submit_work` host tool: how an agent hands its work to the control plane
 * (decision 0002 §5); and `update_from_main`, how it gets the latest `main` and its task
 * branch (decision 0003 §3). Their arguments come from the model and are checked here;
 * the work itself is checked by `submitWork`. git runs in the sandbox, through
 * `docker exec`, and never on the host's copy of the workspace.
 */

/** A bundle larger than this is refused, so a session can't fill the host's disk. */
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
/**
 * Any process in the sandbox can write into an exec'd process's output, so the control
 * plane reads no more of it than it needs, and waits no longer than this.
 */
const MAX_MESSAGE_BYTES = 64 * 1024;
const EXPORT_TIMEOUT_MS = 10 * 60_000;
const HAND_BACK_TIMEOUT_MS = 2 * 60_000;
/** A first delivery carries everything `main` gained since the task's base. */
const DELIVERY_TIMEOUT_MS = 10 * 60_000;

/** git in the sandbox's workspace, with the workspace's hooks and fsmonitor off. */
const WORKSPACE_GIT = ["git", "-C", "/workspace", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * Run in the sandbox with the bundle on stdin, the bundle's ref as $1 and the sandbox's
 * submitted HEAD as $2: fetches the ref to refs/sf/published, then fast-forwards the
 * branch to it if HEAD hasn't moved. Prints how far it got.
 */
const HAND_BACK = `set -e
cat > /tmp/sf-published.bundle
${WORKSPACE_GIT.join(" ")} fetch --quiet --no-tags /tmp/sf-published.bundle "+$1:refs/sf/published"
rm -f /tmp/sf-published.bundle
if [ "$(${WORKSPACE_GIT.join(" ")} rev-parse HEAD)" = "$2" ] && ${WORKSPACE_GIT.join(" ")} merge --ff-only --quiet refs/sf/published; then echo fast_forwarded; else echo fetched; fi
`;

/**
 * The delivery script, for git run as `git`: in the sandbox, `WORKSPACE_GIT`; its tests run
 * it against a repository of their own. Run with a bundle on stdin, or nothing when the
 * sandbox already has every commit; the prefix of the bundle's refs as $1, main's commit as
 * $2, and the task branch's as $3, or empty if there is none. It fetches the bundle, then
 * points refs/sf/main and refs/sf/published at the commits. If the workspace lacks a commit
 * the bundle requires, or one of those two, which an earlier delivery gave it, it says so,
 * so the control plane can send everything from the base. Nothing is checked out. Prints how
 * far it got.
 */
export function deliverScript(git: readonly string[] = WORKSPACE_GIT): string {
	const run = git.map(arg => `'${arg}'`).join(" ");
	return `set -e
bundle=$(mktemp)
trap 'rm -f "$bundle"' EXIT
cat > "$bundle"
if [ -s "$bundle" ]; then
	if ! ${run} bundle verify --quiet "$bundle" > /dev/null 2>&1; then echo lacking; exit 0; fi
	${run} fetch --quiet --no-tags "$bundle" "+$1/*:refs/sf/*"
fi
for commit in "$2" "$3"; do
	if [ -n "$commit" ] && ! ${run} cat-file -e "$commit^{commit}" 2> /dev/null; then echo lacking; exit 0; fi
done
${run} update-ref --no-deref refs/sf/main "$2"
if [ -n "$3" ]; then
	${run} update-ref --no-deref refs/sf/published "$3"
	if ! ${run} merge-base --is-ancestor refs/sf/published HEAD; then echo branch_moved; exit 0; fi
fi
echo delivered
`;
}

/**
 * Runs a task's submissions, deliveries and catch-ups one at a time. Each fetches into the
 * task's refs and moves the sandbox's or the task branch; once started, each runs to its
 * end, cancelled or not: stopping a submission midway could leave the branch pushed
 * without its pull request. Work whose `signal` was aborted before its turn came, its
 * caller gone, is skipped: it rejects with a `HostToolError` and does nothing.
 */
export type TaskQueue = <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

export function taskQueue(): TaskQueue {
	let previous: Promise<unknown> = Promise.resolve();
	return (work, signal) => {
		const run = previous.then(() => {
			if (signal?.aborted) throw new HostToolError("Cancelled before it started: nothing was done.");
			return work();
		});
		previous = run.catch(() => {});
		return run;
	};
}

export function submitWorkTool(context: Omit<SubmitContext, "exportBundle" | "handBack">, queue: TaskQueue): HostTool {
	const { taskId, base } = context.task;
	const sandbox: Pick<SubmitContext, "exportBundle" | "handBack"> = {
		exportBundle: file => exportFromSandbox(taskId, base, file),
		handBack: (file, ref, head) => handBackToSandbox(taskId, file, ref, head),
	};
	return {
		name: "submit_work",
		label: "Submit work",
		description:
			"Submit the commits on this task's branch for review. The control plane checks them, pushes them to the task's branch, and opens or updates its pull request. Commit your work first. The title is one line; the body says what changed and why.",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string", description: "The pull request's title: one line, at most 200 characters. It may not name a lane criterion or a decision step, as `lane-0003, criterion 2` or `decision 0005 step 4`: the control plane links the work to what the task serves." },
				body: { type: "string", description: "The pull request's body: what changed and why." },
			},
			required: ["title", "body"],
			additionalProperties: false,
		},
		async run(args, signal) {
			if (!isRecord(args) || typeof args.title !== "string" || typeof args.body !== "string") throw new HostToolError("submit_work takes a title and a body, both strings");
			const submission = { title: args.title, body: args.body };
			const outcome = await queue(() => submitWork({ ...context, ...sandbox }, submission), signal);
			if (!outcome.ok) throw new HostToolError(`Not submitted (${outcome.code}): ${outcome.detail}`);
			const added = `The control plane added ${outcome.commit} on top of your work, dropping the gateway's tarball URLs from the lockfile`;
			const workspace = {
				unchanged: "",
				fast_forwarded: ` ${added}; your branch now includes it.`,
				fetched: ` ${added}; it is at refs/sf/published in your workspace. Merge it, with \`git merge refs/sf/published\`, before you submit again, or your next submission won't fast-forward the branch.`,
				failed: ` ${added}, but couldn't add it to your workspace, so your next submission won't fast-forward the branch.`,
			}[outcome.workspace];
			const behind = outcome.behindMain
				? " Your work is behind main, and the pull request can't merge until it contains it: call update_from_main, merge main, and submit again."
				: "";
			return `Submitted ${outcome.commit}: ${outcome.pullRequest}.${workspace}${behind}`;
		},
	};
}

export function updateFromMainTool(context: Omit<UpdateContext, "deliver">, queue: TaskQueue): HostTool {
	const { taskId } = context.task;
	const deliver: UpdateContext["deliver"] = (file, prefix, main, branch) => deliverToSandbox(taskId, file, prefix, main, branch);
	return {
		name: "update_from_main",
		label: "Update from main",
		description:
			"Get the latest main into your workspace, at refs/sf/main, and this task's branch as last submitted, at refs/sf/published. Nothing is checked out: merge them yourself, commit, and submit again. Takes no arguments.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async run(args, signal) {
			if (args !== undefined && !(isRecord(args) && Object.keys(args).length === 0)) throw new HostToolError("update_from_main takes no arguments");
			const outcome = await queue(() => updateFromMain({ ...context, deliver }), signal);
			if (!outcome.ok) throw new HostToolError(`Not updated (${outcome.code}): ${outcome.detail}`);
			const where = `main is at ${outcome.main}, now at refs/sf/main in your workspace`;
			const branch = outcome.branch === undefined ? "; this task's branch hasn't been pushed yet" : `; ${taskBranch(taskId)} is at ${outcome.branch}, now at refs/sf/published`;
			const next = outcome.branchMoved
				? "The branch has commits your work lacks: merge it first, with `git merge refs/sf/published`. Then merge main, with `git merge refs/sf/main`,"
				: "Merge main, with `git merge refs/sf/main`,";
			return `${where}${branch}. Nothing was checked out. ${next} resolve any conflicts, commit, and call submit_work.`;
		},
	};
}

/** Writes the sandbox's commits since `base` to `file` as a git bundle, copied out of the sandbox. */
export async function exportFromSandbox(taskId: string, base: string, file: string): Promise<ExportResult> {
	const proc = Bun.spawn(["docker", "exec", `sf-sandbox-${taskId}`, ...WORKSPACE_GIT, "bundle", "create", "--quiet", "-", `${base}..HEAD`], {
		stdout: "pipe",
		stderr: "pipe",
		env: dockerClientEnv(),
		timeout: EXPORT_TIMEOUT_MS,
	});
	const stderr = readCapped(proc.stderr, MAX_MESSAGE_BYTES, () => proc.kill());
	const writer = Bun.file(file).writer();
	let size = 0;
	for await (const chunk of proc.stdout) {
		size += chunk.byteLength;
		if (size > MAX_BUNDLE_BYTES) {
			proc.kill();
			await writer.end();
			return "too_large";
		}
		writer.write(chunk);
	}
	await writer.end();
	const code = await proc.exited;
	if (code === 0) return "ok";
	return /empty bundle/.test((await stderr) ?? "") ? "empty" : "failed";
}

/** Gives the sandbox the bundle at `file`, whose one ref is `ref`; see `HAND_BACK`. */
export async function handBackToSandbox(taskId: string, file: string, ref: string, head: string): Promise<HandBackResult> {
	const proc = Bun.spawn(["docker", "exec", "-i", `sf-sandbox-${taskId}`, "sh", "-c", HAND_BACK, "sh", ref, head], {
		stdin: Bun.file(file),
		stdout: "pipe",
		stderr: "ignore",
		env: dockerClientEnv(),
		timeout: HAND_BACK_TIMEOUT_MS,
	});
	const stdout = await readCapped(proc.stdout, MAX_MESSAGE_BYTES, () => proc.kill());
	if ((await proc.exited) !== 0) return "failed";
	const result = stdout?.trim();
	return result === "fast_forwarded" || result === "fetched" ? result : "failed";
}

/** Gives the sandbox the bundle at `file`, if there is one, and moves its refs; see `deliverScript`. */
export async function deliverToSandbox(taskId: string, file: string | undefined, prefix: string, main: string, branch: string | undefined): Promise<DeliveryResult> {
	const proc = Bun.spawn(["docker", "exec", "-i", `sf-sandbox-${taskId}`, "sh", "-c", deliverScript(), "sh", prefix, main, branch ?? ""], {
		stdin: file === undefined ? "ignore" : Bun.file(file),
		stdout: "pipe",
		stderr: "ignore",
		env: dockerClientEnv(),
		timeout: DELIVERY_TIMEOUT_MS,
	});
	const stdout = await readCapped(proc.stdout, MAX_MESSAGE_BYTES, () => proc.kill());
	if ((await proc.exited) !== 0) return "failed";
	const result = stdout?.trim();
	return result === "delivered" || result === "branch_moved" || result === "lacking" ? result : "failed";
}
