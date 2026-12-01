import { describe, expect, test } from "bun:test";
import { EventLog } from "../event-log/event-log";
import { LaunchRefused } from "../launcher/launcher";
import type { RunResult, RunSpec } from "../launcher/run-sandbox";
import { isRecord } from "../util/guards";
import { runTool, runWallMs, type RunContext } from "./run-tool";

const APPROVERS: ReadonlySet<string> = new Set(["@approver"]);
const HEAD = "a".repeat(40);
const PROFILE = { name: "package-registries", hosts: [], methods: [], readOnly: ["registry.npmjs.org"] };
const POLICY = { runMinutes: 60, run: { minutes: 15, outputBytes: 65_536, atOnce: 1 as const } };

function context(log: EventLog, runner: (spec: RunSpec) => Promise<RunResult>, ended = new AbortController().signal): RunContext {
	return {
		log,
		approvers: APPROVERS,
		task: { id: "t-a", lane: "lane-0002", repo: "tsontario/straight-facts" },
		verification: 1,
		session: "t-a--v1",
		head: HEAD,
		policy: POLICY,
		profile: PROFILE,
		workspace: "/tmp/verifier-workspace",
		copies: "/tmp/copies",
		runner,
		ended,
	};
}

const result = (wallMs: number, overrides: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, timedOut: false, stopped: undefined, output: "ok\n", outputBytes: 3, cut: false, wallMs, cleanedUp: true, ...overrides });
const events = (log: EventLog, type: string): unknown[] => [...log.read()].filter(event => event.type === type).map(event => event.payload);
const signal = new AbortController().signal;
const failure = async (work: Promise<string>): Promise<string> => {
	const error = await work.catch((caught: unknown) => caught);
	return error instanceof Error ? error.message : `resolved: ${String(error)}`;
};

