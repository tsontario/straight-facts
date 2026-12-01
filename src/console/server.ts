import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { loadApprovers } from "../control-plane/roster";
import { EventLogError, type EventLog } from "../event-log/event-log";
import { HaltError, raiseHaltAsApprover } from "../halt/halt";
import { CheckoutError, loadCheckout, type Checkout } from "../read-model/checkout";
import { readInput } from "../read-model/input";
import { ReplayError } from "../read-model/log";
import { desk, floor, halt, lane, ledger, ProjectionError, rules, task, type ReadModelInput } from "../read-model/projections";
import type { LedgerFilter } from "../read-model/types";
import type { Html } from "./html";
import { deskPage, errorPage, faviconSvg, floorPage, lanePage, ledgerPage, missingLogPage, rulesPage, stopPage, taskPage, type Frame, type HaltResult, type Room } from "./render";

/**
 * The console's server (decision 0005 §3): it serves the read model's projections as
 * pages, and as the JSON `factctl <room> --json` prints, on loopback only. The one thing
 * it writes is a halt, through `raiseHaltAsApprover` in `src/halt/`, exactly as
 * `factctl halt` does. It holds no credential.
 *
 * Its guards:
 * - it listens on 127.0.0.1 only;
 * - it refuses any request whose `Host` is not its own address and port, which defeats
 *   DNS rebinding;
 * - it answers GET, and POST to /stop only. A halt needs an `Origin` of its own and the
 *   token it issued when it started, which only its own Stop page carries;
 * - its content security policy lets a page load only from itself and run no script.
 */

export const DEFAULT_PORT = 7151;
const HOST = "127.0.0.1";
/** The ledger page shows the newest this many events unless asked for another number. */
const LEDGER_PAGE = 100;
/** Larger than the Stop form ever sends. */
const MAX_BODY = 16_384;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"cache-control": "no-store",
	"x-frame-options": "DENY",
};

export interface ConsoleOptions {
	/** 0 picks a free port. */
	readonly port: number;
	readonly logPath: string;
	readonly haltDir: string;
	/** Opens the log for writing; only a halt calls it. */
	readonly openLog: () => EventLog;
	readonly checkoutRoot: string;
	readonly now: () => Date;
}

export interface RunningConsole {
	readonly url: string;
	readonly port: number;
	/** The halt token, which the Stop page carries. */
	readonly token: string;
	stop(): Promise<void>;
}

/** Thrown for a request the server refuses, with the status it answers. */
class Refusal extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export function startConsole(options: ConsoleOptions): RunningConsole {
	const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
	const stylesheet = Bun.file(join(import.meta.dir, "console.css"));
	let own = "";
	const server = Bun.serve({
		hostname: HOST,
		port: options.port,
		maxRequestBodySize: MAX_BODY,
		fetch: async request => {
			try {
				return await handle(request);
			} catch (error) {
				if (error instanceof Refusal) return text(error.status, `refused: ${error.message}\n`);
				throw error;
			}
		},
		error: () => text(500, "the console failed to answer this request\n"),
	});
	own = `${HOST}:${server.port}`;
	const origin = `http://${own}`;

	async function handle(request: Request): Promise<Response> {
		if (request.headers.get("host") !== own) throw new Refusal(421, "this server answers only to its own address");
		const url = new URL(request.url);
		if (request.method === "POST" && url.pathname === "/stop") return raise(request);
		if (request.method !== "GET") throw new Refusal(405, "the console only reads, except a halt from its Stop page");
		const at = eventParam(url, "at");
		if (url.pathname === "/console.css") return new Response(stylesheet, { headers: { ...SECURITY_HEADERS, "content-type": "text/css; charset=utf-8" } });
		if (url.pathname === "/favicon.svg") {
			const read = await readOrMissing(at);
			return new Response(faviconSvg(read ? floor(read).lamp.color : undefined), { headers: { ...SECURITY_HEADERS, "content-type": "image/svg+xml" } });
		}
		const api = /^\/api\/(.+)\.json$/.exec(url.pathname)?.[1];
		if (api !== undefined) return json(api, url, at);
		return page(url, at);
	}

