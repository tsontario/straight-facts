import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClone } from "../changes/clone";
import { betterleaks, type Scanner } from "../changes/scan";
import { EventLog, type EventInput } from "../event-log/event-log";
import type { LaneCharter, Window } from "../model-proxy/budgets";
import { loadPricePolicy, type Amount } from "../model-proxy/policy";
import { loadTaxonomy, type Taxonomy } from "../tasks/taxonomy";
import { RecordError, TaskRefused, checkTask, record, recordTask, type CheckOptions, type CheckPlane, type TaskRefusalCode } from "./record";
import { parseTaskFile } from "./task-file";
import { seedRemote, taskToml as taskFile, type Seeded } from "./test-support";

const REPO = "tsontario/straight-facts";
const NANO = 1_000_000_000;
/** The time the checks run at, unless a test says otherwise. */
const NOW = new Date("2026-12-01T12:00:00Z");
/** Lane-0002's window as its charter gives it: opened 2026-11-29, for 6 weeks; it closes at the start of 2027-01-10, UTC. */
const LANE_WINDOW: Window = { start: new Date("2026-11-29T00:00:00Z"), weeks: 6 };
const LANE_CLOSES = new Date("2027-01-10T00:00:00Z");
/** The factory's: from 2026-11-27, for 12 weeks; it closes at the start of 2027-02-19, UTC. */
const FACTORY_WINDOW: Window = { start: new Date("2026-11-27T00:00:00Z"), weeks: 12 };
const FACTORY_CLOSES = new Date("2027-02-19T00:00:00Z");
const LANE_BUDGET: Amount = { nanoUsd: 10 * NANO, tokens: 10_000_000 };
const FACTORY_BUDGET: Amount = { nanoUsd: 20 * NANO, tokens: 20_000_000 };
const LARGE: Amount = { nanoUsd: 1_000_000 * NANO, tokens: 1_000_000_000 };

let taxonomy: Taxonomy;
let models: ReadonlySet<string>;
/** The first model in the real price policy, so no model id is written into source (L-0018). */
let model: string;
let scanner: Scanner;

beforeAll(async () => {
	taxonomy = await loadTaxonomy();
	models = new Set((await loadPricePolicy()).models.keys());
	model = [...models][0] ?? "";
	scanner = await betterleaks();
});

const taskToml = (fields: Readonly<Record<string, unknown>> = {}, budget?: { money_usd: number; tokens: number }): string => taskFile(model, fields, budget);

/** Charters: lane-0002 open, lane-0001 closed, with `lane` replacing parts of lane-0002's. */
function charters(lane: Partial<LaneCharter> = {}): ReadonlyMap<string, LaneCharter> {
	return new Map([
		["lane-0001", { open: false, priority: 1, budget: LARGE, window: LANE_WINDOW }],
		["lane-0002", { open: true, priority: 2, budget: LANE_BUDGET, window: LANE_WINDOW, ...lane }],
		["lane-0003", { open: true, priority: 3, budget: LARGE, window: LANE_WINDOW }],
	]);
}

/** The lanes' numbered criteria, as `loadCriterionNumbers` reads them: lane-0003's charter numbers none. */
const CRITERIA: ReadonlyMap<string, readonly number[]> = new Map([
	["lane-0001", [1, 2]],
	["lane-0002", [1, 2, 3, 4, 5, 6]],
	["lane-0003", []],
]);

