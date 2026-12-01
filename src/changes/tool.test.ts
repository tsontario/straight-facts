import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import { HostToolError } from "../launcher/host-tool";
import type { TaskKind } from "../tasks/taxonomy";
import { ControlClone } from "./clone";
import { readCapped } from "./stream";
import { submitWorkTool, taskQueue, updateFromMainTool } from "./tool";

let root: string;
let log: EventLog;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-tool-test-"));
	log = EventLog.open(join(root, "events.sqlite"));
});

afterEach(() => {
	log.close();
	rmSync(root, { recursive: true, force: true });
});

const unused = (): never => {
	throw new Error("not reached by a malformed call");
};

test("refuses arguments that aren't a title and a body, both strings, before the work is looked at", async () => {
	const kind: TaskKind = {
		name: "feature",
		produces: "code-change",
		gates: [],
		network: { name: "none", hosts: [], methods: [], readOnly: [] },
		verifierNetwork: { name: "package-registries", hosts: [], methods: [], readOnly: ["registry.npmjs.org"] },
		writes: ["**"],
	};
	const clone = await ControlClone.open(join(root, "clone.git"), join(root, "remote.git"));
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base: "a".repeat(40), kind, serves: [] };
	const tool = submitWorkTool({ log, approvers: new Set(), task, clone, publisher: { push: unused, pullRequest: unused, endedPullRequest: unused }, scanner: { commits: unused, text: unused } }, taskQueue());
	for (const args of [undefined, null, "a title", { title: "t" }, { title: 1, body: "b" }, { title: "t", body: ["b"] }]) {
		const error = await tool.run(args, new AbortController().signal).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HostToolError);
		expect((error as Error).message).toBe("submit_work takes a title and a body, both strings");
	}
	expect([...log.read()]).toEqual([]);
});

test("update_from_main refuses any argument, before anything is fetched", async () => {
	const clone = await ControlClone.open(join(root, "clone.git"), join(root, "remote.git"));
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base: "a".repeat(40) };
	const tool = updateFromMainTool({ log, approvers: new Set(), task, clone }, taskQueue());
	for (const args of [null, "main", [], { branch: "main" }]) {
		const error = await tool.run(args, new AbortController().signal).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HostToolError);
		expect((error as Error).message).toBe("update_from_main takes no arguments");
	}
	expect([...log.read()]).toEqual([]);
});

test("runs a task's submissions and deliveries one at a time, the next even if an earlier one failed", async () => {
	const queue = taskQueue();
	const order: string[] = [];
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const submitting = queue(async () => {
		order.push("submit started");
		started.resolve();
		await gate.promise;
		order.push("submit ended");
		throw new Error("submit");
	}).catch((error: Error) => error.message);
	const updating = queue(async () => {
		order.push("update started");
		return "update";
	});
	// The delivery waits while the submission is held.
	await started.promise;
	expect(order).toEqual(["submit started"]);
	gate.resolve();
	expect([await submitting, await updating]).toEqual(["submit", "update"]);
	expect(order).toEqual(["submit started", "submit ended", "update started"]);
});

test("skips queued work whose caller went before its turn came, and runs started work to its end", async () => {
	const queue = taskQueue();
	const order: string[] = [];
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const running = new AbortController();
	const first = queue(async () => {
		order.push("first started");
		started.resolve();
		await gate.promise;
		order.push("first ended");
		return "first";
	}, running.signal);
	const gone = new AbortController();
	const skipped = queue(async () => {
		order.push("skipped ran");
		return "skipped";
	}, gone.signal).catch((error: unknown) => error);
	const kept = queue(async () => {
		order.push("kept ran");
		return "kept";
	}, new AbortController().signal);
	await started.promise;
	// Both callers go: the started work runs on, the waiting one never starts.
	running.abort();
	gone.abort();
	gate.resolve();
	expect(await first).toBe("first");
	const error = await skipped;
	expect(error).toBeInstanceOf(HostToolError);
	expect((error as Error).message).toBe("Cancelled before it started: nothing was done.");
	expect(await kept).toBe("kept");
	expect(order).toEqual(["first started", "first ended", "kept ran"]);
});

test("submit_work and update_from_main skip a call whose caller went while it waited in the task's queue", async () => {
	const kind: TaskKind = {
		name: "feature",
		produces: "code-change",
		gates: [],
		network: { name: "none", hosts: [], methods: [], readOnly: [] },
		verifierNetwork: { name: "package-registries", hosts: [], methods: [], readOnly: ["registry.npmjs.org"] },
		writes: ["**"],
	};
	const clone = await ControlClone.open(join(root, "clone.git"), join(root, "remote.git"));
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base: "a".repeat(40), kind, serves: [] };
	const queue = taskQueue();
	const gate = Promise.withResolvers<void>();
	const holding = queue(() => gate.promise);
	const submit = submitWorkTool({ log, approvers: new Set(), task, clone, publisher: { push: unused, pullRequest: unused, endedPullRequest: unused }, scanner: { commits: unused, text: unused } }, queue);
	const update = updateFromMainTool({ log, approvers: new Set(), task, clone }, queue);
	const calls = [submit.run({ title: "t", body: "b" }, AbortSignal.abort()), update.run({}, AbortSignal.abort())].map(call => call.catch((error: unknown) => error));
	gate.resolve();
	await holding;
	for (const error of await Promise.all(calls)) {
		expect(error).toBeInstanceOf(HostToolError);
		expect((error as Error).message).toBe("Cancelled before it started: nothing was done.");
	}
	// Neither looked at the work or the clone: nothing was recorded.
	expect([...log.read()]).toEqual([]);
});

test("reads a sandbox's output only up to its cap, and stops the process past it", async () => {
	const stream = (...chunks: string[]) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			},
		});
	let stopped = 0;
	const stop = (): void => {
		stopped += 1;
	};
	expect(await readCapped(stream("fetched", "\n"), 8, stop)).toBe("fetched\n");
	expect(await readCapped(stream("fetched", "\n!"), 8, stop)).toBeUndefined();
	expect(stopped).toBe(1);
});
