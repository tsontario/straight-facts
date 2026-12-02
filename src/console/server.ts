import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { loadApprovers } from "../control-plane/roster";
import { EventLogError, NoEventLogError, type EventLog, type LoggedEvent } from "../event-log/event-log";
import { raiseHaltAsApprover } from "../halt/halt";
import { CheckoutError, loadCheckout } from "../read-model/checkout";
import { readInput } from "../read-model/input";
import { ReplayError } from "../read-model/log";
import { flow, halt, home, lane, ledger, ProjectionError, rules, task, type ReadModelInput } from "../read-model/projections";
import type { LedgerFilter } from "../read-model/types";
import type { Html } from "./html";
import { errorPage, faviconSvg, flowPage, homePage, lanePage, ledgerPage, missingLogPage, rulesPage, stopPage, taskPage, type FaultPart, type Frame, type HaltResult, type Room } from "./render";
import { isRecord } from "../util/guards";
import { headline, sentenceCase, unreadableWords } from "../read-model/phrasebook";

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
export const MAX_BODY = 16_384;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	// Not no-referrer: with it, a browser sends the Stop form with `Origin: null`, and the halt is refused.
	"referrer-policy": "same-origin",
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

/**
 * What the server could read: the read model's input; no log at all, which means nothing
 * has been recorded; or a fault, a log or checkout that exists and can't be read, which is
 * never shown as "nothing recorded" (L-0003).
 */
