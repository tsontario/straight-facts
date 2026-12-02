import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type EventInput } from "../event-log/event-log";
import { factctl } from "../factctl/factctl";
import { PROXY_PORT } from "../gateway/endpoints";
import { HALT_FILE_NAME } from "../gateway/halt";
import { writeHaltFile } from "../halt/halt";
import { testImage } from "../images/images";
import { loadCheckout } from "../read-model/checkout";
import { readLog } from "../read-model/log";
import { APPROVER, AS_OF, EVENTS, recordLog, VISION_EVENTS, writeCheckout, writeVisionCheckout } from "../read-model/test-support";
import { startTaskNetwork, type TaskNetwork } from "../sandbox/network";
import { startSandbox } from "../sandbox/sandbox";
import { startConsole, type RunningConsole } from "./server";
import { inline, markdown } from "./markdown";
import { findChrome, launchChrome } from "./test-support";

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the console tests in CI");

let dir: string;
let root: string;
let stateDir: string;
let logPath: string;
let haltDir: string;
let running: RunningConsole | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sf-console-"));
	root = join(dir, "checkout");
	stateDir = join(dir, "state");
	logPath = join(stateDir, "events.sqlite");
	haltDir = join(stateDir, "halt");
	writeCheckout(root);
});

afterEach(async () => {
	await running?.stop();
	running = undefined;
	rmSync(dir, { recursive: true, force: true });
});

function context(): { logPath: string; haltDir: string; openLog: () => EventLog; checkoutRoot: string; now: () => Date } {
	// As the control plane's own opener does, the state directory is created when a halt first writes.
	const openLog = (): EventLog => {
		mkdirSync(stateDir, { recursive: true });
		return EventLog.open(logPath);
	};
	return { logPath, haltDir, openLog, checkoutRoot: root, now: () => AS_OF };
}

/** Records `events`, unless null, and starts a console on the log. */
function serve(events: readonly EventInput[] | null = EVENTS): RunningConsole {
	if (events !== null) {
		mkdirSync(stateDir, { recursive: true });
		recordLog(logPath, events);
	}
	running = startConsole({ ...context(), port: 0 });
	return running;
}

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

