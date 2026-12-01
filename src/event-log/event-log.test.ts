import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, type JsonValue } from "./canonical-json";
import { EventLog, EventLogError, EventLogReader, GENESIS_HASH, NoEventLogError, type EventInput, type LoggedEvent, type VerifyResult } from "./event-log";

let dir: string;
let path: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "event-log-"));
	path = join(dir, "events.db");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const sample: EventInput[] = [
	{ type: "lane.opened", actor: "@tsontario", lane: "lane-0001", payload: { title: "Containment" } },
	{ type: "task.started", actor: "agent-1", lane: "lane-0001", task: "task-1", payload: { kind: "feature" } },
	{ type: "memory.write", actor: "agent-1", lane: "lane-0001", task: "task-1", payload: { text: "ok", tags: ["a", "b"] } },
];

function seeded(): LoggedEvent[] {
	const log = EventLog.open(path);
	for (const input of sample) log.append(input);
	const events = [...log.read()];
	log.close();
	return events;
}

/** Runs SQL against the log file from a separate connection, as an out-of-band writer would. */
function raw(...statements: Array<string | [string, Array<string | number | null>]>): void {
	const db = new Database(path);
	try {
		for (const statement of statements) {
			if (typeof statement === "string") db.run(statement);
			else db.run(statement[0], statement[1]);
		}
	} finally {
		db.close();
	}
}

function hashOf(event: Omit<LoggedEvent, "hash">): string {
	return new Bun.CryptoHasher("sha256").update(canonicalJson(event)).digest("hex");
}

function verifyFile(): VerifyResult {
	const log = EventLog.open(path);
	try {
		return log.verify();
	} finally {
		log.close();
	}
}

const INSERT = "INSERT OR REPLACE INTO events (seq, id, ts, type, actor, lane, task, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

function rowValues(e: LoggedEvent): Array<string | number | null> {
	return [e.seq, e.id, e.ts, e.type, e.actor, e.lane, e.task, canonicalJson(e.payload), e.prevHash, e.hash];
}

