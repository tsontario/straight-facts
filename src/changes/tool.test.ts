import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../event-log/event-log";
import { HostToolError } from "../launcher/rpc";
import type { TaskKind } from "../tasks/taxonomy";
import { ControlClone } from "./clone";
import { readCapped } from "./stream";
import { submitWorkTool } from "./tool";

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
	const kind: TaskKind = { name: "feature", produces: "code-change", gates: [], network: { name: "none", hosts: [], methods: [], readOnly: [] }, writes: ["**"] };
	const clone = await ControlClone.open(join(root, "clone.git"), join(root, "remote.git"));
	const task = { taskId: "t-1", laneId: "lane-0001", repo: "o/r", base: "a".repeat(40), kind };
	const tool = submitWorkTool({ log, approvers: new Set(), task, clone, publisher: { push: unused, pullRequest: unused }, scanner: { commits: unused, text: unused } });
	for (const args of [undefined, null, "a title", { title: "t" }, { title: 1, body: "b" }, { title: "t", body: ["b"] }]) {
		const error = await tool.run(args, new AbortController().signal).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HostToolError);
		expect((error as Error).message).toBe("submit_work takes a title and a body, both strings");
	}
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