/** Sends one request over a plain socket, so every header, `Host` included, is exactly what the test says. */
function send(port: number, method: string, path: string, headers: Readonly<Record<string, string>> = {}, body = ""): Promise<Answer> {
	const all: Record<string, string> = { host: `127.0.0.1:${port}`, connection: "close", ...headers };
	if (body !== "") all["content-length"] = String(Buffer.byteLength(body));
	const head = [`${method} ${path} HTTP/1.1`, ...Object.entries(all).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n");
	const { promise, resolve, reject } = Promise.withResolvers<Answer>();
	const chunks: Buffer[] = [];
	// Written, not ended: a half-closed request is dropped before it is answered.
	const socket = connect(port, "127.0.0.1", () => socket.write(head + body));
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	// A server may answer and then reset a connection whose body it won't read: what arrived is the answer.
	socket.on("error", error => (chunks.length > 0 ? resolve(parseAnswer(Buffer.concat(chunks))) : reject(error)));
	socket.on("end", () => resolve(parseAnswer(Buffer.concat(chunks))));
	return promise;
}

function parseAnswer(raw: Buffer): Answer {
	const split = raw.indexOf("\r\n\r\n");
	const [status = "", ...lines] = raw.subarray(0, split).toString("latin1").split("\r\n");
	const parsed: Record<string, string> = {};
	for (const line of lines) {
		const at = line.indexOf(":");
		parsed[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim();
	}
	let rest = raw.subarray(split + 4);
	if (parsed["transfer-encoding"] === "chunked") {
		const parts: Buffer[] = [];
		for (;;) {
			const end = rest.indexOf("\r\n");
			const size = Number.parseInt(rest.subarray(0, end).toString("latin1"), 16);
			if (!(size > 0)) break;
			parts.push(rest.subarray(end + 2, end + 2 + size));
			rest = rest.subarray(end + 2 + size + 2);
		}
		rest = Buffer.concat(parts);
	}
	return { status: Number(status.split(" ")[1]), headers: parsed, body: rest.toString("utf8") };
}

const get = (console: RunningConsole, path: string, headers?: Record<string, string>): Promise<Answer> => send(console.port, "GET", path, headers);
const NOT_RECORDED_TEXT = "not recorded";
/** A page as it shows before anyone opens a fold: every raw-facts `<details>` taken out. */
const unfolded = (body: string): string => body.replace(/<details class="raw">[\s\S]*?<\/details>/g, "");
/** The words a page shows, without its tags and their attributes. */
const visibleText = (body: string): string => body.replace(/<[^>]*>/g, " ");

/** The token in the Stop page's form, as a browser would send it. */
async function tokenFromStopPage(console: RunningConsole): Promise<string> {
	const page = await get(console, "/stop");
	return /<input type="hidden" name="token" value="([0-9a-f]+)">/.exec(page.body)?.[1] ?? "";
}

function haltForm(console: RunningConsole, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Answer> {
	return send(console.port, "POST", "/stop", { origin: `http://127.0.0.1:${console.port}`, "content-type": "application/x-www-form-urlencoded", ...headers }, new URLSearchParams(fields).toString());
}

/** Every file in the state directory, so a test can show nothing was written. */
function stateFiles(): Record<string, Buffer> {
	const files: Record<string, Buffer> = {};
	const walk = (path: string, name: string): void => {
		if (!existsSync(path)) return;
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (entry.isDirectory()) walk(join(path, entry.name), `${name}${entry.name}/`);
			else files[`${name}${entry.name}`] = readFileSync(join(path, entry.name));
		}
	};
	walk(stateDir, "");
	return files;
}

const ROOMS = ["/", "/flow", "/lane/lane-a", "/lane/lane-b", "/lane/lane-c", "/task/t-1", "/task/t-2", "/task/t-3", "/ledger", "/ledger?task=t-1&type=model.reserved", "/rules", "/stop", "/?at=8", "/flow?at=8", "/task/t-1?at=8", "/ledger?at=4"];
/**
 * The scope a guard test asks to halt: a repository no container carries. Were a guard to
 * fail, as under a mutant, the halt would stop nothing outside the test.
 */
const GUARD_SCOPE = `repo:sf-console-test/guard-${process.pid}`;


describe("the console's guards", () => {
	test("listens on loopback only", async () => {
		const console = serve();
		expect(console.url).toBe(`http://127.0.0.1:${console.port}/`);
		expect((await get(console, "/")).status).toBe(200);
		const others = Object.values(networkInterfaces())
			.flat()
			.filter(address => address !== undefined && !address.internal && address.family === "IPv4")
			.map(address => address?.address ?? "");
		for (const host of ["::1", ...others]) {
			const outcome = await new Promise<string>(resolve => {
				const socket = connect(console.port, host, () => {
					socket.destroy();
					resolve("connected");
				});
				socket.on("error", error => resolve(String((error as NodeJS.ErrnoException).code)));
			});
			expect([host, outcome]).toEqual([host, expect.not.stringMatching(/^connected$/)]);
		}
	});

	test("refuses a request whose Host is not its own address and port", async () => {
		const console = serve();
		for (const host of ["evil.example", `evil.example:${console.port}`, `localhost:${console.port}`, `127.0.0.1:${console.port + 1}`, "127.0.0.1"]) {
			const answer = await get(console, "/", { host });
			expect([host, answer.status, answer.body]).toEqual([host, 421, "refused: this server answers only to its own address\n"]);
		}
		const api = await get(console, "/api/home.json", { host: "evil.example" });
		expect(api.status).toBe(421);
	});

	test("answers GET only, and POST only to /stop", async () => {
		const console = serve();
		for (const [method, path] of [["PUT", "/"], ["DELETE", "/stop"], ["PATCH", "/ledger"], ["OPTIONS", "/"], ["HEAD", "/"], ["POST", "/"], ["POST", "/api/halt.json"]] as const) {
			const answer = await send(console.port, method, path);
			expect([method, path, answer.status]).toEqual([method, path, 405]);
		}
	});

	test("accepts a halt only with its own Origin, its form, and the token its Stop page carries", async () => {
		const console = serve();
		const token = await tokenFromStopPage(console);
		expect(token).toMatch(/^[0-9a-f]{64}$/);
		const fields = { token, scope: GUARD_SCOPE, by: APPROVER, reason: "" };
		const before = stateFiles();
		const cases: [string, Promise<Answer>, number][] = [
			["no Origin", send(console.port, "POST", "/stop", { "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams(fields).toString()), 403],
			["a foreign Origin", haltForm(console, fields, { origin: "http://evil.example" }), 403],
			["localhost as Origin", haltForm(console, fields, { origin: `http://localhost:${console.port}` }), 403],
			["another loopback port as Origin", haltForm(console, fields, { origin: `http://127.0.0.1:${console.port + 1}` }), 403],
			["the Origin \"null\"", haltForm(console, fields, { origin: "null" }), 403],
			["no token", haltForm(console, { ...fields, token: "" }), 403],
			["a wrong token", haltForm(console, { ...fields, token: `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}` }), 403],
			["a longer token", haltForm(console, { ...fields, token: `${token}0` }), 403],
			["JSON instead of the form", haltForm(console, fields, { "content-type": "application/json" }), 415],
			["a foreign Host", haltForm(console, fields, { host: "evil.example" }), 421],
		];
		for (const [name, answer, status] of cases) {
			expect([name, (await answer).status]).toEqual([name, status]);
		}
		expect(stateFiles()).toEqual(before);
	});

	test("refuses a body larger than the Stop form ever sends, recording nothing", async () => {
		const console = serve();
		const token = await tokenFromStopPage(console);
		const before = stateFiles();
		// The server answers 413 and may cut the connection while the body is still being sent; either way nothing gets through.
		const answer = await haltForm(console, { token, scope: GUARD_SCOPE, by: APPROVER, reason: "x".repeat(17_000) }).catch((error: NodeJS.ErrnoException) => ({ status: 0, headers: {}, body: String(error.code) }));
		expect([413, 0]).toContain(answer.status);
		if (answer.status === 0) expect(["ECONNRESET", "EPIPE"]).toContain(answer.body);
		expect(stateFiles()).toEqual(before);
	});

	test("a halt recorded whose kill then fails says so, and doesn't claim nothing was raised", async () => {
		const console = serve();
		const token = await tokenFromStopPage(console);
		const saved = process.env.DOCKER_HOST;
		// The docker client can't reach any daemon at this socket, so the kill fails after the halt is recorded.
		process.env.DOCKER_HOST = `unix://${join(dir, "no-docker.sock")}`;
		let answer: Answer;
		try {
			answer = await haltForm(console, { token, scope: `repo:sf-console-test/partial-${process.pid}`, by: APPROVER, reason: "" });
		} finally {
			if (saved === undefined) delete process.env.DOCKER_HOST;
			else process.env.DOCKER_HOST = saved;
		}
		expect(answer.status).toBe(500);
		expect(answer.body).toContain(`, and recorded (event ${readLog(logPath).head}). But it did not finish: docker ps failed`);
		expect(answer.body).not.toContain("No halt raised");
		expect(readLog(logPath).events.at(-1)?.type).toBe("halt.raised");
	});

	test("a halt the halt refuses records nothing, and says why", async () => {
		const console = serve();
		const token = await tokenFromStopPage(console);
		const before = stateFiles();
		for (const [fields, message] of [
			[{ scope: "lane:Not_A_Lane", by: APPROVER }, "not a halt scope"],
			[{ scope: GUARD_SCOPE, by: "@nobody" }, "@nobody is not an approver"],
			[{ scope: GUARD_SCOPE, by: "control-plane" }, "control-plane is reserved for the control plane"],
		] as const) {
			const answer = await haltForm(console, { ...fields, token, reason: "" });
			expect(answer.status).toBe(400);
			expect(answer.body).toContain(`No halt raised: ${message}`);
		}
		expect(stateFiles()).toEqual(before);
	});

	test("every request but a halt leaves the state directory as it was", async () => {
		const console = serve();
		// The first read may create an empty WAL file where the last writer's close removed it.
		await get(console, "/");
		const before = stateFiles();
		const token = await tokenFromStopPage(console);
		const paths = [...ROOMS, "/console.css", "/favicon.svg", "/favicon.svg?at=3", "/nowhere", "/lane/lane-z", "/task/t-9", "/?at=99", "/?at=x", "/ledger?limit=x"];
		const api = ["/api/home.json", "/api/flow.json", "/api/halt.json", "/api/rules.json", "/api/ledger.json?type=halt.raised", "/api/lane/lane-a.json", "/api/task/t-1.json", "/api/flow.json?at=8", "/api/nothing.json"];
		await get(console, "/desk");
		await get(console, "/vision");
		for (const path of [...paths, ...api]) await get(console, path);
		for (const method of ["PUT", "DELETE", "PATCH", "POST"]) await send(console.port, method, "/", {}, "scope=factory");
		await haltForm(console, { token: "", scope: GUARD_SCOPE, by: APPROVER });
		await haltForm(console, { token, scope: GUARD_SCOPE, by: APPROVER }, { origin: "http://evil.example" });
		await haltForm(console, { token, scope: "nowhere", by: APPROVER });
		expect(stateFiles()).toEqual(before);
		expect(readLog(logPath).head).toBe(EVENTS.length);
	});

	test("every response carries the console's policies: self only, no script, no framing, no caching, a referrer kept to itself", async () => {
		const console = serve();
		const expected = {
			"content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
			"x-content-type-options": "nosniff",
			// A browser sends a form with `Origin: null` under no-referrer, and the halt would be refused.
			"referrer-policy": "same-origin",
			"cache-control": "no-store",
			"x-frame-options": "DENY",
		};
		for (const path of [...ROOMS, "/console.css", "/favicon.svg", "/api/home.json", "/api/flow.json", "/desk", "/nowhere"]) {
			const { headers } = await get(console, path);
			expect([path, Object.fromEntries(Object.keys(expected).map(name => [name, headers[name]]))]).toEqual([path, expected]);
		}
		expect((await get(console, "/", { host: "evil.example" })).headers["referrer-policy"]).toBe("same-origin");
	});
});

describe("the console's rooms", () => {
	test("every room renders from a recorded log, in plain words, with what the log lacks folded as not recorded", async () => {
		const console = serve();
		const queued = '<abbr class="term" title="Recorded by the approver and waiting for a session to start work on it.">Queued</abbr>';
		const expected: Record<string, readonly string[]> = {
			"/": [
				"<h1>3 things need you</h1>",
				"t-1 asks you to approve: raise the task&#39;s budget by $1 and 1000 tokens.",
				"<code class=\"reply\">/approve until YYYY-MM-DD</code>",
				"no expiry until granted",
				"The Beta lane&#39;s wall-clock window is not given, so every task for it is refused.",
				"<h2>Moving now</h2>",
				"<h2>Waiting to start</h2>",
				"Queued tasks start when the orchestrator runs (bun src/orchestrator/cli.ts start).",
				"Every event is in the Ledger",
				"Alpha</a>",
				"Raised, no answer recorded (1)",
				"Repin the sandbox image?",
				"&quot;age_days&quot;: 40",
				"Printed by <code>bun src/factctl/factctl.ts home</code>",
			],
			"/flow": ["Flow", "lane-a", queued, "Write the alpha docs.", "A halt of lane lane-b is in force, raised by", "3 things need you: see Home", "54</span> <span class=\"dim\">days left", "<span class=\"num\">$0.15 of $100.00</span>", "Printed by <code>bun src/factctl/factctl.ts flow</code>"],
			"/lane/lane-a": ["Alpha works.", "Nothing yet.", "Make alpha.", "Alpha only.", "12</span> <span class=\"dim\">days left", "Not recorded yet: breaker state and recent defects"],
			"/task/t-1": ["Write the alpha docs.", "docs are linked", "No verdict is recorded yet.", ">Run by hand: nothing recorded after submission</abbr>", "Run by hand: its work was submitted as pull request #7, and nothing records what happened after.", "Pull request #7.", "event 11"],
			"/task/t-2": ['stop <abbr class="nr"', "No end is recorded yet."],
			"/ledger": ["The record is intact: 21 events", ">Halt raised</abbr>", "raised a halt of lane lane-b: “beta misbehaves”."],
			"/rules": ["L-0001", "Core", "supervision waits on it", "A-0002", "The first decision", "Glossary", "<dt>Awaiting your review</dt>"],
			"/stop": ["<option value=\"lane:lane-a\">lane lane-a</option>", "t-2</a> · lane lane-a · repository owner/repo", "This console does not lift a halt"],
		};
		for (const [path, fragments] of Object.entries(expected)) {
			const answer = await get(console, path);
			expect([path, answer.status, answer.headers["content-type"]]).toEqual([path, 200, "text/html; charset=utf-8"]);
			for (const fragment of fragments) expect([path, fragment, answer.body.includes(fragment)]).toEqual([path, fragment, true]);
		}
		// What isn't recorded is still shown, never as 0, but only in a fold under its item (decision 0008 §3).
		for (const path of ["/", "/flow", "/lane/lane-a", "/lane/lane-b", "/lane/lane-c", "/task/t-1", "/task/t-2", "/task/t-3", "/rules", "/ledger", "/stop"]) {
			const { body } = await get(console, path);
			expect([path, unfolded(body).includes(NOT_RECORDED_TEXT)]).toEqual([path, false]);
		}
		for (const path of ["/", "/lane/lane-a", "/task/t-2"]) expect([path, (await get(console, path)).body.includes(`<abbr class="nr"`)]).toEqual([path, true]);
		const lamp = await get(console, "/favicon.svg");
		expect([lamp.headers["content-type"], lamp.body]).toEqual(["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="5" y="5" width="22" height="22" rx="2" fill="#ff5a5f"/></svg>']);
		expect((await get(console, "/")).body).toContain("<title>■ Stopped · Home · straight-facts</title>");
		expect((await get(console, "/flow")).body).toContain("<title>■ Stopped · Flow · straight-facts</title>");
		// A fold holds only facts there are: none is drawn empty, and no row is left blank.
		for (const path of ["/", "/flow", "/lane/lane-a", "/task/t-1", "/task/t-2", "/rules", "/ledger", "/stop"]) {
			const { body } = await get(console, path);
			expect([path, body.includes('<dl class="raw-facts"></dl>'), body.includes("<dd></dd>")]).toEqual([path, false, false]);
		}
	});

	test("no page shows a station's or a lamp's internal name, and each plain term carries its definition", async () => {
		writeVisionCheckout(root);
		const console = serve(VISION_EVENTS);
		const internal = /\b(Orders|Cells|Gates|Assay|Dock)\b|off normal|\bquiet\b/;
		for (const path of ["/", "/flow", "/lane/lane-v", "/task/t-v1", "/task/t-v2", "/task/t-v4", "/ledger", "/rules", "/stop"]) {
			const shown = visibleText((await get(console, path)).body);
			expect([path, internal.exec(shown)?.[0]]).toEqual([path, undefined]);
		}
		const flowPage = (await get(console, "/flow")).body;
		for (const [name, definition] of [
			["Verifying", "An independent verifier is judging its work against its acceptance criteria."],
			["Awaiting your review", "Verified: its pull request waits for the approver to review and merge it."],
			["Merged", "Its pull request is merged into main."],
		]) {
			expect(flowPage).toContain(`<abbr class="term" title="${definition}">${name}</abbr>`);
		}
		expect(flowPage).toContain('<abbr class="lamp-word word-amber" title="Something was refused or failed, and the work hasn&#39;t got past it yet.">Hit a problem</abbr>');
	});

	test("only Home and the Flow reload themselves, and not in a replay", async () => {
		const console = serve();
		const refresh = '<meta http-equiv="refresh" content="10">';
		for (const [path, reloads] of [["/", true], ["/flow", true], ["/ledger", false], ["/lane/lane-a", false], ["/task/t-1", false], ["/rules", false], ["/stop", false]] as const) {
			expect([path, (await get(console, path)).body.includes(refresh)]).toEqual([path, reloads]);
		}
		const replay = await get(console, "/?at=8");
		expect(replay.body).toContain("replay · as of event 8 of 21");
		expect(replay.body).not.toContain('http-equiv="refresh"');
		expect(replay.body).toContain("Printed by <code>bun src/factctl/factctl.ts home --at 8</code>");
		expect((await get(console, "/flow?at=8")).body).toContain("Printed by <code>bun src/factctl/factctl.ts flow --at 8</code>");
		expect((await get(console, "/?at=99")).status).toBe(400);
		expect((await get(console, "/?at=-1")).status).toBe(400);
	});

	test("the Desk's and the Vision's addresses redirect to Home, keeping the replay position, and the nav lists Home, Flow, Ledger, Rulebook and Stop", async () => {
		const console = serve();
		for (const [path, location] of [
			["/desk", "/"],
			["/vision", "/"],
			["/desk?at=8", "/?at=8"],
			["/vision?at=8", "/?at=8"],
		] as const) {
			const answer = await get(console, path);
			expect([path, answer.status, answer.headers.location]).toEqual([path, 303, location]);
		}
		expect((await send(console.port, "POST", "/desk", {}, "")).status).toBe(405);
		const { body } = await get(console, "/");
		const nav = /<nav class="tabs" aria-label="rooms">([\s\S]*?)<\/nav>/.exec(body)?.[1] ?? "";
		expect([...nav.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(match => [match[1], match[2]])).toEqual([
			["/", "Home"],
			["/flow", "Flow"],
			["/ledger", "Ledger"],
			["/rules", "Rulebook"],
			["/stop", "Stop"],
		]);
	});

	test("one rule on every page: a hand run nothing followed shows as run by hand, and a task whose squash commit is on main as merged", async () => {
		writeVisionCheckout(root);
		const cp = (type: string, payload: EventInput["payload"]): EventInput => ({ type, actor: "control-plane", lane: "lane-v", task: "t-m", payload });
		const console = serve([
			...VISION_EVENTS,
			{ type: "task.recorded", actor: APPROVER, lane: "lane-v", task: "t-m", payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: ["done"], serves: [2], instructions: "Do t-m." } },
			cp("change.submitted", { branch: "sf/t-m", commit: "c1", commits: 1, paths: 1, lockfile_rewritten: false, workspace: "unchanged", pull_request: "https://github.com/owner/repo/pull/3" }),
			cp("task.run_ended", { reason: "submitted", pull_request: "https://github.com/owner/repo/pull/3", follow_ups: 0 }),
		]);
		const merged = '<abbr class="term" title="Its pull request&#39;s squash commit is on main&#39;s first-parent history.">Merged</abbr>';
		const lanePage = (await get(console, "/lane/lane-v")).body;
		expect(lanePage).toContain(`<span class="tag-id">t-m</span>`);
		expect(lanePage).toContain(merged);
		expect(lanePage).not.toMatch(/t-m<\/span>[\s\S]{0,400}Checks<\/abbr> · its work is submitted/);
		const taskPage = (await get(console, "/task/t-m")).body;
		expect(taskPage).toContain(`<span class="sub"><span class="chip">${merged}</span></span>`);
		expect(taskPage).toContain("Merged: the squash commit of pull request #3 is on main.");
		expect(taskPage).toContain("<dt>squash commit on main</dt>");
		// EVENTS' t-1 was run by hand, and nothing follows its pull request: on its lane's page too.
		await console.stop();
		rmSync(stateDir, { recursive: true, force: true });
		writeCheckout(root);
		const handConsole = serve();
		const hand = (await get(handConsole, "/lane/lane-a")).body;
		expect(hand).toMatch(/t-1<\/span>[\s\S]{0,600}>Run by hand: nothing recorded after submission<\/abbr>/);
		// On the Flow it is on no station, never at the Checks its state would put it at.
		const flowPage = (await get(handConsole, "/flow")).body;
		const rail = /href="\/lane\/lane-a">lane-a<\/a>[\s\S]*?<ol class="rail">([\s\S]*?)<\/ol>/.exec(flowPage)?.[1];
		expect(rail).toContain(">Checks</abbr>");
		expect(rail).not.toContain('href="/task/t-1"');
		expect(flowPage).toMatch(/on no station<\/span><div class="tags"><a class="tag paper" href="\/task\/t-1"/);
	});

	test("Home briefs in order: the headline, Needs you, Moving now, Waiting to start, Recently, then the lanes", async () => {
		const { body } = await get(serve(), "/");
		const order = ["<h1>3 things need you</h1>", ">Needs you</abbr></h2>", "<h2>Moving now</h2>", "<h2>Waiting to start</h2>", '<h2 class="section-title">Recently</h2>', '<h2 class="section-title">Lanes</h2>', "Merged, linked to no criterion (0)", "Raised, no answer recorded (1)", "Waiting quietly (0)", "3 interruptions recorded"];
		const at = order.map(fragment => body.indexOf(fragment));
		expect(at.every((index, i) => index > (at[i - 1] ?? -1))).toBe(true);
		// Moving now: t-2 working, with how long it has been there. t-1 was run by hand, and nothing records its pull request after it submitted: folded apart.
		expect(body).not.toMatch(/<a class="mono" href="\/task\/t-1">t-1<\/a> <span class="chip">/);
		expect(body).toContain("Run by hand</abbr>: nothing records what happened after submission (1)</summary>");
		expect(body).toContain('<a class="mono" href="/task/t-1">t-1</a>: submitted as pull request #7,');
		expect(body).toMatch(/<a class="mono" href="\/task\/t-2">t-2<\/a> <span class="chip"><abbr class="term" title="[^"]*">Working<\/abbr><\/span> <span>for \d+ (minute|hour)/);
		// Recently: sentences, newest first, the raw event folded; the Ledger has them all.
		const recent = /<ol class="recent">([\s\S]*?)<\/ol>/.exec(body)?.[1] ?? "";
		// t-1's hand run ended (11) because it submitted (8), which is listed: the end is left out.
		expect([...recent.matchAll(/event (\d+)<\/a>/g)].map(match => Number(match[1]))).toEqual([21, 20, 19, 18, 17, 15, 14, 12, 9, 8]);
		expect(body).toContain('<a href="/ledger">Every event is in the Ledger →</a>');
		// Lanes: one row each, linking to its page; the closed one on a line.
		expect(body).toContain('<a class="lane-row-title" href="/lane/lane-a">Alpha</a>');
		expect(body).toContain("0 of 2 criteria");
		expect(body).toContain("Still open: 1. Alpha works. · 2. Alpha is documented.");
		expect(body).toContain('<li><a href="/lane/lane-c">Gamma</a> <span class="dim">lane-c · Lane closed</span></li>');
	});

	test("a verified pull request awaits your review on Home, and the header, title and icon are blue exactly while something needs you", async () => {
		writeVisionCheckout(root);
		// lane-b's charter gives no window, which would need the approver whatever the log holds.
		rmSync(join(root, "lanes/0002-beta.md"));
		const header = (body: string): string => body.split("</header>")[0] ?? "";
		const waiting = serve(VISION_EVENTS);
		const home = (await get(waiting, "/")).body;
		expect(home).toContain("<h1>1 thing needs you</h1>");
		expect(home).toContain("<h3>Pull request #12 is verified and awaits your review.</h3>");
		expect(home).toContain('<a href="/task/t-v2">Do t-v2.</a>');
		expect(home).toContain("<span>1 of 1 criteria met</span><span>recorded spend $0.00 of $3.00</span>");
		expect(home).toContain("<title>◆ Needs you · Home · straight-facts</title>");
		expect(header(home)).toContain('<abbr class="lamp-word word-blue"');
		expect(header(home)).toContain('<a class="pill pill-needs" href="/"><span class="lamp lamp-blue" aria-hidden="true"></span> 1 thing needs you</a>');
		expect((await get(waiting, "/favicon.svg")).body).toContain('fill="#4da3ff"');
		expect((await get(waiting, "/flow")).body).toContain("<title>◆ Needs you · Flow · straight-facts</title>");
		await waiting.stop();
		rmSync(stateDir, { recursive: true, force: true });
		const merged = serve([...VISION_EVENTS, { type: "change.merged", actor: "control-plane", lane: "lane-v", task: "t-v2", payload: { pull_request: "https://github.com/owner/repo/pull/12", merge_commit: "9".repeat(40) } }]);
		const after = (await get(merged, "/")).body;
		expect(after).toContain("<h1>Nothing needs you</h1>");
		expect(after).toContain('<div class="empty">Nothing needs you.</div>');
		// t-v4's refused launch is still a problem, which is never blue.
		expect(after).toContain("<title>▲ Hit a problem · Home · straight-facts</title>");
		expect(header(after)).not.toContain("blue");
		expect((await get(merged, "/favicon.svg")).body).toContain('fill="#f2a93b"');
	});

	test("the Flow shows the first reason for a lamp that isn't idle or running as a sentence, its raw fact and event folded", async () => {
		const { body } = await get(serve(), "/flow");
		expect(body).toContain(
			'<div class="banner reason-line"><span class="lamp lamp-red" aria-hidden="true"></span><span>A halt of lane lane-b is in force.</span><details class="raw"><summary>Details</summary><dl class="raw-facts"><dt>as recorded</dt><dd><span class="mono">halt in force: lane:lane-b</span></dd><dt>event</dt><dd><a href="/ledger?at=17">event 17</a></dd></dl></details></div>',
		);
		// Every reason, listed under it, folds its raw fact and event the same way.
		expect(body).toContain(
			'<li><span class="lamp lamp-red" aria-hidden="true"></span><span>A halt of lane lane-b is in force.<details class="raw"><summary>Details</summary><dl class="raw-facts"><dt>as recorded</dt><dd><span class="mono">halt in force: lane:lane-b</span></dd><dt>event</dt><dd><a href="/ledger?at=17">event 17</a></dd></dl></details></span></li>',
		);
	});

	test("an id with spaces or a slash links to its own page", async () => {
		const id = "t a/b";
		const console = serve([{ ...(EVENTS[0] as EventInput), task: id }]);
		// A lane with nothing lit folds on the Flow; its own page lists its tasks.
		const lanePage = await get(console, "/lane/lane-a");
		expect(lanePage.body).toContain('href="/task/t%20a%2Fb"');
		const page = await get(console, "/task/t%20a%2Fb");
		expect([page.status, page.body.includes("<dt>task</dt><dd>t a/b</dd>")]).toEqual([200, true]);
	});

	test("a station with more tasks than fit under it lays them out below the rail, in a grid", async () => {
		const recorded = (task: string): EventInput[] => [
			{ ...(EVENTS[0] as EventInput), task },
			{ type: "change.refused", actor: "control-plane", lane: "lane-a", task, payload: { code: "empty" } },
		];
		const console = serve([...recorded("t-1"), ...recorded("t-2"), ...recorded("t-3")]);
		const { body } = await get(console, "/flow");
		expect(body).toContain('<section class="station-group"><h3 class="station-name">Queued · 3</h3><div class="tag-grid">');
		expect(body).toContain('<span class="chip">3 tasks</span>');
	});

	test("a held task is shown as Held, with its reason, wherever its station is", async () => {
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const console = serve([
			EVENTS[0] as EventInput,
			{ ...cp, type: "task.session_started", payload: { role: "doer", session: 1, purpose: "work", minutes: 20 } },
			{ ...cp, type: "change.submitted", payload: { commit: "c1", pull_request: "https://github.com/owner/repo/pull/7" } },
			{ ...cp, type: "task.session_ended", payload: { role: "doer", session: 1, reason: "submitted", minutes: 1 } },
			{ ...cp, type: "task.held", payload: { code: "lane_budget" } },
		]);
		const held = '<abbr class="term" title="Waiting on a halt to be lifted or on budget to free up before it can go on.">Held</abbr>';
		const page = (await get(console, "/task/t-1")).body;
		expect(page).toContain(`<span class="sub"><span class="chip">${held}</span></span>`);
		expect(page).toContain("Held: what its next session may spend doesn&#39;t fit in what remains of its lane&#39;s budget.");
		expect((await get(console, "/lane/lane-a")).body).toContain('<abbr class="term" title="Waiting on a halt to be lifted or on budget to free up before it can go on.">Held</abbr> · what its next session may spend');
	});

	test("the traveler shows a deadline an older recording gives as a date", async () => {
		const first = EVENTS[0] as EventInput;
		const { deadline_minutes: _, ...older } = first.payload as Record<string, never>;
		const console = serve([{ ...first, payload: { ...older, deadline: "2026-11-30T22:33:00.000Z" } }]);
		expect((await get(console, "/task/t-1")).body).toContain("<dt>time allowed</dt><dd>until 2026-11-30 22:33 UTC, as recorded</dd>");
	});

	test("each JSON answer is what factctl --json prints for the same log and position", async () => {
		const console = serve();
		const cases: [string, string[]][] = [
			["/api/home.json", ["home"]],
			["/api/home.json?at=8", ["home", "--at", "8"]],
			["/api/flow.json", ["flow"]],
			["/api/flow.json?at=8", ["flow", "--at", "8"]],
			["/api/lane/lane-a.json", ["lane", "lane-a"]],
			["/api/task/t-1.json?at=9", ["task", "t-1", "--at", "9"]],
			["/api/ledger.json?type=halt.raised&limit=1", ["ledger", "--type", "halt.raised", "--limit", "1"]],
			["/api/ledger.json?task=t-1&lane=lane-a", ["ledger", "--task", "t-1", "--lane", "lane-a"]],
			["/api/halt.json", ["halt", "status"]],
			["/api/rules.json", ["rules"]],
		];
		for (const [path, args] of cases) {
			const out: string[] = [];
			expect(await factctl([...args, "--json"], { ...context(), out: text => out.push(text), err: () => undefined })).toBe(0);
			const answer = await get(console, path);
			expect([path, answer.status, JSON.parse(answer.body)]).toEqual([path, 200, JSON.parse(out.join("\n"))]);
		}
		expect((await get(console, "/api/lane/lane-z.json")).status).toBe(404);
		for (const path of ["/api/lane/lane-a/extra.json", "/api/task/t-1/x.json", "/api/flow/x.json", "/api/floor.json", "/api/lane.json", "/api/task/.json"]) {
			expect([path, (await get(console, path)).status]).toEqual([path, 404]);
		}
	});

	/** Every attribute a browser follows or loads from, on every tag, and every value it has. */
	function addressesIn(page: string): { name: string; value: string }[] {
		const found: { name: string; value: string }[] = [];
		for (const tag of page.matchAll(/<[a-z][a-z0-9-]*\b([^>]*)>/gi)) {
			for (const attribute of (tag[1] ?? "").matchAll(/([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
				const name = (attribute[1] ?? "").toLowerCase();
				if (["href", "src", "srcset", "action", "formaction", "poster", "data", "background", "ping", "xlink:href", "style"].includes(name)) found.push({ name, value: attribute[2] ?? attribute[3] ?? attribute[4] ?? "" });
				if (name === "http-equiv") found.push({ name, value: /content\s*=\s*"([^"]*)"/i.exec(tag[1] ?? "")?.[1] ?? "" });
			}
		}
		return found;
	}

	/** Whether a page names another host anywhere a browser follows or loads from. */
	function namesAnotherHost(page: string): string[] {
		return addressesIn(page)
			.filter(({ name, value }) => (name === "http-equiv" ? /url\s*=/i.test(value) : name === "style" || !value.startsWith("/") || value.startsWith("//")))
			.map(({ name, value }) => `${name}=${value}`);
	}

	test("no page names another host where a browser follows or loads from: every link and form is a path here", async () => {
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const addresses = '<a href="https://evil.example/">x</a> //evil.example data:text/html,hi mailto:a@evil.example';
		const console = serve([
			...EVENTS,
			{ ...cp, type: "change.submitted", payload: { commit: "c2", pull_request: `https://evil.example/pull/9 ${addresses}` } },
			{ type: "interruption.pending", actor: "control-plane", payload: { category: addresses, decision: addresses, options: [addresses], recommendation: addresses, evidence: { note: addresses } } },
		]);
		for (const path of [...ROOMS, "/task/t-1"]) {
			const { body } = await get(console, path);
			expect([path, namesAnotherHost(body)]).toEqual([path, []]);
			expect([path, addressesIn(body).length > 0]).toEqual([path, true]);
			expect([path, /<script|<iframe|<object|<embed|<base/i.test(body)]).toEqual([path, false]);
		}
		const css = (await get(console, "/console.css")).body;
		expect([...css.matchAll(/url\(([^)]*)\)/gi)].map(match => match[1])).toEqual([]);
		expect(css).not.toMatch(/@import/i);
		// Recorded text is shown as recorded, escaped: an address in it is text, never a link.
		const ledgerPage = (await get(console, "/ledger")).body;
		expect(ledgerPage).toContain("https://github.com/owner/repo/pull/7");
		expect(ledgerPage).toContain("&lt;a href=\\&quot;https://evil.example/\\&quot;&gt;");
	});

	test("a halt it was asked to show is shown in force, or as since lifted", async () => {
		const console = serve();
		const inForce = await get(console, "/stop?raised=17");
		expect(inForce.body).toContain(", and recorded (event 17). It is in force");
		const lifted = await get(console, "/stop?raised=18");
		expect(lifted.body).toContain(", and recorded (event 18). It has since been lifted.");
		expect(lifted.body).not.toContain("It is in force");
		expect((await get(console, "/stop?raised=3")).body).not.toContain("recorded as halt.raised");
	});

	test("escapes every text the log and the checkout give it", async () => {
		const hostile = '"><script>alert(1)</script><img src=x onerror=alert(1)>';
		const cp = { actor: "control-plane", lane: "lane-a", task: "t-1" } as const;
		const console = serve([
			{ ...(EVENTS[0] as EventInput), payload: { ...((EVENTS[0] as EventInput).payload as Record<string, never>), instructions: hostile, acceptance: [hostile], kind: hostile } },
			{ ...cp, type: "change.submitted", payload: { commit: "c1", pull_request: "javascript:alert(1)" } },
			{ ...cp, type: "change.refused", payload: { code: hostile } },
			{ type: "halt.raised", actor: APPROVER, payload: { scope: "lane:lane-a", reason: hostile } },
			{ type: "interruption.pending", actor: "control-plane", payload: { category: hostile, decision: hostile, options: [hostile], recommendation: hostile, evidence: { note: hostile } } },
			{ type: "x.y", actor: hostile, lane: hostile, task: hostile, payload: { text: hostile } },
		]);
		for (const path of ["/", "/flow", "/lane/lane-a", "/task/t-1", "/ledger", "/stop", `/task/${encodeURIComponent(hostile)}`]) {
			const { body } = await get(console, path);
			expect([path, /<script|<img|href="javascript:/i.test(body)]).toEqual([path, false]);
			expect([path, body.includes("&lt;script&gt;alert(1)&lt;/script&gt;")]).toEqual([path, true]);
		}
	});

	test("a lane's page shows each criterion's status and evidence, says met once, and an empty criterion says nothing yet once", async () => {
		writeVisionCheckout(root);
		const console = serve(VISION_EVENTS);
		const { body } = await get(console, "/lane/lane-v");
		const home = (await get(console, "/")).body;
		for (const fragment of ['<span class="mono">#3</span> Serves: lane-zz #1: no lane charter has the id lane-zz', "read from the checkout's <span class=\"mono\">main</span>"]) {
			expect([fragment, home.includes(fragment)]).toEqual([fragment, true]);
		}
		for (const fragment of [
			'<li class="vcriterion status-none">',
			'<li class="vcriterion status-progress">',
			'<li class="vcriterion status-built">',
			'<span class="stamp status-built"><abbr class="term" title="Every decision step this criterion cites has a merged pull request that builds it.">Built</abbr></span>',
			'<li class="step built" title="First"><span class="pip" aria-hidden="true"></span><span class="step-n">step 1</span><span class="step-by">#2</span></li>',
			'<span class="step-by">#5 (2a)</span>',
			'<span class="step-by">not built</span>',
			'<li title="linked by: Serves"><span class="pr-n">#3</span><span class="pr-title">Write the vision docs</span><span class="pr-date">2026-11-23</span></li>',
			'<span class="verdict-chip verdict-fail">verdict 1: failed</span>',
			"Upkeep</abbr>, serving no criterion: t-v3",
		]) {
			expect([fragment, body.includes(fragment)]).toEqual([fragment, true]);
		}
		expect(body).not.toMatch(/stamp[^"]*">(<abbr[^>]*>)?[Mm]et</);
		expect(body).not.toContain("met: not recorded");
		// Once on the lane's page, and never per criterion: a closed lane says it closed instead.
		expect(body.split("is recorded by the approver closing the lane").length - 1).toBe(1);
		// An empty criterion says so once, in two words.
		expect(body).not.toContain("No work linked");
		const criteria = body.split('<li class="vcriterion').slice(1).map(chunk => chunk.split("\n\t</li>")[0] ?? "");
		const nothingYet = '<p class="evidence-none">Nothing yet.</p>';
		expect(criteria.filter(criterion => criterion.includes(nothingYet)).length).toBeGreaterThan(0);
		for (const criterion of criteria) expect(criterion.split(nothingYet).length - 1 + (criterion.includes('<div class="evidence-list">') ? 1 : 0)).toBe(1);
		// The verifier's session and run are no tasks of their own, on any room: on the Ledger, their events link to their task.
		for (const path of ["/", "/flow", "/lane/lane-v"]) expect([path, (await get(console, path)).body.includes("t-v1--v1")]).toEqual([path, false]);
		expect((await get(console, "/ledger")).body).not.toContain('href="/task/t-v1--v1');
		expect((await get(console, "/ledger")).body).toContain('<a href="/task/t-v1">t-v1</a> <span class="dim">(its verifier)</span>');
		// Every station is recorded now: none is drawn as partly recorded.
		expect((await get(console, "/flow")).body).not.toContain("partly recorded");
	});

	test("in a replay, Home and a Lane say the checkout and main's history are as they are now", async () => {
		writeVisionCheckout(root);
		const console = serve(VISION_EVENTS);
		const note = "Replay: charters, decisions and main's history are as in the checkout now, not as of event 10.";
		for (const path of ["/?at=10", "/lane/lane-v?at=10"]) expect([path, (await get(console, path)).body.includes(note)]).toEqual([path, true]);
		for (const path of ["/", "/lane/lane-v"]) expect([path, (await get(console, path)).body.includes("Replay: charters")]).toEqual([path, false]);
	});

	test("a task recorded before serves is shown apart from upkeep, in words", async () => {
		writeVisionCheckout(root);
		const old = { type: "task.recorded", actor: APPROVER, lane: "lane-v", task: "t-old", payload: { repo: "Owner/Repo", kind: "docs", base: "c0ffee", model: "model-x", budget: { money_usd: 3, tokens: 3_000_000 }, deadline_minutes: 20, acceptance: ["done"], instructions: "Do t-old." } };
		const console = serve([...VISION_EVENTS, old]);
		const lanePage = (await get(console, "/lane/lane-v")).body;
		expect(lanePage).toContain("Recorded before tasks named the criteria they serve: t-old</p>");
		expect(lanePage).toContain("serving no criterion: t-v3</p>");
		expect(lanePage.split("Recorded before tasks named the criteria they serve").length - 1).toBe(1);
		expect((await get(console, "/task/t-old")).body).toContain("<dt>serves</dt><dd>recorded before tasks named the criteria they serve</dd>");
	});

	test("a closed lane's criteria say the lane closed, on its charter's date, and none is counted not started", async () => {
		writeVisionCheckout(root);
		const charter = join(root, "lanes/0004-vision.md");
		writeFileSync(charter, readFileSync(charter, "utf8").replace("status: open", "status: closed\nclosed: 2026-11-29"));
		const console = serve(VISION_EVENTS);
		const stamp = '<span class="stamp status-none"><abbr class="term" title="The lane&#39;s charter is closed; no status is worked out from its work.">Lane closed 2026-11-29</abbr></span>';
		expect((await get(console, "/lane/lane-v")).body).toContain(stamp);
		// Home lists it with the closed lanes, on one line.
		expect((await get(console, "/")).body).toContain('<li><a href="/lane/lane-v">Vision</a> <span class="dim">lane-v · Lane closed 2026-11-29</span></li>');
		expect((await get(console, "/lane/lane-v")).body).not.toContain(">Not started</abbr>");
		expect((await get(console, "/lane/lane-v")).body).toContain("7 criteria; lane closed 2026-11-29");
		// A closed lane says it closed: nothing of met.
		expect((await get(console, "/lane/lane-v")).body).not.toContain("is recorded by the approver closing the lane");
	});

	test("a lane's charter is drawn as Markdown: escaped, with its links as text and no address off the console", async () => {
		writeVisionCheckout(root);
		const console = serve(VISION_EVENTS);
		for (const path of ["/", "/lane/lane-v"]) {
			const { body } = await get(console, path);
			expect([path, namesAnotherHost(body), /<script/i.test(body), body.includes("example.com")]).toEqual([path, [], false, false]);
		}
		const { body } = await get(console, "/lane/lane-v");
		for (const fragment of [
			"<p>Show <strong>each criterion</strong> with its work. &lt;script&gt;alert(1)&lt;/script&gt; See <span class=\"ref\">the guide</span> and <code>src/x.ts</code>.</p>",
			"<p><strong>In scope:</strong></p><ul><li>the vision;<ul><li>nested;</li></ul></li><li><span class=\"ref\">a link</span>.</li></ul>",
			'<span class="md"><p><strong>Built.</strong> <span class="ref">Decision 0003</span> is built.</p><ul><li>Each of its steps is merged.</li></ul></span>',
		]) {
			expect([fragment, body.includes(fragment)]).toEqual([fragment, true]);
		}
		expect(body).not.toContain("**");
	});

	test("the Markdown subset escapes everything but its own tags, and links nowhere", () => {
		expect(markdown('Raw <b onclick="x()">html</b> & "quotes"').toString()).toBe("<p>Raw &lt;b onclick=&quot;x()&quot;&gt;html&lt;/b&gt; &amp; &quot;quotes&quot;</p>");
		expect(inline("[**bold** link](javascript:alert(1)) and [x](//evil.example/a)")).toBe('<span class="ref"><strong>bold</strong> link</span> and <span class="ref">x</span>');
		expect(inline("`**not bold** <i>`")).toBe("<code>**not bold** &lt;i&gt;</code>");
		expect(markdown("3. third\n4. fourth\n\nafter\nwrapped\n\n## Heading <x>").toString()).toBe('<ol start="3"><li>third</li><li>fourth</li></ol><p>after wrapped</p><h4>Heading &lt;x&gt;</h4>');
		expect(markdown("- one\n  continued\n- two\n    - deep\n- three").toString()).toBe("<ul><li>one continued</li><li>two<ul><li>deep</li></ul></li><li>three</li></ul>");
	});

	test("the traveler shows each criterion's verdict, the verifier's session and runs under Verifying, the checks and the doer's sessions, in words", async () => {
		writeVisionCheckout(root);
		const console = serve(VISION_EVENTS);
		const { body } = await get(console, "/task/t-v1");
		for (const fragment of [
			'<span class="stamp verdict-met">met</span>',
			'<span class="stamp verdict-not_met">not met</span>',
			"Judged by verification 1, whose comment is on the pull request.",
			'<dt>verdict</dt><dd><a href="/ledger?task=t-v1&amp;at=19">event 19</a></dd>',
			"<dt>serves</dt><dd>criterion 5</dd>",
			'<span class="session-n">Session 1</span><span class="chip">to do the work</span>',
			"5.0 min of 20 allowed",
			"Ended: it submitted its work.",
			'<span class="session-n">Verification 1</span>',
			'<dt>verifier session</dt><dd><span class="mono">t-v1--v1</span>; its runs are <span class="mono">t-v1--v1--r&lt;m&gt;</span></dd>',
			"$0.05 of $1.00",
			"run 1: failed, exit code 1 · 4 s",
			"A command it asked to run was refused: another run of this verification was under way.",
			'<span class="result result-passed">passed</span>',
			'<a class="chip" href="/ledger?task=t-v1--v1--r1&amp;at=15"><span class="num">15</span> <span class="family-sandbox" title="sandbox.started">Sandbox started</span> <span class="dim">--v1--r1</span></a>',
		]) {
			expect([fragment, body.includes(fragment)]).toEqual([fragment, true]);
		}
		// The verifier's session is under Verifying, after the heading.
		expect(body.indexOf("t-v1--v1")).toBeGreaterThan(body.indexOf(">Verifying</abbr></h2>"));
		expect((await get(console, "/task/t-v1--v1")).status).toBe(404);
		// A verified task leads with its verdict and the pull request that awaits review.
		expect((await get(console, "/task/t-v2")).body).toContain('<p class="lede">Verified: 1 of 1 criteria met. Pull request #12 awaits your review.</p>');
		// On its lane's page its chip names its station, defined on hover, once: the state adds nothing to it.
		expect((await get(console, "/lane/lane-v")).body).toContain(`<span class="work-id">t-v2</span><span class="work-at"><abbr class="term" title="Verified: its pull request waits for the approver to review and merge it.">Awaiting your review</abbr></span>`);
	});

	test("with no event log, the rooms say so, the Stop page still offers the halt, and nothing is created", async () => {
		const console = serve(null);
		const home = await get(console, "/");
		expect([home.status, home.body.includes("No event log yet"), home.body.includes('<span class="pill">no event log</span>')]).toEqual([200, true, true]);
		expect((await get(console, "/rules")).status).toBe(200);
		const stop = await get(console, "/stop");
		expect(stop.body).toContain('<option value="lane:lane-b">lane lane-b</option>');
		for (const path of ["/api/home.json", "/api/vision.json", "/api/desk.json"]) expect([path, (await get(console, path)).status]).toEqual([path, 404]);
		expect(existsSync(stateDir)).toBe(false);
	});

	test("a log that is there but can't be read is a fault, never 'no event log', and the Stop page still offers the halt", async () => {
		mkdirSync(stateDir, { recursive: true });
		await Bun.write(logPath, "this is not a database");
		const console = serve(null);
		const home = await get(console, "/");
		expect(home.status).toBe(500);
		// A log that can't be read is the one thing that needs the approver: the lamp, the title and the icon are blue.
		expect(home.body).toContain("<h1>1 thing needs you</h1>");
		expect(home.body).toContain("The event log can&#39;t be read, so nothing the factory recorded can be shown.");
		expect(home.body).toContain("is not an SQLite database");
		expect(home.body).toContain("<title>◆ state not read · 1 thing needs you · straight-facts</title>");
		expect(home.body).toContain('<span class="pill pill-fault"><span class="lamp lamp-blue" aria-hidden="true"></span> state not read</span>');
		expect(home.body).not.toContain("No event log yet");
		expect((await get(console, "/favicon.svg")).body).toContain('fill="#4da3ff"');
		expect((await get(console, "/api/flow.json")).status).toBe(500);
		const stop = await get(console, "/stop");
		expect([stop.status, stop.body.includes("is not an SQLite database"), stop.body.includes('<input name="scope" required')]).toEqual([200, true, true]);
		expect(stop.body).toContain("The event log can't be read (");
		expect(stop.body).toContain("one may not be recordable until it can be written again");
		expect(stop.body).not.toContain("still works");
	});

	test("a halt the roster or the log keeps from being recorded is refused with the reason, never a bare error", async () => {
		const failing = startConsole({ ...context(), port: 0, openLog: () => { throw new Error("disk full"); } });
		running = failing;
		mkdirSync(stateDir, { recursive: true });
		recordLog(logPath);
		const token = await tokenFromStopPage(failing);
		const noLog = await haltForm(failing, { token, scope: GUARD_SCOPE, by: APPROVER, reason: "" });
		expect([noLog.status, noLog.body.includes("No halt raised: a halt is recorded in the event log, and the log can&#39;t be written: disk full")]).toEqual([400, true]);
		await failing.stop();
		const console = serve(null);
		rmSync(join(root, "APPROVERS.md"));
		const noRoster = await haltForm(console, { token: await tokenFromStopPage(console), scope: GUARD_SCOPE, by: APPROVER, reason: "" });
		expect([noRoster.status, noRoster.body.includes("No halt raised: the approver roster can&#39;t be read")]).toEqual([400, true]);
		expect(readLog(logPath).head).toBe(EVENTS.length);
	});

	test.skipIf(process.getuid?.() === 0)("a log it may not read is a fault too", async () => {
		const console = serve();
		chmodSync(logPath, 0o000);
		try {
			const home = await get(console, "/");
			expect([home.status, home.body.includes("1 thing needs you")]).toEqual([500, true]);
		} finally {
			chmodSync(logPath, 0o600);
		}
	});

	test("factctl console serves the rooms on the state directory and the checkout it is in", async () => {
		mkdirSync(stateDir, { recursive: true });
		recordLog(logPath);
		// A port free a moment ago: the command takes 1 to 65535, not 0.
		const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
		const port = probe.port ?? 0;
		await probe.stop(true);
		const proc = Bun.spawn(["bun", join(import.meta.dir, "../factctl/factctl.ts"), "console", "--port", String(port)], { env: { ...process.env, STRAIGHT_FACTS_STATE: stateDir }, stdout: "pipe", stderr: "pipe" });
		try {
			const reader = proc.stdout.getReader();
			const line = new TextDecoder().decode((await reader.read()).value);
			reader.releaseLock();
			expect(line).toContain(`console at http://127.0.0.1:${port}/ (stop it with Ctrl-C)`);
			const answer = await fetch(`http://127.0.0.1:${port}/api/halt.json`);
			expect([answer.status, ((await answer.json()) as { inForce: { scope: string }[] }).inForce.map(entry => entry.scope)]).toEqual([200, ["factory", "lane:lane-b"]]);
			const err: string[] = [];
			expect(await factctl(["console", "--port", String(port)], { ...context(), out: () => undefined, err: text => err.push(text) })).toBe(1);
			expect(err).toEqual([`factctl: port ${port} is in use; choose another with --port`]);
		} finally {
			proc.kill();
			await proc.exited;
		}
		const out: string[] = [];
		for (const args of [["console", "--json"], ["console", "--at", "3"], ["console", "--port", "x"], ["console", "--port", "0"], ["console", "--port", "65536"]]) {
			expect([args, await factctl(args, { ...context(), out: text => out.push(text), err: text => out.push(text) })]).toEqual([args, 2]);
		}
	});
});

describe.skipIf(!dockerAvailable)("the console and a running sandbox", () => {
	const pid = process.pid;
	const lane = `console-${pid}`;
	const taskId = `console-${pid}`;
	let sandboxImage: string;
	let gatewayImage: string;
	let network: TaskNetwork | undefined;
	let workspace: string;
	let shared: string;

	beforeAll(async () => {
		[sandboxImage, gatewayImage] = await Promise.all([testImage("sandbox"), testImage("gateway")]);
		shared = mkdtempSync(join(tmpdir(), "sf-console-docker-"));
		workspace = join(shared, "workspace");
		mkdirSync(workspace);
	}, 600_000);

	/** Docker, for cleaning up; returns whether the command succeeded and what it printed. */
	function docker(...args: string[]): { ok: boolean; out: string } {
		const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
		return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
	}

	/** Removes the task's sandbox and gateway, and waits until Docker no longer lists them: a network can't go while a container is on it. */
	async function removeContainers(): Promise<void> {
		const names = [`sf-sandbox-${taskId}`, `sf-gateway-${taskId}`];
		for (const name of names) docker("rm", "--force", name);
		const deadline = performance.now() + 60_000;
		const listed = (): string[] => names.filter(name => docker("ps", "--all", "--quiet", "--filter", `name=^/${name}$`).out !== "");
		while (listed().length > 0) {
			if (performance.now() > deadline) throw new Error(`containers still there after removal: ${listed().join(", ")}`);
			// Docker removes a --rm container in its own time and says nothing when it is done.
			await Bun.sleep(200);
		}
	}

	/** Removes the task's two networks, and fails the test if either is still there. */
	function removeNetworks(): void {
		for (const name of [`sf-task-${taskId}`, `sf-egress-${taskId}`]) {
			if (docker("network", "inspect", name).ok) docker("network", "rm", name);
			if (docker("network", "inspect", name).ok) throw new Error(`docker network ${name} was left behind`);
		}
	}

	afterAll(async () => {
		await removeContainers();
		removeNetworks();
		rmSync(shared, { recursive: true, force: true });
	});

	async function sandboxNetwork(): Promise<TaskNetwork> {
		mkdirSync(stateDir, { recursive: true });
		recordLog(logPath);
		const log = EventLog.open(logPath);
		await writeHaltFile({ log, approvers: (await loadCheckout(root)).approvers, haltDir });
		log.close();
		network = await startTaskNetwork(gatewayImage, { taskId, laneId: lane, repo: "sf-console/test", profile: { name: "none", hosts: [], methods: [], readOnly: [] }, haltDir });
		return network;
	}

	afterEach(async () => {
		await removeContainers();
		await network?.stop();
		network = undefined;
		removeNetworks();
	});

	test("the Stop page raises a halt before anything is recorded, creating the log", async () => {
		const console = serve(null);
		const scope = `repo:sf-console-test/run-${pid}`;
		const answer = await haltForm(console, { token: await tokenFromStopPage(console), scope, by: APPROVER, reason: "" });
		expect([answer.status, answer.headers.location]).toEqual([303, "/stop?raised=1"]);
		expect(readLog(logPath).events.map(event => [event.type, event.payload])).toEqual([["halt.raised", { scope, reason: "" }]]);
		expect((await get(console, "/stop?raised=1")).body).toContain(`Halt raised on repository ${scope.slice(5)} by ${APPROVER}`);
	}, 60_000);

	test("a charter that doesn't load keeps neither the Stop page nor the halt from working", async () => {
		const console = serve();
		await Bun.write(join(root, "lanes/0001-alpha.md"), "---\nid: lane-a\nbudget: [not, a, budget\n---\n");
		const home = await get(console, "/");
		expect([home.status, home.body.includes("The checkout can&#39;t be read"), home.body.includes("The Stop page says whether a halt can still be raised."), home.body.includes("still raises a halt")]).toEqual([500, true, true, false]);
		const page = await get(console, "/stop");
		expect(page.status).toBe(200);
		expect(page.body).toContain("The checkout can't be read (");
		expect(page.body).toContain("Raising a halt needs only the approver roster");
		expect(page.body).toContain('<input name="scope" required');
		const scope = `repo:sf-console-test/broken-${pid}`;
		const answer = await haltForm(console, { token: await tokenFromStopPage(console), scope, by: APPROVER, reason: "checkout broken" });
		expect(answer.status).toBe(303);
		expect(readLog(logPath).events.at(-1)?.payload).toEqual({ scope, reason: "checkout broken" });
		expect(JSON.parse(readFileSync(join(haltDir, HALT_FILE_NAME), "utf8")).scopes).toContain(scope);
	}, 60_000);

	test("a halt raised through it stops the scope's sandbox within 60 seconds, and records halt.raised", async () => {
		const taskNetwork = await sandboxNetwork();
		const console = serve(null);
		const proc = startSandbox(sandboxImage, { taskId, laneId: lane, repo: "sf-console/test", network: taskNetwork.name, workspace, command: ["sh", "-c", 'trap "" TERM; echo ready; while true; do sleep 1; done'], readOnly: [] });
		proc.stdin.end();
		const reader = proc.stdout.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
		reader.releaseLock();
		const started = performance.now();
		const answer = await haltForm(console, { token: await tokenFromStopPage(console), scope: `lane:${lane}`, by: APPROVER, reason: "from the console" });
		expect([answer.status, answer.headers.location]).toEqual([303, `/stop?raised=${EVENTS.length + 1}`]);
		// The redirect makes a reload a GET: it shows the halt, and sends nothing again.
		const shown = await get(console, answer.headers.location ?? "");
		expect(shown.body).toContain(`Halt raised on lane ${lane} by ${APPROVER}`);
		expect(readLog(logPath).head).toBe(EVENTS.length + 1);
		const exited = await Promise.race([proc.exited, Bun.sleep(60_000).then(() => "still running")]);
		expect(exited).not.toBe("still running");
		expect(performance.now() - started).toBeLessThan(60_000);
		const last = readLog(logPath).events.at(-1);
		expect([last?.type, last?.actor, last?.payload]).toEqual(["halt.raised", APPROVER, { scope: `lane:${lane}`, reason: "from the console" }]);
		expect(JSON.parse(readFileSync(join(haltDir, HALT_FILE_NAME), "utf8")).scopes).toContain(`lane:${lane}`);
	}, 180_000);

	test("a sandbox can't reach the console's port, directly or through its gateway", async () => {
		const taskNetwork = await sandboxNetwork();
		const console = serve(null);
		const port = console.port;
		const script = [
			'const net = require("net");',
			"const reach = (host, port) => new Promise(resolve => {",
			"  const socket = net.connect(port, host);",
			'  const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);',
			'  socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });',
			'  socket.on("error", error => { clearTimeout(timer); resolve("error " + error.code); });',
			"});",
			`const viaGateway = await fetch("http://host.docker.internal:${port}/", { proxy: "http://gateway:${PROXY_PORT}" }).then(response => response.text().then(body => response.status + " " + body.slice(0, 40)), error => "error " + error.message);`,
			"console.log(JSON.stringify({",
			`  gateway: await reach("gateway", ${PROXY_PORT}),`,
			`  hostInternal: await reach("host.docker.internal", ${port}),`,
			`  loopback: await reach("127.0.0.1", ${port}),`,
			`  bridge: await reach("172.17.0.1", ${port}),`,
			"  viaGateway,",
			"}));",
		].join("\n");
		const proc = startSandbox(sandboxImage, { taskId, laneId: lane, repo: "sf-console/test", network: taskNetwork.name, workspace, command: ["bun", "-e", script], readOnly: [] });
		proc.stdin.end();
		const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		const result = JSON.parse(out.trim().split("\n").at(-1) ?? "null") as Record<string, string> | null;
		if (result === null) throw new Error(`the probe printed nothing: ${err}`);
		// The probe reaches its own gateway, so the network works and the refusals below are real.
		expect(result.gateway).toBe("connected");
		for (const key of ["hostInternal", "loopback", "bridge"]) expect([key, result[key]]).toEqual([key, expect.not.stringMatching(/^connected$/)]);
		expect(result.viaGateway).not.toContain("straight-facts");
		expect(result.viaGateway).not.toMatch(/^200 /);
	}, 180_000);
});

const chrome = findChrome();

// Without Chrome or Chromium on the machine there is no browser to drive: the test says so and is skipped.
describe.skipIf(chrome === undefined)("the Stop page in a real browser (headless Chrome)", () => {
	/** Waits for `check` to hold, as a browser does its work in its own time; fails after `ms`. */
	async function until(check: () => Promise<boolean> | boolean, ms: number): Promise<void> {
		const deadline = performance.now() + ms;
		while (!(await check())) {
			if (performance.now() > deadline) throw new Error("timed out waiting on the browser");
			// The browser gives no event this test can await without a client library.
			await Bun.sleep(100);
		}
	}

	test("submitting the form as a browser does records halt.raised, and the redirect shows it", async () => {
		const console = serve();
		const browser = await launchChrome(chrome ?? "", join(dir, "chrome"));
		try {
			const page = await browser.open(console.url.replace(/\/$/, "/stop"));
			await until(async () => (await page("document.readyState")) === "complete" && (await page("location.pathname")) === "/stop", 15_000);
			const scope = `repo:sf-console-browser/run-${process.pid}`;
			const filled = await page(`(() => {
				const select = document.querySelector("select[name=scope]");
				const option = document.createElement("option");
				option.value = option.textContent = ${JSON.stringify(scope)};
				select.append(option);
				select.value = ${JSON.stringify(scope)};
				document.querySelector("input[name=by]").value = ${JSON.stringify(APPROVER)};
				document.querySelector("textarea[name=reason]").value = "from a browser";
				document.querySelector("form").requestSubmit();
				return true;
			})()`);
			expect(filled).toBe(true);
			await until(() => readLog(logPath).events.some(event => event.type === "halt.raised" && event.actor === APPROVER && JSON.stringify(event.payload) === JSON.stringify({ reason: "from a browser", scope })), 30_000);
			const raised = readLog(logPath).events.findLast(event => event.type === "halt.raised")?.seq;
			if (dockerAvailable) {
				// The kill succeeds, so the server redirects and the browser follows it.
				await until(async () => (await page("location.search")) === `?raised=${raised}`, 30_000);
				expect(String(await page("document.body.innerText"))).toContain("It is in force");
			} else {
				// The kill fails without Docker: the page says the halt was recorded and did not finish.
				await until(async () => String(await page("document.body ? document.body.innerText : ''")).includes("But it did not finish"), 30_000);
			}
		} finally {
			await browser.close();
		}
	}, 90_000);
});
