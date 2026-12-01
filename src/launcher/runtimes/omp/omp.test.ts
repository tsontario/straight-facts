import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeError, type SandboxStdin } from "../runtime";
import { omp } from "./omp";

/** A sandbox's streams, with what the session writes recorded and `emit` writing omp's frames. */
function fakeSandbox() {
	const sent: unknown[] = [];
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const out = writable.getWriter();
	let ended = false;
	const stdin: SandboxStdin = {
		write: data => {
			for (const line of data.split("\n").filter(Boolean)) sent.push(JSON.parse(line));
		},
		end: () => {
			ended = true;
		},
	};
	const emit = async (frame: unknown): Promise<void> => {
		await out.write(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
		await Bun.sleep(0);
		await Bun.sleep(0);
	};
	return { streams: { stdin, stdout: readable }, sent, emit, finish: () => out.close(), ended: () => ended };
}

test("runs omp's session script in a doer's sandbox, with the model as omp names it", () => {
	expect(omp.name).toBe("omp");
	expect(omp.command("claude-test-1", "doer")).toEqual(["sf-session", "--model", "anthropic/claude-test-1"]);
});

test("runs a verifier's session with omp's file tools only, no instruction files from the workspace, and omp's goal tool off", () => {
	const command = omp.command("claude-test-1", "verifier");
	expect(command).toEqual([
		"sh",
		"-c",
		`printf 'goal:\\n  enabled: false\\n' > /tmp/sf-verifier.yml && exec sf-session "$@"`,
		"sf-session",
		"--model",
		"anthropic/claude-test-1",
		"--tools",
		"read,grep,glob,edit,write",
		"--no-context-files",
		"--no-rules",
		"--no-skills",
		"--config",
		"/tmp/sf-verifier.yml",
		"--cwd",
		"/srv",
	]);
});

test("the verifier's script writes the config omp reads, and hands the session script its arguments unchanged", () => {
	const [, , script = ""] = omp.command("claude-test-1", "verifier");
	const dir = mkdtempSync(join(tmpdir(), "sf-omp-"));
	try {
		// A stand-in session script on the PATH prints the arguments it was given, one a line.
		writeFileSync(join(dir, "sf-session"), `#!/bin/sh\nfor arg in "$@"; do echo "$arg"; done\n`, { mode: 0o755 });
		const local = script.replaceAll("/tmp/sf-verifier.yml", join(dir, "config.yml"));
		const result = Bun.spawnSync(["sh", "-c", local, "sf-session", "--model", "a b", "--no-rules"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` } });
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toBe("--model\na b\n--no-rules\n");
		expect(readFileSync(join(dir, "config.yml"), "utf8")).toBe("goal:\n  enabled: false\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("drives the session over the sandbox's stdin and stdout, and gives the agent the host tools through set_host_tools", async () => {
	const sandbox = fakeSandbox();
	const session = omp.start(sandbox.streams);
	await sandbox.emit({ type: "ready", protocolVersion: 1 });
	expect(await session.ready()).toMatchObject({ type: "ready" });
	const tool = { name: "submit_work", label: "Submit work", description: "d", parameters: { type: "object" }, run: async () => "ok" };
	const registering = session.setHostTools([tool]);
	expect(sandbox.sent).toEqual([{ id: "sf-1", type: "set_host_tools", tools: [{ name: "submit_work", label: "Submit work", description: "d", parameters: { type: "object" }, loadMode: "essential" }] }]);
	await sandbox.emit({ type: "response", id: "sf-1", command: "set_host_tools", success: true });
	await registering;
	const closing = session.close();
	expect(sandbox.ended()).toBe(true);
	await sandbox.finish();
	await closing;
});

test("fails a session whose output ends before omp is ready with a RuntimeError, which the launcher reads as omp exiting by itself", async () => {
	const sandbox = fakeSandbox();
	const session = omp.start(sandbox.streams);
	await sandbox.finish();
	const error = await session.ready().catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(RuntimeError);
	expect((error as Error).message).toBe("omp ended its output");
});