describe("EventLog", () => {
	test("appends events in order, chaining each hash to the previous one", () => {
		const log = EventLog.open(path);
		const appended = sample.map(input => log.append(input));
		const read = [...log.read()];

		expect(read.map(e => e.seq)).toEqual([1, 2, 3]);
		expect(read).toEqual(appended);
		expect(read[0]?.prevHash).toBe(GENESIS_HASH);
		expect(read[1]?.prevHash).toBe(read[0]?.hash);
		expect(read[2]?.prevHash).toBe(read[1]?.hash);
		expect(read[2]?.payload).toEqual({ text: "ok", tags: ["a", "b"] });
		expect(log.verify()).toEqual({ ok: true, count: 3 });
		log.close();
	});

	test("keeps events across reopen and continues the chain", () => {
		const first = EventLog.open(path);
		const [a, b] = [first.append(sample[0]!), first.append(sample[1]!)];
		first.close();

		const second = EventLog.open(path);
		const c = second.append(sample[2]!);
		expect([...second.read()].map(e => e.id)).toEqual([a.id, b.id, c.id]);
		expect(c.seq).toBe(3);
		expect(c.prevHash).toBe(b.hash);
		expect(second.verify()).toEqual({ ok: true, count: 3 });
		second.close();
	});

	test("reads from a given sequence number", () => {
		seeded();
		const log = EventLog.open(path);
		expect([...log.read(2)].map(e => e.seq)).toEqual([2, 3]);
		log.close();
	});

	test("the storage refuses UPDATE of any column and DELETE, from any connection", () => {
		seeded();
		expect(() => raw("UPDATE events SET actor = 'someone-else' WHERE seq = 1")).toThrow(/UPDATE refused/);
		expect(() => raw(`UPDATE events SET payload = '{"kind":"bugfix"}' WHERE seq = 2`)).toThrow(/UPDATE refused/);
		expect(() => raw("DELETE FROM events WHERE seq = 3")).toThrow(/DELETE refused/);
		expect(() => raw("DELETE FROM events")).toThrow(/DELETE refused/);
		expect(verifyFile()).toEqual({ ok: true, count: 3 });
	});

	test("the storage refuses INSERT OR REPLACE over an existing event", () => {
		const events = seeded();
		const replaceWith = (changes: Partial<LoggedEvent>): LoggedEvent => {
			const { hash: _stale, ...unhashed } = { ...events[1]!, ...changes };
			return { ...unhashed, hash: hashOf(unhashed) };
		};

		// Same seq and id, rewritten content: caught by the seq check and the id/hash check.
		expect(() => raw([INSERT, rowValues(replaceWith({ actor: "mallory" }))])).toThrow(/INSERT must append/);
		// Same seq, fresh id and hash: only the seq check stands between this and a silent rewrite.
		expect(() => raw([INSERT, rowValues(replaceWith({ id: "evt-fresh", actor: "mallory" }))])).toThrow(/INSERT must append/);
		// Next seq and correctly chained, but reusing seq 2's id to evict it: only the id check catches this.
		expect(() => raw([INSERT, rowValues(replaceWith({ seq: 4, prevHash: events[2]!.hash, actor: "mallory" }))])).toThrow(
			/INSERT must append/,
		);
		// Next seq, but reusing an existing hash to evict that row: caught by the id/hash check.
		expect(() => raw([INSERT, rowValues({ ...replaceWith({ id: "evt-new", seq: 4, prevHash: events[2]!.hash }), hash: events[2]!.hash })])).toThrow(
			/INSERT must append/,
		);
		expect(verifyFile()).toEqual({ ok: true, count: 3 });
	});

	test("the storage refuses an INSERT that skips a sequence number or breaks the chain", () => {
		const events = seeded();
		const next = { seq: 5, id: "evt-x", ts: "2026-11-27T00:00:00.000Z", type: "x.y", actor: "a", lane: null, task: null, payload: {}, prevHash: events[2]!.hash };
		expect(() => raw([INSERT, rowValues({ ...next, hash: hashOf(next) })])).toThrow(/INSERT must append/);

		const unchained = { ...next, seq: 4, prevHash: GENESIS_HASH };
		expect(() => raw([INSERT, rowValues({ ...unchained, hash: hashOf(unchained) })])).toThrow(/INSERT must append/);
	});

	test("verify reports the first event edited with the triggers removed", () => {
		seeded();
		raw("DROP TRIGGER events_no_update", `UPDATE events SET payload = '{"kind":"bugfix"}' WHERE seq = 2`);
		expect(verifyFile()).toEqual({ ok: false, seq: 2, reason: "hash does not match the event's contents" });
	});

	test("verify reports a broken link when an edited event's hash is also rewritten", () => {
		const events = seeded();
		const forged = { ...events[1]!, payload: { kind: "bugfix" } };
		const { hash: _stale, ...unhashed } = forged;
		raw("DROP TRIGGER events_no_update", [
			"UPDATE events SET payload = ?, hash = ? WHERE seq = 2",
			[canonicalJson(forged.payload), hashOf(unhashed)],
		]);
		expect(verifyFile()).toEqual({ ok: false, seq: 3, reason: "prev_hash does not match the previous event's hash" });
	});

	test("verify reports a sequence gap left by an out-of-band insert", () => {
		const events = seeded();
		const skipped = { seq: 5, id: "evt-gap", ts: "2026-11-27T00:00:00.000Z", type: "x.y", actor: "a", lane: null, task: null, payload: {}, prevHash: events[2]!.hash };
		raw("DROP TRIGGER events_append_only", [INSERT, rowValues({ ...skipped, hash: hashOf(skipped) })]);
		expect(verifyFile()).toEqual({ ok: false, seq: 5, reason: "expected seq 4" });
	});

	test("verify reports corrupt or non-canonical payload text instead of throwing", () => {
		const cases: Array<[stored: string, reason: string]> = [
			["not json", "payload is not JSON the log accepts"],
			['{"n":1e999}', "payload is not JSON the log accepts"],
			['{"kind":"evil", "kind" : "feature"}', "payload is not stored in canonical form"],
		];
		for (const [stored, reason] of cases) {
			rmSync(path, { force: true });
			for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
			seeded();
			raw("DROP TRIGGER events_no_update", ["UPDATE events SET payload = ? WHERE seq = 2", [stored]]);
			expect(verifyFile()).toEqual({ ok: false, seq: 2, reason });
		}
	});

	test("hashes the stored payload, so a payload that changes when read still verifies", () => {
		let reads = 0;
		const shifty = {
			get v() {
				reads += 1;
				return reads;
			},
		} as unknown as JsonValue;
		const log = EventLog.open(path);
		const event = log.append({ type: "x.y", actor: "a", payload: shifty });
		const negativeZero = log.append({ type: "x.y", actor: "a", payload: { z: -0 } });

		expect(event.payload).toEqual({ v: 1 });
		expect(negativeZero.payload).toEqual({ z: 0 });
		expect(log.verify()).toEqual({ ok: true, count: 2 });
		log.close();
	});

	test("identical inputs with the same clock and ids produce identical hashes", () => {
		const run = (): string[] => {
			let n = 0;
			const log = EventLog.open(path, { now: () => new Date("2026-11-27T12:00:00.000Z"), newId: () => `evt-${++n}` });
			const hashes = sample.map(input => log.append(input).hash);
			log.close();
			return hashes;
		};
		const first = run();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
		expect(run()).toEqual(first);
	});

	test("concurrent writers in separate processes all append, and the chain stays valid", async () => {
		const script = join(dir, "writer.ts");
		writeFileSync(
			script,
			`import { EventLog } from ${JSON.stringify(join(import.meta.dir, "event-log.ts"))};
const log = EventLog.open(process.argv[2]!);
for (let i = 0; i < 200; i++) log.append({ type: "test.concurrent", actor: "proc-" + process.argv[3], payload: { i } });
log.close();
`,
		);
		EventLog.open(path).close();
		const writers = [1, 2, 3].map(k => Bun.spawn([process.execPath, script, path, String(k)], { stderr: "pipe" }));
		const codes = await Promise.all(writers.map(w => w.exited));
		const errors = await Promise.all(writers.map(w => new Response(w.stderr).text()));

		expect({ codes, errors: errors.filter(e => e.length > 0) }).toEqual({ codes: [0, 0, 0], errors: [] });
		expect(verifyFile()).toEqual({ ok: true, count: 600 });
	}, 60_000);

	test("rejects invalid events and leaves the log unchanged", () => {
		const log = EventLog.open(path);
		log.append(sample[0]!);

		const invalid: unknown[] = [
			{ ...sample[0], type: "Lane Opened" },
			{ ...sample[0], type: "" },
			{ ...sample[0], actor: "" },
			{ ...sample[0], actor: "ok\uD800" },
			{ ...sample[0], lane: "" },
			{ ...sample[0], lane: "lane-\uDC00" },
			{ ...sample[0], task: 42 },
			{ ...sample[0], payload: { when: new Date() } },
			{ ...sample[0], payload: { n: Number.NaN } },
			{ ...sample[0], payload: { f: () => 1 } },
			{ ...sample[0], payload: [1, undefined] },
		];
		for (const input of invalid) {
			expect(() => log.append(input as EventInput)).toThrow();
		}
		expect(() => log.append({ ...sample[0]!, type: "Bad Type" })).toThrow(EventLogError);
		expect(log.verify()).toEqual({ ok: true, count: 1 });
		log.close();
	});

	test("appends an event only if the check holds, and records nothing when it doesn't", () => {
		const log = EventLog.open(path);
		const [first, second] = sample as [EventInput, EventInput];
		log.append(first);
		const seen: number[] = [];
		const unused = (current: EventLog): boolean => {
			seen.push([...current.read()].length);
			return ![...current.read()].some(event => event.task === "task-1");
		};
		const appended = log.appendIf(second, unused);
		expect(appended?.seq).toBe(2);
		expect(log.appendIf(second, unused)).toBeUndefined();
		// The check saw the log as it stood each time; the refused append left it unchanged.
		expect(seen).toEqual([1, 2]);
		expect([...log.read()].map(event => event.type)).toEqual(["lane.opened", "task.started"]);
		expect(log.verify()).toEqual({ ok: true, count: 2 });
		// An invalid event is refused before the check runs.
		expect(() => log.appendIf({ ...second, type: "Bad" }, () => true)).toThrow(EventLogError);
		expect(seen).toEqual([1, 2]);
		log.close();
	});

	test("holds the log's write lock while the check runs, so no other connection appends between the check and the append", () => {
		const log = EventLog.open(path);
		const other = new Database(path);
		other.run("PRAGMA busy_timeout = 0");
		let blocked: unknown;
		log.appendIf(sample[0] as EventInput, () => {
			try {
				other.run("BEGIN IMMEDIATE");
				other.run("ROLLBACK");
			} catch (error) {
				blocked = error;
			}
			return true;
		});
		expect(String(blocked)).toMatch(/database is locked|busy/i);
		// Once the append is done, the other connection can write again.
		other.run("BEGIN IMMEDIATE");
		other.run("ROLLBACK");
		other.close();
		log.close();
	});

	test("reads one task's events, in order, through the index on task", () => {
		const log = EventLog.open(path);
		for (const input of sample) log.append(input);
		log.append({ type: "task.ended", actor: "agent-2", lane: "lane-0001", task: "task-2", payload: {} });
		log.append({ type: "task.ended", actor: "agent-1", lane: "lane-0001", task: "task-1", payload: { ok: true } });
		expect([...log.readTask("task-1")].map(event => [event.seq, event.type, event.payload])).toEqual([
			[2, "task.started", { kind: "feature" }],
			[3, "memory.write", { text: "ok", tags: ["a", "b"] }],
			[5, "task.ended", { ok: true }],
		]);
		expect([...log.readTask("task-9")]).toEqual([]);
		log.close();
		const db = new Database(path);
		const plan = db
			.query<{ detail: string }, [string]>("EXPLAIN QUERY PLAN SELECT seq, id, ts, type, actor, lane, task, payload, prev_hash, hash FROM events WHERE task = ? ORDER BY seq")
			.all("task-1")
			.map(row => row.detail);
		db.close();
		expect(plan).toEqual(["SEARCH events USING INDEX events_task (task=?)"]);
	});

	test("adds the index on task to a log made before it existed", () => {
		raw("CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, ts TEXT NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL, lane TEXT, task TEXT, payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE) STRICT");
		EventLog.open(path).close();
		const db = new Database(path);
		const indexes = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND sql IS NOT NULL").all();
		db.close();
		expect(indexes.map(index => index.name)).toEqual(["events_task"]);
	});
});