	/** The same JSON `factctl <room> --json` prints for the same log and position. */
	async function json(room: string, url: URL, at: number | undefined): Promise<Response> {
		const respond = (status: number, body: unknown): Response => new Response(`${JSON.stringify(body, null, 2)}\n`, { status, headers: { ...SECURITY_HEADERS, "content-type": "application/json" } });
		try {
			if (room === "rules") return respond(200, rules(await loadCheckout(options.checkoutRoot)));
			const read = await readInput({ ...options, at });
			const [kind, id] = room.split("/", 2);
			if (kind === "floor" && id === undefined) return respond(200, floor(read));
			if (kind === "desk" && id === undefined) return respond(200, desk(read));
			if (kind === "halt" && id === undefined) return respond(200, halt(read));
			if (kind === "ledger" && id === undefined) return respond(200, ledger(read.log, ledgerFilter(url, undefined)));
			if (kind === "lane" && id !== undefined) return respond(200, lane(read, decodeURIComponent(id)));
			if (kind === "task" && id !== undefined) return respond(200, task(read, decodeURIComponent(id)));
			return respond(404, { error: "no such room" });
		} catch (error) {
			if (error instanceof EventLogError || error instanceof ProjectionError) return respond(404, { error: error.message });
			if (error instanceof ReplayError) return respond(400, { error: error.message });
			if (error instanceof CheckoutError) return respond(500, { error: error.message });
			throw error;
		}
	}

