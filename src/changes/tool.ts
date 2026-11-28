import { dockerClientEnv } from "../sandbox/sandbox";
import { isRecord } from "../util/guards";
import { HostToolError, type HostTool } from "../launcher/rpc";
import { submitWork, type ExportResult, type SubmitContext } from "./submit";

/**
 * The `submit_work` host tool: how an agent hands its work to the control plane
 * (decision 0002 §5). Its arguments come from the model and are checked here; the work
 * itself is checked by `submitWork`.
 */

/** A bundle larger than this is refused, so a session can't fill the host's disk. */
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;

export function submitWorkTool(context: Omit<SubmitContext, "exportBundle">): HostTool {
	let previous: Promise<unknown> = Promise.resolve();
	const exportBundle = (file: string): Promise<ExportResult> => exportFromSandbox(context.task.taskId, context.task.base, file);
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
			const run = previous.then(() => submitWork({ ...context, exportBundle }, submission));
			previous = run.catch(() => {});
			const outcome = await run;
			if (!outcome.ok) throw new HostToolError(`Not submitted (${outcome.code}): ${outcome.detail}`);
			return `Submitted ${outcome.commit}${outcome.lockfileRewritten ? ", with the lockfile pointed at the public npm registry" : ""}: ${outcome.pullRequest}`;
		},
	};
}

/**
 * Writes the sandbox's commits since `base` to `file` as a git bundle. git runs inside the
 * sandbox, never on the host, with hooks and fsmonitor off; its output is copied out.
 */
export async function exportFromSandbox(taskId: string, base: string, file: string): Promise<ExportResult> {
	const proc = Bun.spawn(
		["docker", "exec", `sf-sandbox-${taskId}`, "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", "/workspace", "bundle", "create", "--quiet", "-", `${base}..HEAD`],
		{ stdout: "pipe", stderr: "pipe", env: dockerClientEnv() },
	);
	const stderr = new Response(proc.stderr).text();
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
	return /empty bundle/.test(await stderr) ? "empty" : "failed";
}