describe("recording a task", () => {
	let dir: string;
	let log: EventLog;
	let seeded: Seeded;
	let plane: CheckPlane;
	let options: CheckOptions;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-record-"));
		log = EventLog.open(join(dir, "events.sqlite"));
		seeded = seedRemote(dir);
		plane = { log, approvers: new Set(["@approver"]), scanner, clone: () => ControlClone.open(join(dir, "clone.git"), seeded.remote) };
		options = { by: "@approver", repo: REPO, taxonomy, lanes: charters(), criteria: CRITERIA, factory: { budget: FACTORY_BUDGET, window: FACTORY_WINDOW }, models, now: NOW };
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Records a task file's task, returning what was appended and the refusal's code, if it was refused. */
	const attempt = async (text: string, overrides: Partial<CheckOptions> = {}): Promise<{ readonly code: TaskRefusalCode | undefined; readonly added: readonly (readonly unknown[])[] }> => {
		const seen = [...log.read()].length;
		const outcome = await record(plane, parseTaskFile(text), { ...options, ...overrides }).catch((error: unknown) => error);
		if (!(outcome instanceof TaskRefused) && outcome instanceof Error) throw outcome;
		const added = [...log.read()].slice(seen).map(event => [event.type, event.actor, event.task, event.lane, event.payload]);
		return { code: outcome instanceof TaskRefused ? outcome.code : undefined, added };
	};
	/** Spend in the log: a call reserved and settled for `settled`, and one reserved for `unsettled` and never settled. */
	const spend = (lane: string, settled: Amount, unsettled: Amount): void => {
		const id = crypto.randomUUID();
		const reserve = (reservation: string, amount: Amount): void => {
			log.append({ type: "model.reserved", actor: "control-plane", task: `t-spender-${lane}`, lane, payload: { reservation, reserved_nano_usd: amount.nanoUsd * 3, reserved_tokens: amount.tokens * 3 } });
		};
		reserve(`${id}-settled`, settled);
		log.append({ type: "model.call", actor: "control-plane", task: `t-spender-${lane}`, lane, payload: { reservation: `${id}-settled`, cost_nano_usd: settled.nanoUsd, tokens: settled.tokens } });
		log.append({ type: "model.reserved", actor: "control-plane", task: `t-spender-${lane}`, lane, payload: { reservation: `${id}-open`, reserved_nano_usd: unsettled.nanoUsd, reserved_tokens: unsettled.tokens } });
	};

	test("refuses each task the laws or the record forbid, recording only task.refused with its code", async () => {
		// A secret, put together here so this file holds none.
		const secret = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
		const halt = (): void => void log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0002", reason: "test" } });
		const cases: [TaskRefusalCode, Readonly<Record<string, unknown>>, Partial<CheckOptions>][] = [
			["no_criteria", { acceptance: [] }, {}],
			["no_criteria", { acceptance: undefined }, {}],
			["undeclared_kind", { kind: "anything" }, {}],
			// A closed lane's charter, and no charter at all.
			["no_lane", { lane: "lane-0001" }, {}],
			["no_lane", { lane: "lane-9999" }, {}],
			// A criterion its lane's charter doesn't number, alone or beside one it does.
			["unknown_criterion", { serves: [7] }, {}],
			["unknown_criterion", { serves: [1, 7] }, {}],
			["unknown_criterion", { lane: "lane-0003", serves: [1] }, {}],
			["unknown_model", { model: "no-such-model" }, {}],
			["lane_window", {}, { now: LANE_CLOSES }],
			// A draft charter's `opened` isn't a date: its window can't be shown to be open.
			["lane_window", {}, { lanes: charters({ window: undefined }) }],
			["factory_window", {}, { now: FACTORY_CLOSES, lanes: charters({ window: { ...LANE_WINDOW, weeks: 52 } }) }],
			["factory_window", {}, { factory: { budget: FACTORY_BUDGET, window: undefined } }],
			["lane_budget", {}, { lanes: charters({ budget: { nanoUsd: NANO, tokens: 10_000_000 } }) }],
			["factory_budget", {}, { lanes: charters({ budget: LARGE }), factory: { budget: { nanoUsd: NANO, tokens: 20_000_000 }, window: FACTORY_WINDOW } }],
			["secret", { instructions: `Use ${secret} to publish.` }, {}],
			["base_not_on_main", { base: seeded.side }, {}],
			["base_not_on_main", { base: "b".repeat(40) }, {}],
		];
		for (const [code, fields, overrides] of cases) {
			const lane = typeof fields.lane === "string" ? fields.lane : "lane-0002";
			expect([code, await attempt(taskToml(fields), overrides)]).toEqual([code, { code, added: [["task.refused", "control-plane", "t-docs-0001", lane, { code }]] }]);
		}
		// Last, since a halt stands: the lane's halt.
		halt();
		expect(await attempt(taskToml())).toEqual({ code: "halted", added: [["task.refused", "control-plane", "t-docs-0001", "lane-0002", { code: "halted" }]] });
		// Refused every time, so the id is still free; the same id was refused for each reason.
		expect([...log.read()].filter(event => event.type === "task.recorded")).toEqual([]);
	});

	test("refuses a task id recorded before, whoever recorded it, but not one only refused before", async () => {
		log.append({ type: "task.recorded", actor: "@someone", task: "t-reused", lane: "lane-0002", payload: {} });
		expect(await attempt(taskToml({ id: "t-reused" }))).toEqual({ code: "reused_id", added: [["task.refused", "control-plane", "t-reused", "lane-0002", { code: "reused_id" }]] });
		// Checking alone refuses it, as well as recording.
		expect(((await checkTask(plane, parseTaskFile(taskToml({ id: "t-reused" })), options).catch((error: unknown) => error)) as TaskRefused).code).toBe("reused_id");
		await attempt(taskToml({ id: "t-fresh", kind: "anything" }));
		expect((await attempt(taskToml({ id: "t-fresh" }))).code).toBeUndefined();
		// Recorded now: used.
		expect((await attempt(taskToml({ id: "t-fresh" }))).code).toBe("reused_id");
	});

	test("records a task it lets through as task.recorded, under the approver's handle, and nothing else", async () => {
		const { code, added } = await attempt(taskToml({ acceptance: ["one", "two"] }, { money_usd: 2.5, tokens: 300_000 }));
		expect(code).toBeUndefined();
		expect(structuredClone(added)).toEqual([
			[
				"task.recorded",
				"@approver",
				"t-docs-0001",
				"lane-0002",
				{
					repo: REPO,
					kind: "docs",
					base: seeded.main,
					model,
					budget: { money_usd: 2.5, tokens: 300_000 },
					// The minutes its sessions may run (decision 0007 §2), not a date: it may run long after it is recorded.
					deadline_minutes: 10,
					acceptance: ["one", "two"],
					// Upkeep: the task file names no criterion.
					serves: [],
					instructions: "Write docs/hand-run.md.\n",
				},
			],
		]);
		// A base given as a commit on main is kept.
		expect((await attempt(taskToml({ id: "t-docs-0002", base: seeded.main }))).added[0]?.[4]).toMatchObject({ base: seeded.main });
		// The criteria it serves, in the lane charter's numbering, are recorded as the file gives them.
		expect((await attempt(taskToml({ id: "t-docs-0003", serves: [6, 2] }))).added[0]?.[4]).toMatchObject({ serves: [6, 2] });
	});

	test("checks without recording, and records only once the id is still unused", async () => {
		const checked = await checkTask(plane, parseTaskFile(taskToml()), options);
		expect([checked.base, checked.kind.name, checked.by, checked.repo]).toEqual([seeded.main, "docs", "@approver", REPO]);
		expect([...log.read()]).toEqual([]);
		// Another command recorded the id meanwhile: the record is refused.
		log.append({ type: "task.recorded", actor: "@approver", task: "t-docs-0001", lane: "lane-0002", payload: {} });
		const refused = (() => {
			try {
				recordTask(log, checked);
			} catch (caught) {
				return caught;
			}
		})();
		expect((refused as TaskRefused).code).toBe("reused_id");
		expect([...log.read()].map(event => event.type)).toEqual(["task.recorded", "task.refused"]);
	});

	test("refuses a task whose id another command records between its check and its record, recording it once", async () => {
		const checked = await checkTask(plane, parseTaskFile(taskToml()), options);
		// Another process, on its own connection, records the same id just before this one writes.
		const rival = EventLog.open(join(dir, "events.sqlite"));
		let raced = false;
		const race = (input: EventInput): void => {
			if (raced || input.type !== "task.recorded") return;
			raced = true;
			rival.append({ type: "task.recorded", actor: "@approver", task: "t-docs-0001", lane: "lane-0002", payload: {} });
		};
		const append = log.append.bind(log);
		const appendIf = log.appendIf.bind(log);
		log.append = input => {
			race(input);
			return append(input);
		};
		log.appendIf = (input, holds) => {
			race(input);
			return appendIf(input, holds);
		};
		const refused = (() => {
			try {
				recordTask(log, checked);
			} catch (caught) {
				return caught;
			}
		})();
		rival.close();
		expect(raced).toBe(true);
		expect((refused as TaskRefused).code).toBe("reused_id");
		expect([...log.read()].map(event => [event.type, event.actor])).toEqual([
			["task.recorded", "@approver"],
			["task.refused", "control-plane"],
		]);
	});

	test("checks the id, holding the log's write lock, from the task's own events, not by reading the whole log", async () => {
		const checked = await checkTask(plane, parseTaskFile(taskToml()), options);
		for (let n = 0; n < 50; n += 1) log.append({ type: "model.call", actor: "control-plane", task: `t-other-${n}`, lane: "lane-0002", payload: {} });
		log.append({ type: "task.refused", actor: "control-plane", task: "t-docs-0001", lane: "lane-0002", payload: { code: "no_lane" } });
		log.read = () => {
			throw new Error("read the whole log");
		};
		recordTask(log, checked);
		expect([...log.readTask("t-docs-0001")].map(event => event.type)).toEqual(["task.refused", "task.recorded"]);
		// Now used: refused, still without reading the whole log.
		expect(() => recordTask(log, checked)).toThrow(TaskRefused);
	});

	test("records nothing for an operator who is not on the roster", async () => {
		for (const by of ["@someone-else", "control-plane"]) {
			const error = await record(plane, parseTaskFile(taskToml()), { ...options, by }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(RecordError);
		}
		expect([...log.read()]).toEqual([]);
	});

	test("lets a budget through that exactly fits what remains of its lane's, counting unsettled reservations, and refuses one a nano-dollar or a token more", async () => {
		// Lane-0002 has spent $3 and 3,000,000 tokens of its $10 and 10,000,000: $7 and 7,000,000 remain.
		spend("lane-0002", { nanoUsd: NANO, tokens: 1_000_000 }, { nanoUsd: 2 * NANO, tokens: 2_000_000 });
		// Another lane's spend isn't lane-0002's.
		spend("lane-0003", { nanoUsd: 5 * NANO, tokens: 5_000_000 }, { nanoUsd: 0, tokens: 0 });
		const factory = { budget: LARGE, window: FACTORY_WINDOW };
		expect((await attempt(taskToml({}, { money_usd: 7.000000001, tokens: 7_000_000 }), { factory })).code).toBe("lane_budget");
		expect((await attempt(taskToml({}, { money_usd: 7, tokens: 7_000_001 }), { factory })).code).toBe("lane_budget");
		expect((await attempt(taskToml({}, { money_usd: 7, tokens: 7_000_000 }), { factory })).code).toBeUndefined();
	});

	test("lets a budget through that exactly fits what remains of the factory's, counting every lane's spend, and refuses one a nano-dollar or a token more", async () => {
		// $20 and 20,000,000 tokens; lane-0002 and lane-0003 have spent $13 and 13,000,000: $7 and 7,000,000 remain.
		spend("lane-0002", { nanoUsd: NANO, tokens: 1_000_000 }, { nanoUsd: 2 * NANO, tokens: 2_000_000 });
		spend("lane-0003", { nanoUsd: 4 * NANO, tokens: 4_000_000 }, { nanoUsd: 6 * NANO, tokens: 6_000_000 });
		const lanes = charters({ budget: LARGE });
		expect((await attempt(taskToml({}, { money_usd: 7.000000001, tokens: 7_000_000 }), { lanes })).code).toBe("factory_budget");
		expect((await attempt(taskToml({}, { money_usd: 7, tokens: 7_000_001 }), { lanes })).code).toBe("factory_budget");
		expect((await attempt(taskToml({}, { money_usd: 7, tokens: 7_000_000 }), { lanes })).code).toBeUndefined();
	});

	test("records a task up to the moment its lane's window closes, and refuses it from then on", async () => {
		const justBefore = new Date(LANE_CLOSES.getTime() - 1);
		expect((await attempt(taskToml({ id: "t-docs-0002" }), { now: LANE_CLOSES })).code).toBe("lane_window");
		expect((await attempt(taskToml({ id: "t-docs-0002" }), { now: new Date(LANE_CLOSES.getTime() + 86_400_000) })).code).toBe("lane_window");
		expect((await attempt(taskToml({ id: "t-docs-0002" }), { now: justBefore })).code).toBeUndefined();
	});

	test("records a task up to the moment the factory's window closes, and refuses it from then on", async () => {
		// Lane-0002's own window outlasts the factory's here.
		const lanes = charters({ window: { ...LANE_WINDOW, weeks: 52 } });
		expect((await attempt(taskToml(), { lanes, now: FACTORY_CLOSES })).code).toBe("factory_window");
		expect((await attempt(taskToml(), { lanes, now: new Date(FACTORY_CLOSES.getTime() - 1) })).code).toBeUndefined();
	});

	test("checks in a fixed order: the windows and budgets after the halt, before the scanner and main", async () => {
		const secret = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
		const everything = { lanes: charters({ window: undefined, budget: { nanoUsd: 0, tokens: 0 } }), factory: { budget: { nanoUsd: 0, tokens: 0 }, window: undefined } };
		// Each refusal is the first that applies; taking away its cause shows the next.
		const steps: [TaskRefusalCode, Readonly<Record<string, unknown>>, Partial<CheckOptions>][] = [
			["unknown_model", { model: "no-such-model", instructions: secret, base: seeded.side }, everything],
			["lane_window", { instructions: secret, base: seeded.side }, everything],
			["factory_window", { instructions: secret, base: seeded.side }, { ...everything, lanes: charters({ budget: { nanoUsd: 0, tokens: 0 } }) }],
			["lane_budget", { instructions: secret, base: seeded.side }, { lanes: charters({ budget: { nanoUsd: 0, tokens: 0 } }), factory: { budget: { nanoUsd: 0, tokens: 0 }, window: FACTORY_WINDOW } }],
			["factory_budget", { instructions: secret, base: seeded.side }, { lanes: charters({ budget: LARGE }), factory: { budget: { nanoUsd: 0, tokens: 0 }, window: FACTORY_WINDOW } }],
			["secret", { instructions: secret, base: seeded.side }, {}],
		];
		for (const [code, fields, overrides] of steps) expect([code, (await attempt(taskToml(fields), overrides)).code]).toEqual([code, code]);
		// Last, since a halt stands: with every later cause there too, the halt is the refusal.
		log.append({ type: "halt.raised", actor: "@approver", payload: { scope: "lane:lane-0002", reason: "test" } });
		expect((await attempt(taskToml({ instructions: secret, base: seeded.side }), everything)).code).toBe("halted");
	});
});