type State = { readonly kind: "read"; readonly read: ReadModelInput } | { readonly kind: "missing" } | { readonly kind: "fault"; readonly part: FaultPart; readonly message: string };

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
		// Home replaced the Desk and the Vision (decision 0008 §4): their addresses lead there.
		if (url.pathname === "/desk" || url.pathname === "/vision") return new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, location: `/${url.search}` } });
		const at = eventParam(url, "at");
		if (url.pathname === "/console.css") return new Response(stylesheet, { headers: { ...SECURITY_HEADERS, "content-type": "text/css; charset=utf-8" } });
		if (url.pathname === "/favicon.svg") {
			const state = await readState(at);
			// A state that can't be read needs the approver (decision 0008 §1): the lamp is blue, never idle.
			const color = state.kind === "read" ? flow(state.read).lamp.color : state.kind === "fault" ? "blue" : undefined;
			return new Response(faviconSvg(color), { headers: { ...SECURITY_HEADERS, "content-type": "image/svg+xml" } });
		}
		const api = /^\/api\/(.+)\.json$/.exec(url.pathname)?.[1];
		if (api !== undefined) return json(api, url, at);
		return page(url, at);
	}

	/** The same JSON `factctl <room> --json` prints for the same log and position. */
	async function json(room: string, url: URL, at: number | undefined): Promise<Response> {
		const respond = (status: number, body: unknown): Response => new Response(`${JSON.stringify(body, null, 2)}\n`, { status, headers: { ...SECURITY_HEADERS, "content-type": "application/json" } });
		try {
			const parts = room.split("/");
			const [kind, id] = parts;
			if (room === "rules") return respond(200, rules(await loadCheckout(options.checkoutRoot)));
			const single = parts.length === 1;
			const named = parts.length === 2 && id !== undefined && id !== "";
			if (!((single && ["home", "flow", "halt", "ledger"].includes(kind ?? "")) || (named && (kind === "lane" || kind === "task")))) return respond(404, { error: "no such room" });
			const read = await readInput({ ...options, at });
			if (kind === "home") return respond(200, home(read));
			if (kind === "flow") return respond(200, flow(read));
			if (kind === "halt") return respond(200, halt(read));
			if (kind === "ledger") return respond(200, ledger(read.log, ledgerFilter(url, undefined)));
			if (kind === "lane") return respond(200, lane(read, decodeURIComponent(id ?? "")));
			return respond(200, task(read, decodeURIComponent(id ?? "")));
		} catch (error) {
			if (error instanceof NoEventLogError || error instanceof ProjectionError) return respond(404, { error: error.message });
			if (error instanceof ReplayError) return respond(400, { error: error.message });
			if (error instanceof EventLogError || error instanceof CheckoutError) return respond(500, { error: error.message });
			throw error;
		}
	}

	async function page(url: URL, at: number | undefined): Promise<Response> {
		const path = url.pathname;
		if (path === "/stop") return stop(url, at);
		if (path === "/rules") {
			const state = await readState(at);
			try {
				return html(rulesPage(frameOf(state, at), rules(await loadCheckout(options.checkoutRoot))));
			} catch (error) {
				if (!(error instanceof CheckoutError)) throw error;
				return html(faultPage(at, "checkout", error.message), 500);
			}
		}
		const room = roomOf(path);
		const state = await readState(at);
		if (state.kind === "fault") return html(faultPage(at, state.part, state.message), 500);
		const frame = frameOf(state, at);
		if (room === undefined) return html(errorPage(frame, "Nothing here", "No room has this address."), 404);
		if (state.kind === "missing") return html(missingLogPage(frame, room));
		const { read } = state;
		try {
			if (path === "/") return html(homePage(frame, home(read)));
			if (path === "/flow") return html(flowPage(frame, frame.flow ?? flow(read)));
			if (path === "/ledger") return html(ledgerPage(frame, ledger(read.log, ledgerFilter(url, LEDGER_PAGE))));
			const id = decodeURIComponent(path.split("/")[2] ?? "");
			if (room === "lane") return html(lanePage(frame, lane(read, id)));
			return html(taskPage(frame, task(read, id)));
		} catch (error) {
			if (error instanceof ProjectionError) return html(errorPage(frame, "Not found", error.message), 404);
			throw error;
		}
	}

	async function readState(at: number | undefined): Promise<State> {
		try {
			return { kind: "read", read: await readInput({ ...options, at }) };
		} catch (error) {
			if (error instanceof NoEventLogError) return { kind: "missing" };
			if (error instanceof ReplayError) throw new Refusal(400, error.message);
			if (error instanceof EventLogError) return { kind: "fault", part: "log", message: error.message };
			if (error instanceof CheckoutError) return { kind: "fault", part: "checkout", message: error.message };
			throw error;
		}
	}

	function frameOf(state: State, at: number | undefined): Frame {
		if (state.kind === "read") return { flow: flow(state.read), at };
		return state.kind === "fault" ? { flow: undefined, at, fault: state.message } : { flow: undefined, at };
	}

	/** A log or checkout that can't be read is one thing that needs the approver (decision 0008 §1), and the only one that can be shown. */
	function faultPage(at: number | undefined, part: FaultPart, message: string): Html {
		return errorPage({ flow: undefined, at, fault: message }, headline(1), `${unreadableWords(part)} ${sentenceCase(message)}. Nothing on this console shows the factory until it can be read. The Stop page says whether a halt can still be raised.`);
	}

	/**
	 * The Stop page. A halt needs only the roster and a log it can write (L-0005): when the
	 * checkout can't be read, the page still offers the halt, with a scope typed in; when the
	 * log can't be read, it says a halt may not be recordable either. `?raised=<event>` shows
	 * the halt a POST just recorded, which the POST redirects to.
	 */
	async function stop(url: URL, at: number | undefined, result?: HaltResult): Promise<Response> {
		const status = result === undefined ? 200 : result.kind === "refused" ? 400 : 500;
		const state = await readState(at);
		if (state.kind === "fault") return html(stopPage(frameOf(state, at), { part: state.part, unread: state.message }, token, result), status);
		let read: ReadModelInput;
		if (state.kind === "missing") {
			try {
				// Nothing is recorded yet: the factory and every chartered lane are offered.
				read = { log: { events: [], at: 0, head: 0, chain: { ok: true, count: 0 } }, checkout: await loadCheckout(options.checkoutRoot), asOf: options.now() };
			} catch (error) {
				if (!(error instanceof CheckoutError)) throw error;
				return html(stopPage({ flow: undefined, at, fault: error.message }, { part: "checkout", unread: error.message }, token, result), status);
			}
			return html(stopPage({ flow: undefined, at }, halt(read), token, result), status);
		}
		read = state.read;
		const projection = halt(read);
		const raised = eventParam(url, "raised");
		const event = raised === undefined ? undefined : read.log.events.find(candidate => candidate.seq === raised && candidate.type === "halt.raised");
		const scope = event !== undefined && isRecord(event.payload) ? event.payload.scope : undefined;
		const shown: HaltResult | undefined = result ?? (event === undefined ? undefined : { kind: "raised", event, inForce: projection.inForce.some(entry => entry.scope === scope) });
		return html(stopPage(frameOf(state, at), projection, token, shown), status);
	}

	/**
	 * A halt from the Stop page: its own origin, its token, then the halt's own checks. A
	 * raised halt is answered with a redirect to the Stop page, so reloading it sends nothing.
	 * Whatever fails, the page says what it is known to have done, and nothing more.
	 */
	async function raise(request: Request): Promise<Response> {
		if (request.headers.get("origin") !== origin) throw new Refusal(403, "a halt is accepted only from this console's own Stop page");
		if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) throw new Refusal(415, "a halt is sent as the Stop page's form");
		const form = new URLSearchParams(await request.text());
		if (!sameToken(form.get("token") ?? "", token)) throw new Refusal(403, "a halt needs the token this console's Stop page carries");
		const scope = (form.get("scope") ?? "").trim();
		const by = (form.get("by") ?? "").trim();
		const reason = form.get("reason") ?? "";
		const stopUrl = new URL(`${origin}/stop`);
		const refuse = (message: string): Promise<Response> => stop(stopUrl, undefined, { kind: "refused", message });
		// Only the roster, as the halt command reads it: a charter or budget file that fails to
		// load must not keep a halt from being raised (L-0005).
		let approvers: ReadonlySet<string>;
		try {
			approvers = await loadApprovers(join(options.checkoutRoot, "APPROVERS.md"));
		} catch (error) {
			return refuse(`the approver roster can't be read, so no handle can be checked: ${messageOf(error)}`);
		}
		let log: EventLog;
		let before: number;
		try {
			log = options.openLog();
			before = log.head();
		} catch (error) {
			return refuse(`a halt is recorded in the event log, and the log can't be written: ${messageOf(error)}. When it can, raise the halt here or with bun src/halt/cli.ts`);
		}
		let failure: string | undefined;
		try {
			await raiseHaltAsApprover({ log, approvers, haltDir: options.haltDir }, scope, by, reason);
		} catch (error) {
			failure = messageOf(error);
		}
		// The halt this request recorded, if it got that far: raiseHalt records before it kills.
		let recorded: LoggedEvent | undefined;
		try {
			recorded = [...log.read(before + 1)].find(event => event.type === "halt.raised" && event.actor === by);
		} catch (error) {
			return stop(stopUrl, undefined, { kind: "unknown", message: `${failure === undefined ? "" : `${failure}; and `}the log can't be read back: ${messageOf(error)}` });
		} finally {
			log.close();
		}
		if (recorded === undefined) return refuse(failure ?? "nothing was recorded");
		if (failure !== undefined) return stop(stopUrl, undefined, { kind: "partial", event: recorded, message: failure });
		return new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, location: `/stop?raised=${recorded.seq}` } });
	}

	return {
		url: `${origin}/`,
		port: server.port ?? 0,
		token,
		stop: () => server.stop(true),
	};
}

function html(body: Html, status = 200): Response {
	return new Response(body.toString(), { status, headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" } });
}

/** Compares in constant time, so the answer's timing says nothing of the token. */
function sameToken(given: string, token: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function roomOf(path: string): Room | undefined {
	if (path === "/") return "home";
	if (path === "/flow") return "flow";
	if (path === "/ledger") return "ledger";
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

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
