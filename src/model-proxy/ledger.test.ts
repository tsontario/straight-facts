import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type EventInput } from "../event-log/event-log";
import type { JsonValue } from "../event-log/canonical-json";
import { Ledger } from "./ledger";

/** The ledger's spend arithmetic, and its replay of a real event log (L-0027 §6). */

const amt = (nanoUsd: number, tokens: number) => ({ nanoUsd, tokens });

describe("Ledger", () => {
	test("an empty ledger has spent nothing anywhere", () => {
		const ledger = new Ledger();
		expect(ledger.spent("factory")).toEqual(amt(0, 0));
		expect(ledger.spent({ task: "t" })).toEqual(amt(0, 0));
		expect(ledger.spent({ lane: "l" })).toEqual(amt(0, 0));
	});

	test("a reservation without a settlement counts in full", () => {
		const ledger = new Ledger();
		ledger.reserve("r1", "t1", "l1", amt(100, 10));
		expect(ledger.spent({ task: "t1" })).toEqual(amt(100, 10));
	});

	test("a settled call counts what it cost, not its reservation", () => {
		const ledger = new Ledger();
		ledger.reserve("r1", "t1", "l1", amt(100, 10));
		ledger.settle("r1", amt(30, 3));
		expect(ledger.spent({ task: "t1" })).toEqual(amt(30, 3));
		expect(ledger.spent({ lane: "l1" })).toEqual(amt(30, 3));
		expect(ledger.spent("factory")).toEqual(amt(30, 3));
	});

	test("a call settled at zero counts zero, not its reservation", () => {
		const ledger = new Ledger();
		ledger.reserve("r1", "t1", "l1", amt(100, 10));
		ledger.settle("r1", amt(0, 0));
		expect(ledger.spent("factory")).toEqual(amt(0, 0));
	});

	test("settling one reservation leaves the others counted in full", () => {
		const ledger = new Ledger();
		ledger.reserve("r1", "t1", "l1", amt(100, 10));
		ledger.reserve("r2", "t1", "l1", amt(200, 20));
		ledger.settle("r1", amt(1, 1));
		expect(ledger.spent({ task: "t1" })).toEqual(amt(201, 21));
	});

	test("settling an id that was never reserved counts nothing", () => {
		const ledger = new Ledger();
		ledger.settle("ghost", amt(50, 5));
		expect(ledger.spent("factory")).toEqual(amt(0, 0));
		ledger.reserve("ghost", "t1", "l1", amt(10, 1));
		expect(ledger.spent("factory")).toEqual(amt(10, 1));
	});

	describe("reserving an id again", () => {
		test("never lowers what is held", () => {
			const ledger = new Ledger();
			ledger.reserve("r1", "t1", "l1", amt(100, 10));
			ledger.reserve("r1", "t1", "l1", amt(40, 4));
			expect(ledger.spent("factory")).toEqual(amt(100, 10));
		});

		test("raises what is held when the new reservation is larger", () => {
			const ledger = new Ledger();
			ledger.reserve("r1", "t1", "l1", amt(40, 4));
			ledger.reserve("r1", "t1", "l1", amt(100, 10));
			expect(ledger.spent("factory")).toEqual(amt(100, 10));
		});

		test("each part keeps its own larger value", () => {
			const ledger = new Ledger();
			ledger.reserve("r1", "t1", "l1", amt(100, 5));
			ledger.reserve("r1", "t1", "l1", amt(60, 20));
			expect(ledger.spent("factory")).toEqual(amt(100, 20));
			ledger.reserve("r1", "t1", "l1", amt(10, 1));
			expect(ledger.spent("factory")).toEqual(amt(100, 20));
		});

		test("counts as one reservation, not two", () => {
			const ledger = new Ledger();
			ledger.reserve("r1", "t1", "l1", amt(100, 10));
			ledger.reserve("r1", "t1", "l1", amt(100, 10));
			expect(ledger.spent("factory")).toEqual(amt(100, 10));
		});

		test("keeps an existing settlement", () => {
			const ledger = new Ledger();
			ledger.reserve("r1", "t1", "l1", amt(100, 10));
			ledger.settle("r1", amt(30, 3));
			ledger.reserve("r1", "t1", "l1", amt(500, 50));
			expect(ledger.spent("factory")).toEqual(amt(30, 3));
		});
	});

	describe("spent", () => {
		function populated(): Ledger {
			const ledger = new Ledger();
			ledger.reserve("a", "task-1", "lane-1", amt(1, 10));
			ledger.reserve("b", "task-2", "lane-1", amt(2, 20));
			ledger.reserve("c", "task-3", "lane-2", amt(4, 40));
			ledger.reserve("d", "task-1", "lane-1", amt(8, 80));
			return ledger;
		}

		test("filters by task", () => {
			const ledger = populated();
			expect(ledger.spent({ task: "task-1" })).toEqual(amt(9, 90));
			expect(ledger.spent({ task: "task-2" })).toEqual(amt(2, 20));
			expect(ledger.spent({ task: "task-3" })).toEqual(amt(4, 40));
			expect(ledger.spent({ task: "task-9" })).toEqual(amt(0, 0));
		});

		test("filters by lane", () => {
			const ledger = populated();
			expect(ledger.spent({ lane: "lane-1" })).toEqual(amt(11, 110));
			expect(ledger.spent({ lane: "lane-2" })).toEqual(amt(4, 40));
			expect(ledger.spent({ lane: "lane-9" })).toEqual(amt(0, 0));
		});

		test("a task scope does not match a lane of the same name, nor the reverse", () => {
			const ledger = new Ledger();
			ledger.reserve("a", "x", "y", amt(1, 1));
			ledger.reserve("b", "y", "x", amt(2, 2));
			expect(ledger.spent({ task: "x" })).toEqual(amt(1, 1));
			expect(ledger.spent({ lane: "x" })).toEqual(amt(2, 2));
		});

		test("counts everything for the factory", () => {
			expect(populated().spent("factory")).toEqual(amt(15, 150));
		});

		test("mixes settled and unsettled calls within a scope", () => {
			const ledger = populated();
			ledger.settle("a", amt(0, 0));
			ledger.settle("c", amt(3, 30));
			expect(ledger.spent({ task: "task-1" })).toEqual(amt(8, 80));
			expect(ledger.spent({ lane: "lane-2" })).toEqual(amt(3, 30));
			expect(ledger.spent("factory")).toEqual(amt(13, 130));
		});
	});
});