describe("EventLogReader.openReadOnly", () => {
	/** The reader's own SQLite connection, as code that reached past its methods would use it. */
	function connection(reader: EventLogReader): Database {
		const db: unknown = Reflect.get(reader, "db");
		if (!(db instanceof Database)) throw new Error("the reader keeps its connection as db");
		return db;
	}

	test("refuses a path where no log exists, and creates nothing there", () => {
		expect(() => EventLogReader.openReadOnly(path)).toThrow(new EventLogError(`no event log at ${path}`));
		expect(readdirSync(dir)).toEqual([]);
	});

	test("refuses a file that isn't an SQLite database, an empty one included, and creates nothing beside it", () => {
		for (const content of ["", "not a database at all"]) {
			writeFileSync(path, content);
			expect(() => EventLogReader.openReadOnly(path)).toThrow(new EventLogError(`not an event log: ${path} is not an SQLite database`));
			expect(readdirSync(dir)).toEqual(["events.db"]);
		}
	});

	test("refuses a database that holds no event log, and leaves the WAL file it made, which a writer may use", () => {
		raw("CREATE TABLE other (a)");
		rmSync(`${path}-wal`, { force: true });
		rmSync(`${path}-shm`, { force: true });
		expect(() => EventLogReader.openReadOnly(path)).toThrow(/^cannot read the event log at .*no such table: events/);
		expect(existsSync(`${path}-wal`)).toBe(true);
	});

	test("says no log is there only when no file is", () => {
		expect(() => EventLogReader.openReadOnly(path)).toThrow(NoEventLogError);
		writeFileSync(path, "x");
		const error = (() => {
			try {
				EventLogReader.openReadOnly(path);
			} catch (thrown) {
				return thrown;
			}
		})();
		expect([error instanceof EventLogError, error instanceof NoEventLogError]).toEqual([true, false]);
	});

	test.skipIf(process.getuid?.() === 0)("reports a WAL file it may not create as an event log error", () => {
		seeded();
		raw("PRAGMA wal_checkpoint(TRUNCATE)");
		rmSync(`${path}-wal`, { force: true });
		rmSync(`${path}-shm`, { force: true });
		chmodSync(dir, 0o500);
		try {
			expect(() => EventLogReader.openReadOnly(path)).toThrow(EventLogError);
		} finally {
			chmodSync(dir, 0o700);
		}
	});

	test("its connection refuses every write, whatever the statement", () => {
		const events = seeded();
		const before = readFileSync(path);
		const reader = EventLogReader.openReadOnly(path);
		const db = connection(reader);
		for (const statement of [
			`INSERT INTO events (seq, id, ts, type, actor, lane, task, payload, prev_hash, hash) VALUES (4, 'x', 't', 'a.b', 'me', NULL, NULL, '{}', 'p', 'h')`,
			"UPDATE events SET actor = 'me'",
			"DELETE FROM events",
			"DROP TRIGGER events_no_update",
			"CREATE TABLE other (a)",
			"PRAGMA user_version = 7",
		]) {
			expect(() => db.run(statement)).toThrow(/attempt to write a readonly database/);
		}
		expect("append" in reader).toBe(false);
		reader.close();
		expect(readFileSync(path)).toEqual(before);
		const log = EventLog.open(path);
		expect(log.verify()).toEqual({ ok: true, count: 3 });
		expect([...log.read()]).toEqual(events);
		log.close();
	});

	test("reads what EventLog writes while another connection appends, and holds one view inside snapshot", () => {
		const events = seeded();
		const reader = EventLogReader.openReadOnly(path);
		expect([...reader.read()]).toEqual(events);
		const writer = EventLog.open(path);
		const fourth = writer.append({ type: "task.ended", actor: "agent-1", lane: "lane-0001", task: "task-1", payload: { ok: true } });
		expect([...reader.read()]).toEqual([...events, fourth]);
		expect([...reader.readTask("task-1")].map(event => event.seq)).toEqual([2, 3, 4]);
		expect(reader.verify()).toEqual({ ok: true, count: 4 });
		const seen = reader.snapshot(log => {
			const first = [...log.read()].length;
			writer.append({ type: "task.ended", actor: "agent-1", payload: {} });
			return [first, [...log.read()].length, log.verify()];
		});
		expect(seen).toEqual([4, 4, { ok: true, count: 4 }]);
		expect([...reader.read()].length).toBe(5);
		writer.close();
		reader.close();
	});

	test("opens a log whose WAL files the last writer's close removed, and leaves the log file as it was", () => {
		const events = seeded();
		raw("PRAGMA wal_checkpoint(TRUNCATE)");
		// SQLite removes them when the last connection closes, unless the build keeps them, as macOS's does.
		rmSync(`${path}-wal`, { force: true });
		rmSync(`${path}-shm`, { force: true });
		const before = readFileSync(path);
		const reader = EventLogReader.openReadOnly(path);
		expect([...reader.read()]).toEqual(events);
		reader.close();
		expect(readFileSync(path)).toEqual(before);
	});

	test("opening while a writer has events only in its WAL leaves them there, for both to read", () => {
		const writer = EventLog.open(path);
		const events = sample.map(input => writer.append(input));
		expect(readFileSync(`${path}-wal`).length).toBeGreaterThan(0);
		const reader = EventLogReader.openReadOnly(path);
		expect([...reader.read()]).toEqual(events);
		const fourth = writer.append({ type: "task.ended", actor: "agent-1", payload: {} });
		expect([...reader.read()]).toEqual([...events, fourth]);
		expect([...writer.read()]).toEqual([...events, fourth]);
		expect(reader.verify()).toEqual({ ok: true, count: 4 });
		reader.close();
		writer.close();
	});
});

describe("canonicalJson", () => {
	test("sorts object keys at every depth", () => {
		expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}');
	});

	test("rejects values JSON would drop or cannot represent", () => {
		const holey = [1, , 3];
		const extraProperty = Object.assign([1, 2], { note: "dropped by JSON" });
		const holeAndExtra = Object.assign([1, , 3], { x: 9 });
		const symbolKeyed = { a: 1, [Symbol("s")]: 2 };
		for (const value of [undefined, Number.POSITIVE_INFINITY, 1n, Symbol("s"), new Map(), holey, extraProperty, holeAndExtra, symbolKeyed]) {
			expect(() => canonicalJson(value)).toThrow(TypeError);
		}
	});
});
