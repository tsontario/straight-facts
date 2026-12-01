import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readSync, writeFileSync } from "node:fs";
import { canonicalJson, type JsonValue } from "./canonical-json";

/**
 * The factory's record of truth (L-0016): an append-only, hash-chained log of
 * events stored in SQLite.
 *
 * The storage itself enforces append-only, for every connection that leaves
 * the triggers in place and enabled: triggers refuse UPDATE and DELETE, and
 * refuse any INSERT that is not the next event in sequence, chained to the
 * newest one (which also blocks `INSERT OR REPLACE`). Each event's hash covers
 * its contents and the previous event's hash, so `verify()` detects an edit
 * made with the triggers removed or disabled, unless
 * the edited event and every event after it were re-hashed. Rewriting or
 * removing the newest events can only be detected against a copy of the
 * latest hash kept somewhere else.
 */

export interface EventInput {
	/** Dotted lowercase name, e.g. `memory.write` or `task.started`. */
	readonly type: string;
	/** Who caused the event: an agent id, an approver's handle, or `control-plane`. */
	readonly actor: string;
	readonly lane?: string;
	readonly task?: string;
	readonly payload: JsonValue;
}

export interface LoggedEvent {
	readonly seq: number;
	readonly id: string;
	readonly ts: string;
	readonly type: string;
	readonly actor: string;
	readonly lane: string | null;
	readonly task: string | null;
	readonly payload: JsonValue;
	readonly prevHash: string;
	readonly hash: string;
}

export type VerifyResult =
	| { readonly ok: true; readonly count: number }
	| { readonly ok: false; readonly seq: number; readonly reason: string };

export interface EventLogOptions {
	/** Clock for event timestamps. Injected so replays and tests are deterministic. */
	readonly now?: () => Date;
	/** Event id generator. */
	readonly newId?: () => string;
}

export class EventLogError extends Error {
	override readonly name = "EventLogError";
}

/** There is no file at the log's path: nothing has been recorded there. Any other failure to read the log is a plain `EventLogError`. */
export class NoEventLogError extends EventLogError {}

/** The first 16 bytes of every SQLite database file. */
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

export const GENESIS_HASH = "0".repeat(64);

const TYPE_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
	seq       INTEGER PRIMARY KEY,
	id        TEXT    NOT NULL UNIQUE,
	ts        TEXT    NOT NULL,
	type      TEXT    NOT NULL,
	actor     TEXT    NOT NULL,
	lane      TEXT,
	task      TEXT,
	payload   TEXT    NOT NULL,
	prev_hash TEXT    NOT NULL,
	hash      TEXT    NOT NULL UNIQUE
) STRICT;
CREATE INDEX IF NOT EXISTS events_task ON events (task, seq);
CREATE TRIGGER IF NOT EXISTS events_append_only BEFORE INSERT ON events
WHEN NEW.seq IS NOT (SELECT coalesce(max(seq), 0) + 1 FROM events)
	OR NEW.prev_hash IS NOT coalesce((SELECT hash FROM events WHERE seq = NEW.seq - 1), '${GENESIS_HASH}')
	OR EXISTS (SELECT 1 FROM events WHERE id = NEW.id OR hash = NEW.hash)
