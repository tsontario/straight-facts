import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORCHESTRATOR_LOCK, OrchestratorLocked, lockOrchestrator, orchestratorHolder } from "./lock";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sf-lock-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const ROOT = join(import.meta.dir, "../..");

/** Runs a command of the repository's with `dir` as the state directory; returns its exit code and error output. */
function run(...args: string[]): { readonly code: number; readonly stderr: string } {
	// A command that didn't refuse would run on; the timeout ends it, and the test fails on its exit code.
	const result = Bun.spawnSync(["bun", ...args], { cwd: ROOT, env: { ...process.env, STRAIGHT_FACTS_STATE: dir }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
	return { code: result.exitCode, stderr: result.stderr.toString() };
}

test("lets one orchestrator hold the lock at a time, and frees it on release", () => {
	const path = join(dir, ORCHESTRATOR_LOCK);
	const release = lockOrchestrator(dir);
	expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
	expect(orchestratorHolder(dir)).toBe(process.pid);
	const second = (() => {
		try {
			lockOrchestrator(dir);
		} catch (error) {
			return error;
		}
	})();
	expect(second).toBeInstanceOf(OrchestratorLocked);
	const refusal = `an orchestrator, process ${process.pid}, holds ${path}; if no orchestrator is running, another process has taken its process id: remove that file`;
	expect((second as Error).message).toBe(refusal);
	expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
	release();
	expect(readdirSync(dir)).toEqual([]);
	expect(orchestratorHolder(dir)).toBeUndefined();
});

test("takes a lock left by an orchestrator that no longer runs", () => {
	// A process that has exited: its id is free.
	const gone = Bun.spawnSync(["true"]).pid;
	writeFileSync(join(dir, ORCHESTRATOR_LOCK), `${gone}\n`);
	expect(orchestratorHolder(dir)).toBeUndefined();
	const release = lockOrchestrator(dir);
	expect(orchestratorHolder(dir)).toBe(process.pid);
	release();
});

test("a second orchestrator and approvals watch each refuse to start while an orchestrator runs", () => {
	const release = lockOrchestrator(dir);
	try {
		const path = join(dir, ORCHESTRATOR_LOCK);
		// The second refuses before it reads anything else, the keychain included.
		expect(run("src/orchestrator/cli.ts", "start")).toEqual({
			code: 1,
			stderr: `start: an orchestrator, process ${process.pid}, holds ${path}; if no orchestrator is running, another process has taken its process id: remove that file\n`,
		});
		expect(run("src/approvals/cli.ts", "watch")).toEqual({
			code: 1,
			stderr: `approvals: an orchestrator, process ${process.pid}, holds ${path} and runs the approvals pass itself; don't run watch beside it\n`,
		});
		// Following a task needs one running; with none, nothing is recorded.
		release();
		const followed = run("src/orchestrator/cli.ts", "record", "no-such-file.toml", "--by", "@approver", "--follow");
		expect(followed.code).toBe(1);
		expect(followed.stderr).toStartWith("record: no orchestrator is running, so --follow would wait forever;");
		expect(readdirSync(dir)).toEqual([]);
	} finally {
		release();
	}
});

test("approvals watch stops before its next pass once an orchestrator has started", async () => {
	// No App configuration: each pass fails at once, which the watcher reports and goes on from.
	const config = join(dir, "config");
	const watch = Bun.spawn(["bun", "src/approvals/cli.ts", "watch", "--every", "5"], {
		cwd: ROOT,
		env: { ...process.env, STRAIGHT_FACTS_STATE: dir, STRAIGHT_FACTS_CONFIG: config },
		stdout: "pipe",
		stderr: "pipe",
	});
	const reader = watch.stderr.getReader();
	let said = "";
	try {
		// Its first pass is over once it has reported it.
		while (!said.includes("approvals: ")) {
			const { value, done } = await reader.read();
			if (done) break;
			said += new TextDecoder().decode(value);
		}
		const release = lockOrchestrator(dir);
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				said += new TextDecoder().decode(value);
			}
			expect(await watch.exited).toBe(1);
			expect(said).toEndWith(`approvals: an orchestrator, process ${process.pid}, holds ${join(dir, ORCHESTRATOR_LOCK)} and runs the approvals pass itself; don't run watch beside it\n`);
		} finally {
			release();
		}
	} finally {
		watch.kill();
	}
}, 30_000);