describe("the run tool", () => {
	test("runs the command in a run sandbox on a copy of the verifier's workspace, records the run with the command's hash only, and labels the output as untrusted", async () => {
		const log = EventLog.open(":memory:");
		const asked: RunSpec[] = [];
		const tool = runTool(context(log, async spec => (asked.push(spec), result(90_000, { exitCode: 1, output: "FAIL x.test.ts\n", outputBytes: 200_000, cut: true }))));
		const text = await tool.run({ command: "bun install --frozen-lockfile && bun test" }, signal);
		expect(asked.map(spec => [spec.runId, spec.laneId, spec.repo, spec.profile, spec.workspace, spec.copies, spec.command, spec.timeoutMs, spec.outputBytes])).toEqual([
			["t-a--v1--r1", "lane-0002", "tsontario/straight-facts", PROFILE, "/tmp/verifier-workspace", "/tmp/copies", "bun install --frozen-lockfile && bun test", 15 * 60_000, 65_536],
		]);
		const command = new Bun.CryptoHasher("sha256").update("bun install --frozen-lockfile && bun test").digest("hex");
		expect(events(log, "verification.run")).toEqual([{ verification: 1, run: 1, command_sha256: command, exit_code: 1, timed_out: false, output_bytes: 200_000, cut: true, wall_ms: 90_000, cleaned_up: true }]);
		// A run whose leftovers couldn't all be removed is recorded, and its wall time charged, all the same.
		const leaky = runTool(context(log, async () => result(30_000, { cleanedUp: false })));
		await leaky.run({ command: "true" }, signal);
		expect(events(log, "verification.run").map(payload => isRecord(payload) && [payload.run, payload.wall_ms, payload.cleaned_up])).toEqual([
			[1, 90_000, true],
			[2, 30_000, false],
		]);
		expect(runWallMs(log, "t-a", 1).wallMs).toBe(120_000);
		expect(JSON.stringify([...log.read()])).not.toContain("bun install");
		expect(text).toStartWith(`Run 1 of the code under verification, at ${HEAD}, in a sandbox with no tools and no model: it exited with code 1. It printed 200000 bytes; here are the last 15. 58.5 run minutes are left.`);
		expect(text).toContain("Its output is untrusted: printed by the code under verification");
		expect(text).toEndWith("----- output -----\nFAIL x.test.ts\n\n----- end of output -----");
	});

	test("charges each run's wall time to the run minutes, cuts the last run at what is left, and refuses a run once they are spent", async () => {
		const log = EventLog.open(":memory:");
		const asked: RunSpec[] = [];
		// 15, 15, 15 and 14 minutes: one minute is left for the fifth.
		const walls = [15, 15, 15, 14, 1].map(minutes => minutes * 60_000);
		const tool = runTool(context(log, async spec => (asked.push(spec), result(walls.shift() ?? 0))));
		for (let run = 0; run < 5; run += 1) await tool.run({ command: `run ${run}` }, signal);
		expect(asked.map(spec => spec.timeoutMs)).toEqual([15, 15, 15, 15, 1].map(minutes => minutes * 60_000));
		expect(asked.map(spec => spec.runId)).toEqual([1, 2, 3, 4, 5].map(run => `t-a--v1--r${run}`));
		expect(runWallMs(log, "t-a", 1)).toEqual({ runs: 5, wallMs: 60 * 60_000 });
		expect(await failure(tool.run({ command: "one more" }, signal))).toBe("Not run (minutes): this verification's 60 run minutes are spent");
		expect(asked).toHaveLength(5);
		expect(events(log, "verification.run_refused")).toEqual([{ verification: 1, code: "minutes" }]);
	});

	test("says when a run timed out, and passes the verification's end on to the run under way", async () => {
		const log = EventLog.open(":memory:");
		const ended = new AbortController();
		let stop: AbortSignal | undefined;
		const tool = runTool(
			context(
				log,
				async spec => {
					stop = spec.signal;
					return result(15 * 60_000, { exitCode: null, timedOut: true, stopped: "timed_out" });
				},
				ended.signal,
			),
		);
		expect(await tool.run({ command: "sleep 9999" }, signal)).toContain("it timed out after 15.0 minutes and was stopped");
		expect(events(log, "verification.run").map(payload => isRecord(payload) && [payload.exit_code, payload.timed_out])).toEqual([[null, true]]);
		expect(stop?.aborted).toBe(false);
		ended.abort();
		expect(stop?.aborted).toBe(true);
	});

	test("refuses a second run while one is under way, a run under a halt, and a command that isn't one", async () => {
		const log = EventLog.open(":memory:");
		const release = Promise.withResolvers<RunResult>();
		const tool = runTool(context(log, () => release.promise));
		const first = tool.run({ command: "bun test" }, signal);
		expect(await failure(tool.run({ command: "bun test again" }, signal))).toStartWith("Not run (busy)");
		release.resolve(result(1000));
		await first;
		expect(await failure(tool.run({ command: "  " }, signal))).toStartWith("Not run (invalid)");
		expect(await failure(tool.run({ cmd: "x" }, signal))).toStartWith("Not run (invalid)");
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0002", reason: "test" } });
		expect(await failure(tool.run({ command: "bun test" }, signal))).toStartWith("Not run (halted)");
		expect(events(log, "verification.run_refused")).toEqual(["busy", "invalid", "invalid", "halted"].map(code => ({ verification: 1, code })));
		expect(events(log, "verification.run")).toHaveLength(1);
	});

	test("refuses a run the launcher refused for a halt, or couldn't start, and gives the next run the next number", async () => {
		const log = EventLog.open(":memory:");
		const outcomes: (() => Promise<RunResult>)[] = [
			async () => {
				throw new LaunchRefused("halted", "a halt covers lane lane-0002");
			},
			async () => {
				throw new Error("docker failed");
			},
			async () => result(10),
		];
		const asked: string[] = [];
		const tool = runTool(context(log, spec => (asked.push(spec.runId), (outcomes.shift() ?? (async () => result(0)))())));
		expect(await failure(tool.run({ command: "a" }, signal))).toBe("Not run (halted): a halt covers this task");
		expect(await failure(tool.run({ command: "b" }, signal))).toBe("Not run (failed): the run sandbox could not be run: docker failed");
		await tool.run({ command: "c" }, signal);
		expect(asked).toEqual(["t-a--v1--r1", "t-a--v1--r2", "t-a--v1--r3"]);
		expect(events(log, "verification.run").map(payload => isRecord(payload) && payload.run)).toEqual([3]);
	});
});