BEGIN SELECT RAISE(ABORT, 'event log is append-only: INSERT must append the next event'); END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'event log is append-only: UPDATE refused'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'event log is append-only: DELETE refused'); END;
`;

interface EventRow {
	seq: number;
	id: string;
	ts: string;
	type: string;
	actor: string;
	lane: string | null;
	task: string | null;
	payload: string;
	prev_hash: string;
	hash: string;
}

type UnhashedEvent = Omit<LoggedEvent, "hash">;

/** What replaying state from the log needs: its events, in order, from a sequence number. */
export interface EventSource {
	read(fromSeq?: number): Iterable<LoggedEvent>;
}

/**
 * A connection that can only read the log (decision 0005 §1). `EventLog` adds appending.
 */
export class EventLogReader implements EventSource {
	protected readonly db: Database;

	protected constructor(db: Database) {
		this.db = db;
	}

	/**
	 * Opens the log at `path` read-only. It refuses a path where no log exists rather than
	 * create one, and SQLite refuses every write on the connection (SQLITE_OPEN_READONLY).
	 * It reads what other connections append, as they commit it (WAL).
	 *
	 * SQLite on macOS opens a WAL database read-only only if its `-wal` file exists. A
	 * writer's close keeps that file there, but a log copied or restored without it couldn't
	 * be opened. So when there is none, an empty `-wal` file is created, which SQLite reads as
	 * a WAL holding nothing; an existing one is never touched, and none is ever removed: a
	 * writer may already be using it. On Linux SQLite creates the file itself. Before creating
	 * anything, the file must start with SQLite's header, so a file that isn't a database,
	 * or one a writer has created but not yet begun, is refused and nothing is created beside
	 * it. The log file itself is not written.
	 */
	static openReadOnly(path: string): EventLogReader {
		const refuse = (error: unknown): EventLogError => new EventLogError(`cannot read the event log at ${path}: ${error instanceof Error ? error.message : String(error)}`);
		if (!existsSync(path)) throw new NoEventLogError(`no event log at ${path}`);
		let header: Buffer;
		try {
			const file = openSync(path, "r");
			try {
				const buffer = Buffer.alloc(SQLITE_HEADER.length);
				header = buffer.subarray(0, readSync(file, buffer, 0, buffer.length, 0));
			} finally {
				closeSync(file);
			}
		} catch (error) {
			throw refuse(error);
		}
		if (!header.equals(SQLITE_HEADER)) throw new EventLogError(`not an event log: ${path} is not an SQLite database`);
		try {
			writeFileSync(`${path}-wal`, "", { flag: "wx", mode: 0o600 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw refuse(error);
		}
		const db = new Database(path, { readonly: true, strict: true });
		try {
			db.exec("PRAGMA busy_timeout = 5000");
			// Opening is lazy: the first read opens the file and checks it holds the log.
			db.query("SELECT seq FROM events LIMIT 1").get();
			return new EventLogReader(db);
		} catch (error) {
			db.close();
			throw refuse(error);
		}
	}

	/** The newest event's `seq`, 0 for an empty log, whether or not every event before it can be read. */
	head(): number {
		return this.db.query<{ head: number }, []>("SELECT coalesce(max(seq), 0) AS head FROM events").get()?.head ?? 0;
	}

	/**
	 * Runs `read` in one read transaction, so everything it reads is the log as it stood
	 * at one moment, whatever other connections append meanwhile.
	 */
	snapshot<T>(read: (log: this) => T): T {
		return this.db.transaction(() => read(this))();
	}

	/** Yields events in order, starting at `fromSeq`. */
	*read(fromSeq = 1): Generator<LoggedEvent> {
		for (const row of this.#rows(fromSeq)) {
			yield { ...fromRow(row), payload: JSON.parse(row.payload) as JsonValue };
		}
	}

	/**
	 * Yields the events of one task, in order, through the index on `task`: it reads only
	 * that task's rows, however long the log is.
	 */
	*readTask(task: string): Generator<LoggedEvent> {
		const rows = this.db
			.query<EventRow, [string]>("SELECT seq, id, ts, type, actor, lane, task, payload, prev_hash, hash FROM events WHERE task = ? ORDER BY seq")
			.iterate(task);
		for (const row of rows) {
			yield { ...fromRow(row), payload: JSON.parse(row.payload) as JsonValue };
		}
	}

	/**
	 * Recomputes the hash chain from the stored rows and reports the first
	 * event that does not match. See the module comment for what it cannot catch.
	 */
	verify(): VerifyResult {
		let expectedSeq = 1;
		let prevHash = GENESIS_HASH;
		for (const row of this.#rows(1)) {
			if (row.seq !== expectedSeq) {
				return { ok: false, seq: row.seq, reason: `expected seq ${expectedSeq}` };
			}
			if (row.prev_hash !== prevHash) {
				return { ok: false, seq: row.seq, reason: "prev_hash does not match the previous event's hash" };
			}
			let payload: JsonValue;
			let canonical: string;
			try {
				payload = JSON.parse(row.payload) as JsonValue;
				canonical = canonicalJson(payload);
			} catch {
				return { ok: false, seq: row.seq, reason: "payload is not JSON the log accepts" };
			}
			if (canonical !== row.payload) {
				return { ok: false, seq: row.seq, reason: "payload is not stored in canonical form" };
			}
			const { hash, ...unhashed } = fromRow(row);
			if (hashEvent({ ...unhashed, payload }) !== hash) {
				return { ok: false, seq: row.seq, reason: "hash does not match the event's contents" };
			}
			prevHash = hash;
			expectedSeq += 1;
		}
		return { ok: true, count: expectedSeq - 1 };
	}

	close(): void {
		this.db.close();
	}

	#rows(fromSeq: number): IterableIterator<EventRow> {
		return this.db
			.query<EventRow, [number]>(
				"SELECT seq, id, ts, type, actor, lane, task, payload, prev_hash, hash FROM events WHERE seq >= ? ORDER BY seq",
			)
			.iterate(fromSeq);
	}
}

export class EventLog extends EventLogReader {
	readonly #now: () => Date;
	readonly #newId: () => string;

	private constructor(db: Database, options: EventLogOptions) {
		super(db);
		this.#now = options.now ?? (() => new Date());
		this.#newId = options.newId ?? (() => crypto.randomUUID());
	}

	/** Opens the log at `path`, creating it if needed. */
	static open(path: string, options: EventLogOptions = {}): EventLog {
		const db = new Database(path, { create: true, strict: true });
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = FULL");
		db.exec(SCHEMA);
		return new EventLog(db, options);
	}

	/** Validates and appends one event, chaining it to the newest event. */
	append(input: EventInput): LoggedEvent {
		const prepared = prepare(input);
		return this.db.transaction((): LoggedEvent => this.#insertNext(input, prepared)).immediate();
	}

	/**
	 * Appends one event, as `append` does, only if `holds` returns true. `holds` runs inside
	 * the append's IMMEDIATE transaction, so no other connection appends between the check
	 * and the append. Returns the event, or undefined, appending nothing, if `holds`
	 * returned false. `holds` reads the log it is given; it must not append to it.
	 */
	appendIf(input: EventInput, holds: (log: EventLog) => boolean): LoggedEvent | undefined {
		const prepared = prepare(input);
		return this.db.transaction((): LoggedEvent | undefined => (holds(this) ? this.#insertNext(input, prepared) : undefined)).immediate();
	}

	/** Inserts the next event, chained to the newest; the caller holds the write transaction. */
	#insertNext(input: EventInput, { payload, payloadJson }: Prepared): LoggedEvent {
		const last = this.db.query<{ seq: number; hash: string }, []>("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get();
		const event: UnhashedEvent = {
			seq: (last?.seq ?? 0) + 1,
			id: this.#newId(),
			ts: this.#now().toISOString(),
			type: input.type,
			actor: input.actor,
			lane: input.lane ?? null,
			task: input.task ?? null,
			payload,
			prevHash: last?.hash ?? GENESIS_HASH,
		};
		const hash = hashEvent(event);
		this.db
			.query("INSERT INTO events (seq, id, ts, type, actor, lane, task, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run(event.seq, event.id, event.ts, event.type, event.actor, event.lane, event.task, payloadJson, event.prevHash, hash);
		return { ...event, hash };
	}
}

interface Prepared {
	readonly payload: JsonValue;
	readonly payloadJson: string;
}

/** Validates an event, and gives its payload as it is stored. */
function prepare(input: EventInput): Prepared {
	validate(input);
	const payloadJson = canonicalJson(input.payload);
	// Hash what is stored, not the caller's object, so the hash and the stored text cannot drift apart.
	return { payload: JSON.parse(payloadJson) as JsonValue, payloadJson };
}

function validate(input: EventInput): void {
	if (typeof input.type !== "string" || !TYPE_PATTERN.test(input.type)) {
		throw new EventLogError(`invalid event type: ${JSON.stringify(input.type)}`);
	}
	// Lone surrogates would be stored as U+FFFD and break the hash, so text fields must be well-formed.
	if (typeof input.actor !== "string" || input.actor.length === 0 || !input.actor.isWellFormed()) {
		throw new EventLogError("actor must be a non-empty, well-formed string");
	}
	for (const field of ["lane", "task"] as const) {
		const value: unknown = input[field];
		if (value !== undefined && (typeof value !== "string" || value.length === 0 || !value.isWellFormed())) {
			throw new EventLogError(`${field} must be a non-empty, well-formed string when present`);
		}
	}
}

function hashEvent(event: UnhashedEvent): string {
	return new Bun.CryptoHasher("sha256").update(canonicalJson(event)).digest("hex");
}

/** Maps a row to an event, leaving the payload for the caller to parse. */
function fromRow(row: EventRow): Omit<LoggedEvent, "payload"> {
	return {
		seq: row.seq,
		id: row.id,
		ts: row.ts,
		type: row.type,
		actor: row.actor,
		lane: row.lane,
		task: row.task,
		prevHash: row.prev_hash,
		hash: row.hash,
	};
}

/** The `code` a Node or SQLite error carries, if any. */
function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}
