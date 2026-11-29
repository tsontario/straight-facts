import { dockerClientEnv } from "../sandbox/sandbox";
import { isRecord } from "../util/guards";
import { HostToolError, type HostTool } from "../launcher/rpc";
import { submitWork, type ExportResult, type HandBackResult, type SubmitContext } from "./submit";

/**
 * The `submit_work` host tool: how an agent hands its work to the control plane
 * (decision 0002 §5). Its arguments come from the model and are checked here; the work
 * itself is checked by `submitWork`. git runs in the sandbox, through `docker exec`, and
 * never on the host's copy of the workspace.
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

export function submitWorkTool(context: Omit<SubmitContext, "exportBundle" | "handBack">): HostTool {
	const { taskId, base } = context.task;
	let previous: Promise<unknown> = Promise.resolve();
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
				title: { type: "string", description: "The pull request's title: one line, at most 200 characters." },
				body: { type: "string", description: "The pull request's body: what changed and why." },
			},
			required: ["title", "body"],
			additionalProperties: false,
		},
		async run(args) {
			if (!isRecord(args) || typeof args.title !== "string" || typeof args.body !== "string") throw new HostToolError("submit_work takes a title and a body, both strings");
			const submission = { title: args.title, body: args.body };
			// One submission at a time per task: each moves the task's branch. Once started, a
			// submission runs to its end, cancelled or not: stopping it midway could leave the
			// branch pushed without its pull request.
			const run = previous.then(() => submitWork({ ...context, ...sandbox }, submission));
			previous = run.catch(() => {});
			const outcome = await run;
			if (!outcome.ok) throw new HostToolError(`Not submitted (${outcome.code}): ${outcome.detail}`);
			const added = `The control plane added ${outcome.commit} on top of your work, pointing the lockfile at the public npm registry`;
			const workspace = {
				unchanged: "",
				fast_forwarded: ` ${added}; your branch now includes it.`,
				fetched: ` ${added}; it is at refs/sf/published in your workspace. Merge it, with \`git merge refs/sf/published\`, before you submit again, or your next submission won't fast-forward the branch.`,
				failed: ` ${added}, but couldn't add it to your workspace, so your next submission won't fast-forward the branch.`,
			}[outcome.workspace];
			return `Submitted ${outcome.commit}: ${outcome.pullRequest}.${workspace}`;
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

/**
 * Reads `stream` as text, or, if it runs past `limit` bytes, stops reading, calls
 * `overflow`, and gives undefined.
 */
export async function readCapped(stream: ReadableStream<Uint8Array>, limit: number, overflow: () => void): Promise<string | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			overflow();
			await reader.cancel();
			return undefined;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}