	async function page(url: URL, at: number | undefined, result?: HaltResult): Promise<Response> {
		const path = url.pathname;
		const respond = (body: Html, status = 200): Response => new Response(body.toString(), { status, headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" } });
		if (path === "/stop") return stop(at, result, respond);
		let read: ReadModelInput | undefined;
		let checkout: Checkout;
		try {
			read = await readOrMissing(at);
			checkout = read?.checkout ?? (await loadCheckout(options.checkoutRoot));
		} catch (error) {
			if (!(error instanceof CheckoutError)) throw error;
			return respond(errorPage({ floor: undefined, at, unread: "checkout not read" }, "The checkout can't be read", `${error.message}. The Stop page still raises a halt.`), 500);
		}
		const frame: Frame = { floor: read ? floor(read) : undefined, at };
		if (path === "/rules") return respond(rulesPage(frame, rules(checkout)));
		const room = roomOf(path);
		if (room === undefined) return respond(errorPage(frame, "Nothing here", "No room has this address."), 404);
		if (!read) return respond(missingLogPage(frame, room));
		try {
			if (path === "/") return respond(floorPage(frame, frame.floor ?? floor(read)));
			if (path === "/desk") return respond(deskPage(frame, desk(read)));
			if (path === "/ledger") return respond(ledgerPage(frame, ledger(read.log, ledgerFilter(url, LEDGER_PAGE))));
			const id = decodeURIComponent(path.split("/")[2] ?? "");
			if (room === "lane") return respond(lanePage(frame, lane(read, id)));
			return respond(taskPage(frame, task(read, id)));
		} catch (error) {
			if (error instanceof ProjectionError) return respond(errorPage(frame, "Not found", error.message), 404);
			throw error;
		}
	}

	/** The read model's input, or undefined when there is no log yet; an event the log doesn't hold is refused. */
	async function readOrMissing(at: number | undefined): Promise<ReadModelInput | undefined> {
		try {
			return await readInput({ ...options, at });
		} catch (error) {
			if (error instanceof EventLogError) return undefined;
			if (error instanceof ReplayError) throw new Refusal(400, error.message);
			throw error;
		}
	}

	/**
	 * The Stop page. A halt works without the rest of the factory (L-0005): when the log or
	 * the checkout can't be read, the page still offers the halt, with a scope typed in, and
	 * says why it can't show what is in force.
	 */
	async function stop(at: number | undefined, result: HaltResult | undefined, respond: (body: Html, status?: number) => Response): Promise<Response> {
		const status = result?.ok === false ? 400 : 200;
		let read: ReadModelInput | undefined;
		try {
			read = await readOrMissing(at);
			if (!read) {
				// Nothing is recorded yet: the factory and every chartered lane are offered.
				read = { log: { events: [], at: 0, head: 0, chain: { ok: true, count: 0 } }, checkout: await loadCheckout(options.checkoutRoot), asOf: options.now() };
				return respond(stopPage({ floor: undefined, at }, halt(read), token, result), status);
			}
		} catch (error) {
			if (error instanceof Refusal) throw error;
			const unread = error instanceof Error ? error.message : String(error);
			return respond(stopPage({ floor: undefined, at, unread: "factory state not read" }, { unread }, token, result), status);
		}
		return respond(stopPage({ floor: floor(read), at }, halt(read), token, result), status);
	}

	/** A halt from the Stop page: its own origin, its token, then the halt's own checks. */
	async function raise(request: Request): Promise<Response> {
		if (request.headers.get("origin") !== origin) throw new Refusal(403, "a halt is accepted only from this console's own Stop page");
		if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) throw new Refusal(415, "a halt is sent as the Stop page's form");
		const form = new URLSearchParams(await request.text());
		if (!sameToken(form.get("token") ?? "", token)) throw new Refusal(403, "a halt needs the token this console's Stop page carries");
		const scope = (form.get("scope") ?? "").trim();
		const by = (form.get("by") ?? "").trim();
		const reason = form.get("reason") ?? "";
		let result: HaltResult;
		// Only the roster, as the halt command reads it: a charter or budget file that fails to
		// load must not keep a halt from being raised (L-0005).
		const approvers = await loadApprovers(join(options.checkoutRoot, "APPROVERS.md"));
		const log = options.openLog();
		try {
			const { killed } = await raiseHaltAsApprover({ log, approvers, haltDir: options.haltDir }, scope, by, reason);
			result = { ok: true, scope: scope.startsWith("repo:") ? scope.toLowerCase() : scope, killed: killed.length };
		} catch (error) {
			if (!(error instanceof HaltError)) throw error;
			result = { ok: false, message: error.message };
		} finally {
			log.close();
		}
		return page(new URL(`${origin}/stop`), undefined, result);
	}

	return {
		url: `${origin}/`,
		port: server.port ?? 0,
		token,
		stop: () => server.stop(true),
	};
}

/** Compares in constant time, so the answer's timing says nothing of the token. */
function sameToken(given: string, token: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function roomOf(path: string): Room | undefined {
	if (path === "/") return "floor";
	if (path === "/desk") return "desk";
	if (path === "/ledger") return "ledger";
	if (path === "/stop") return "stop";
	if (/^\/lane\/[^/]+$/.test(path)) return "lane";
	if (/^\/task\/[^/]+$/.test(path)) return "task";
	return undefined;
}

function eventParam(url: URL, name: string): number | undefined {
	const value = url.searchParams.get(name);
	if (value === null || value === "") return undefined;
	if (!/^\d{1,15}$/.test(value)) throw new Refusal(400, `${name} must be a whole number`);
	return Number(value);
}

function ledgerFilter(url: URL, defaultLimit: number | undefined): LedgerFilter {
	const param = (name: string): string | undefined => {
		const value = url.searchParams.get(name);
		return value === null || value === "" ? undefined : value;
	};
	const type = param("type");
	const task = param("task");
	const lane = param("lane");
	const limit = eventParam(url, "limit") ?? defaultLimit;
	return {
		...(type === undefined ? {} : { type }),
		...(task === undefined ? {} : { task }),
		...(lane === undefined ? {} : { lane }),
		...(limit === undefined ? {} : { limit }),
	};
}

function text(status: number, body: string): Response {
	return new Response(body, { status, headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", ...(status === 405 ? { allow: "GET, POST" } : {}) } });
}