describe("Ledger.fromLog", () => {
	let dir: string;
	let log: EventLog;
	let path: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ledger-"));
		path = join(dir, "events.db");
		log = EventLog.open(path, { now: () => new Date("2026-01-01T00:00:00Z") });
	});

	afterEach(() => {
		log.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const reserved = (reservation: string, task: string, lane: string, nanoUsd: number, tokens: number): EventInput => ({
		type: "model.reserved",
		actor: "control-plane",
		task,
		lane,
		payload: { reservation, reserved_nano_usd: nanoUsd, reserved_tokens: tokens },
	});

	const call = (reservation: string, task: string, lane: string, payload: Record<string, JsonValue>): EventInput => ({
		type: "model.call",
		actor: "control-plane",
		task,
		lane,
		payload: { reservation, ...payload },
	});

	/** Appends an event whose payload is raw JSON text, which `append` would refuse (e.g. `1e999`, which parses as Infinity). */
	function appendRawPayload(type: string, task: string, lane: string, payloadJson: string): void {
		const db = new Database(path);
		try {
			const last = db.query<{ seq: number; hash: string }, []>("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get();
			const seq = (last?.seq ?? 0) + 1;
			db.run("INSERT INTO events (seq, id, ts, type, actor, lane, task, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
				seq,
				`raw-${seq}`,
				"2026-01-01T00:00:00.000Z",
				type,
				"control-plane",
				lane,
				task,
				payloadJson,
				last?.hash ?? "0".repeat(64),
				`raw-hash-${seq}`,
			]);
		} finally {
			db.close();
		}
	}

	test("an empty log gives an empty ledger", () => {
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
	});

	test("counts model.reserved events, each against its task and lane", () => {
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		log.append(reserved("r2", "task-2", "lane-1", 200, 20));
		log.append(reserved("r3", "task-3", "lane-2", 400, 40));
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent({ task: "task-1" })).toEqual(amt(100, 10));
		expect(ledger.spent({ lane: "lane-1" })).toEqual(amt(300, 30));
		expect(ledger.spent({ lane: "lane-2" })).toEqual(amt(400, 40));
		expect(ledger.spent("factory")).toEqual(amt(700, 70));
	});

	test("a model.call settles its reservation at the cost it reports", () => {
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		log.append(reserved("r2", "task-1", "lane-1", 200, 20));
		log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: 30, tokens: 3 }));
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent({ task: "task-1" })).toEqual(amt(230, 23));
	});

	test("a model.call that costs nothing settles at zero", () => {
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: 0, tokens: 0 }));
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
	});

	test("a model.call for a reservation the log never recorded counts nothing", () => {
		log.append(call("ghost", "task-1", "lane-1", { cost_nano_usd: 30, tokens: 3 }));
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
	});

	test("a model.call logged before its reservation does not settle it", () => {
		log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: 30, tokens: 3 }));
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(100, 10));
	});

	test("a repeated model.reserved for one reservation keeps the larger value of each part", () => {
		log.append(reserved("r1", "task-1", "lane-1", 100, 5));
		log.append(reserved("r1", "task-1", "lane-1", 60, 20));
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(100, 20));
	});

	describe("a model.call with malformed amounts settles nothing", () => {
		const malformed: Array<[string, Record<string, JsonValue>]> = [
			["negative cost", { cost_nano_usd: -1, tokens: 3 }],
			["negative tokens", { cost_nano_usd: 30, tokens: -1 }],
			["missing cost", { tokens: 3 }],
			["missing tokens", { cost_nano_usd: 30 }],
			["no amounts at all", {}],
			["null cost", { cost_nano_usd: null, tokens: 3 }],
			["string tokens", { cost_nano_usd: 30, tokens: "3" }],
		];
		for (const [name, payload] of malformed) {
			test(name, () => {
				log.append(reserved("r1", "task-1", "lane-1", 100, 10));
				log.append(call("r1", "task-1", "lane-1", payload));
				expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(100, 10));
			});
		}

		test("non-finite cost", () => {
			log.append(reserved("r1", "task-1", "lane-1", 100, 10));
			appendRawPayload("model.call", "task-1", "lane-1", '{"reservation":"r1","cost_nano_usd":1e999,"tokens":3}');
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(100, 10));
		});

		test("non-finite tokens", () => {
			log.append(reserved("r1", "task-1", "lane-1", 100, 10));
			appendRawPayload("model.call", "task-1", "lane-1", '{"reservation":"r1","cost_nano_usd":30,"tokens":-1e999}');
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(100, 10));
		});

		test("a later valid model.call still settles it", () => {
			log.append(reserved("r1", "task-1", "lane-1", 100, 10));
			log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: -1, tokens: 3 }));
			log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: 30, tokens: 3 }));
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(30, 3));
		});
	});

	describe("a model.reserved with malformed amounts is not counted", () => {
		test("negative amount", () => {
			log.append(reserved("r1", "task-1", "lane-1", -100, 10));
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
		});

		test("missing amount", () => {
			log.append({ type: "model.reserved", actor: "control-plane", task: "task-1", lane: "lane-1", payload: { reservation: "r1", reserved_nano_usd: 100 } });
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
		});

		test("non-finite amount", () => {
			appendRawPayload("model.reserved", "task-1", "lane-1", '{"reservation":"r1","reserved_nano_usd":1e999,"reserved_tokens":10}');
			expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
		});
	});

	test("a model.reserved event without a task is not counted", () => {
		log.append({
			type: "model.reserved",
			actor: "control-plane",
			lane: "lane-1",
			payload: { reservation: "r1", reserved_nano_usd: 100, reserved_tokens: 10 },
		});
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent("factory")).toEqual(amt(0, 0));
		expect(ledger.spent({ lane: "lane-1" })).toEqual(amt(0, 0));
	});

	test("a model.reserved event without a lane is not counted", () => {
		log.append({
			type: "model.reserved",
			actor: "control-plane",
			task: "task-1",
			payload: { reservation: "r1", reserved_nano_usd: 100, reserved_tokens: 10 },
		});
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent("factory")).toEqual(amt(0, 0));
		expect(ledger.spent({ task: "task-1" })).toEqual(amt(0, 0));
	});

	test("a model.reserved event without a reservation id is not counted", () => {
		log.append({
			type: "model.reserved",
			actor: "control-plane",
			task: "task-1",
			lane: "lane-1",
			payload: { reserved_nano_usd: 100, reserved_tokens: 10 },
		});
		expect(Ledger.fromLog(log).spent("factory")).toEqual(amt(0, 0));
	});

	test("events of other types are ignored, even with a reservation payload", () => {
		const payload = { reservation: "r1", reserved_nano_usd: 100, reserved_tokens: 10, cost_nano_usd: 1, tokens: 1 };
		// They neither add spend of their own nor settle a real reservation.
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		log.append({ type: "model.refused", actor: "control-plane", task: "task-1", lane: "lane-1", payload });
		log.append({ type: "memory.write", actor: "agent-1", task: "task-1", lane: "lane-1", payload });
		log.append({ type: "memory.write", actor: "agent-1", task: "task-9", lane: "lane-9", payload: { ...payload, reservation: "r9" } });
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent("factory")).toEqual(amt(100, 10));
		expect(ledger.spent({ task: "task-9" })).toEqual(amt(0, 0));
	});

	test("replays a mixed log into the same totals the live ledger would hold", () => {
		log.append({ type: "lane.opened", actor: "@tsontario", lane: "lane-1", payload: { title: "x" } });
		log.append(reserved("r1", "task-1", "lane-1", 100, 10));
		log.append(reserved("r2", "task-2", "lane-2", 200, 20));
		log.append(call("r1", "task-1", "lane-1", { cost_nano_usd: 40, tokens: 4 }));
		log.append({ type: "task.started", actor: "agent-1", lane: "lane-1", task: "task-1", payload: {} });
		const ledger = Ledger.fromLog(log);
		expect(ledger.spent({ task: "task-1" })).toEqual(amt(40, 4));
		expect(ledger.spent({ task: "task-2" })).toEqual(amt(200, 20));
		expect(ledger.spent({ lane: "lane-1" })).toEqual(amt(40, 4));
		expect(ledger.spent("factory")).toEqual(amt(240, 24));
	});
});
