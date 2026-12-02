import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKOUT_ROOT, loadCheckout, type Checkout } from "../read-model/checkout";
import { EventLog, type LoggedEvent } from "../event-log/event-log";
import { HALT_FILE_NAME } from "../gateway/halt";
import { readLog } from "../read-model/log";
import { localTime } from "../read-model/phrasebook";
import { flow, halt, home, lane, ledger, rules, task, type ReadModelInput } from "../read-model/projections";
import { APPROVER, AS_OF, EVENTS, eventTime, recordLog, writeCheckout } from "../read-model/test-support";
import { factctl, USAGE } from "./factctl";

// factctl gives times in the machine's time zone: these tests read them in UTC, wherever they run.
process.env.TZ = "UTC";

const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the factctl halt tests in CI");

let dir: string;
let root: string;
let logPath: string;
let haltDir: string;
let checkout: Checkout;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "sf-factctl-"));
	root = join(dir, "checkout");
	logPath = join(dir, "state", "events.sqlite");
	haltDir = join(dir, "state", "halt");
	writeCheckout(root);
	checkout = await loadCheckout(root);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

interface Run {
	readonly code: number;
	readonly out: string;
	readonly err: string;
}

async function run(...args: string[]): Promise<Run> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await factctl(args, {
		logPath,
		haltDir,
		openLog: () => EventLog.open(logPath),
		checkoutRoot: root,
		now: () => AS_OF,
		out: text => out.push(text),
		err: text => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

function recorded(): void {
	mkdirSync(join(dir, "state"));
	recordLog(logPath);
}

function readModel(at?: number): ReadModelInput {
	return { log: readLog(logPath, at), checkout, asOf: at === undefined ? AS_OF : new Date(eventTime(at)) };
}

/** Runs SQL on the log file from a second connection, as an out-of-band writer would. */
function raw(...statements: string[]): void {
	const db = new Database(logPath);
	try {
		for (const statement of statements) db.run(statement);
	} finally {
		db.close();
	}
}

/** The log's events, as a second connection reads them. */
function logged(): readonly LoggedEvent[] {
	return readLog(logPath).events;
}

describe("factctl's rooms", () => {
	beforeEach(recorded);

	test("--json prints each room's projection itself, as the read model computes it", async () => {
		const read = readModel();
		const cases: [string[], unknown][] = [
			[["home"], home(read)],
			[["flow"], flow(read)],
			[["lane", "lane-a"], lane(read, "lane-a")],
			[["task", "t-1"], task(read, "t-1")],
			[["ledger", "--type", "halt.raised"], ledger(read.log, { type: "halt.raised" })],
			[["ledger", "--task", "t-1", "--lane", "lane-a", "--limit", "2"], ledger(read.log, { task: "t-1", lane: "lane-a", limit: 2 })],
			[["halt", "status"], halt(read)],
			[["rules"], rules(checkout)],
		];
		for (const [args, projection] of cases) {
			const result = await run(...args, "--json");
			expect([args, result.code, result.err]).toEqual([args, 0, ""]);
			expect(JSON.parse(result.out)).toEqual(projection);
		}
	});

	test("--at replays to an event: the figures are as of that event, and its time", async () => {
		const result = await run("flow", "--at", "8", "--json");
		expect(JSON.parse(result.out)).toEqual(flow(readModel(8)));
		expect(JSON.parse((await run("home", "--at", "8", "--json")).out)).toEqual(home(readModel(8)));
		const text = await run("ledger", "--at", "4");
		expect(text.out.split("\n").slice(0, 2)).toEqual(["replay: as of event 4 of 21; charters, laws, decisions and main's history are as in the checkout now; record intact [hash chain verified, 21 events]", "4 of 4 matching events"]);
		expect(text.out.split("\n").slice(2).map(line => Number(line.split("  ")[0]))).toEqual([1, 2, 3, 4]);
		expect(await run("flow", "--at", "22")).toEqual({ code: 1, out: "", err: "factctl: the log holds 21 events, so there is no event 22" });
	});

	test("the text form leads with plain words, and prints what the log lacks as not recorded, never as 0", async () => {
		const flowLines = (await run("flow")).out.split("\n");
		expect(flowLines).toContain("  wall-clock window: none given, so every task is refused [not recorded]");
		expect(flowLines).toContain("    1. Alpha works.: Not known");
		expect(flowLines).toContain("  open decisions: 1 [breaker: not recorded; recent defects: not recorded]");
		expect(flowLines).toContain("needs you: 3 (factctl home); interruptions recorded: 3 [time spent on them: not recorded]");
		expect(flowLines).toContain("supervision: in force: every merge needs the approver [L-0001 [review], L-0005 [ci], L-0006 [advisory], L-0024 [review, ci], L-0027 not recorded]");
		expect(flowLines).toContain("    t-3  never recorded by an approver  Hit a problem  [title not recorded]");
		expect((await run("task", "t-3")).out.split("\n")).toContain("  Hit a problem: It was refused, so never recorded: the task file gives no acceptance criteria. [task.refused: no_criteria, event 14]");
		// Stations and lamps by their plain names; every station is recorded, Main included: no column says not recorded.
		expect(flowLines).toContain("stations: Queued > Working > Checks > Verifying > Awaiting your review > Merged");
		expect(flowLines[0]).toBe("factory: Stopped");
		const laneLines = (await run("lane", "lane-a")).out.split("\n");
		expect(laneLines).toContain("1. Alpha works. — Not known; nothing yet");
		// Tasks recorded before serves: what they serve is not recorded, and they aren't upkeep.
		expect(laneLines).toContain("recorded before tasks named the criteria they serve: t-1, t-2");
		expect(laneLines.filter(line => line.includes("upkeep"))).toEqual([]);
		// Met is said once, never per criterion.
		expect(laneLines.filter(line => line.includes("met"))).toEqual(["  progress: 2 criteria: 0 built, 0 in progress, 0 not started, 2 not known [not recorded]; met is recorded by the approver closing the lane"]);
		const homeLines = (await run("home")).out.split("\n");
		expect(homeLines).toContain("main's history can't be read [not recorded], so no merged pull request is known");
		// A closed lane's charter records no closed date, so it says where to look.
		expect(homeLines).toContain("  lane-c Gamma: closed [closed date not recorded: the pull request that closed it is in main's history]");
		const taskLines = (await run("task", "t-2")).out.split("\n");
		// What the log lacks sits only in the bracketed raw facts (decision 0008 §3); lines with nothing to say are left out.
		expect(taskLines.filter(line => line.replace(/\[[^\]]*\]/g, "").includes("not recorded"))).toEqual([]);
		expect(taskLines.filter(line => /^(pull request|hand run ended|closed|verified):/.test(line))).toEqual([]);
		expect(taskLines.filter(line => line.includes("recorded spend") && line.indexOf("recorded spend") !== line.lastIndexOf("recorded spend"))).toEqual([]);
		const session = taskLines.findIndex(line => line.startsWith("  a session, started"));
		expect(taskLines[session]).toEndWith("[event 13; model model-x; number, purpose and minutes allowed not recorded]");
		expect(taskLines[session + 1]).toBe("    no end recorded [not recorded] [sandbox stop not recorded]");
		expect(homeLines).toContain("     its decision, options, recommendation and evidence are on the issue, not in the log [not recorded]");
		expect(homeLines.find(line => line.includes("reply on the issue"))).toEndWith("reply on the issue: /approve until YYYY-MM-DD or /refuse; no expiry until granted [request req-1, event 9]");
		// t-1 was run by hand: where it is says so, without the state words of a station it isn't followed at.
		expect((await run("task", "t-1")).out.split("\n")).toContain("lane: lane-a; where it is: Run by hand: nothing recorded after submission [Gates]");
	});

	test("a deadline an older recording gives as a date is printed in local time, its raw value bracketed", async () => {
		const first = EVENTS[0];
		if (first === undefined) throw new Error("no first event");
		const { deadline_minutes: _, ...older } = first.payload as Record<string, unknown>;
		logPath = join(dir, "state", "older.sqlite");
		recordLog(logPath, [{ ...first, payload: { ...older, deadline: "2026-11-30T22:33:00.000Z" } }]);
		const line = (await run("task", "t-1")).out.split("\n").find(text => text.startsWith("repository: "));
		expect(line).toContain("; deadline: 2026-11-30 22:33 UTC [");
		expect(line).toEndWith("; minutes allowed not recorded; deadline 2026-11-30T22:33:00.000Z]");
	});

	test("the ledger prints every event with the chain verified", async () => {
		const result = await run("ledger");
		const lines = result.out.split("\n");
		expect(lines.slice(0, 2)).toEqual(["21 events; record intact [hash chain verified, 21 events]", "21 of 21 matching events"]);
		expect(lines[2]).toBe(`1  ${localTime(eventTime(1))}  ${APPROVER} recorded the task t-1.  [task.recorded  ${APPROVER}  lane-a  t-1  ${JSON.stringify(logged()[0]?.payload)}]`);
		expect(lines[16]).toBe(`15  ${localTime(eventTime(15))}  The factory asked you to decide: a sandbox image's pin is more than 31 days old.  [interruption.pending  control-plane  -  -  ${JSON.stringify(logged()[14]?.payload)}]`);
	});

	test("the ledger reports a broken chain, and exits 1", async () => {
		raw("DROP TRIGGER events_no_update", `UPDATE events SET payload = '{"code":"secret"}' WHERE seq = 6`);
		const result = await run("ledger");
		expect(result.code).toBe(1);
		expect(result.out.split("\n")[0]).toBe("21 events; record broken at event 6 [hash does not match the event's contents]");
		const json = await run("ledger", "--json");
		expect([json.code, JSON.parse(json.out).log.chain]).toEqual([1, { ok: false, seq: 6, reason: "hash does not match the event's contents" }]);
		// Every room that reads the log says so.
		const flowRun = await run("flow");
		expect([flowRun.code, flowRun.out.split("\n").find(line => line.includes("record broken"))]).toEqual([1, `21 events; record broken at event 6 [hash does not match the event's contents]; as of ${localTime(AS_OF.toISOString())}`]);
		expect((await run("home")).code).toBe(1);
	});

	test("the ledger reports a payload that isn't JSON as the break, and lists the events before it", async () => {
		raw("DROP TRIGGER events_no_update", "UPDATE events SET payload = 'not json' WHERE seq = 6");
		const result = await run("ledger");
		const lines = result.out.split("\n");
		// The log holds 21 events: only those before the break can be listed.
		expect([result.code, lines[0], lines[1]]).toEqual([1, "21 events; record broken at event 6 [payload is not JSON the log accepts]", "5 of 5 matching events"]);
		const replay = await run("ledger", "--at", "12");
		expect([replay.code, replay.out.split("\n")[0]]).toEqual([1, "replay: as of event 12 of 21; charters, laws, decisions and main's history are as in the checkout now; record broken at event 6 [payload is not JSON the log accepts]"]);
	});

	test("supervision prints as lifted only when each of the five laws is in force, and says merges still need an approver", async () => {
		const rulesLine = async (): Promise<string | undefined> => (await run("rules")).out.split("\n").find(line => line.startsWith("supervision"));
		expect(await rulesLine()).toBe("supervision: in force: every merge needs the approver [L-0001 [review], L-0005 [ci], L-0006 [advisory], L-0024 [review, ci], L-0027 not recorded]");
		await Bun.write(join(root, "laws/L-0006-reserved.md"), "---\nid: L-0006\ntitle: Reserved\nstatus: active\nenforcement: [ci]\n---\n");
		await Bun.write(join(root, "laws/L-0027-budgets.md"), "---\nid: L-0027\ntitle: Budgets\nstatus: active\nenforcement: [runtime]\n---\n");
		expect(await rulesLine()).toBe("supervision: lifted (L-0037 §2); every merge still needs the approver (L-0039) [L-0001 [review], L-0005 [ci], L-0006 [ci], L-0024 [review, ci], L-0027 [runtime]]");
	});

	test("prints spend as the spend the model proxy recorded", async () => {
		expect((await run("flow")).out.split("\n")).toContain("  budget: recorded spend $0.15 of $10.00, $9.85 left; 700 of 1,000,000 tokens, 999,300 left");
	});

	test("no read leaves the log any different", async () => {
		const files = (): Record<string, Buffer> => Object.fromEntries(readdirSync(join(dir, "state")).map(name => [name, readFileSync(join(dir, "state", name))]));
		// The reader may create an empty WAL file where the last writer's close removed it.
		await run("ledger");
		const before = files();
		for (const args of [["home"], ["flow"], ["lane", "lane-b"], ["task", "t-1"], ["ledger", "--json"], ["halt", "status"], ["rules"], ["flow", "--at", "3"]]) {
			expect((await run(...args)).code).toBe(0);
		}
		expect(files()).toEqual(before);
		expect(existsSync(haltDir)).toBe(false);
	});

	test("home prints the briefing: the headline, each thing that needs you, what moves and waits, what just happened, and the lanes", async () => {
		const result = await run("home");
		expect(result.code).toBe(0);
		const lines = result.out.split("\n");
		expect(lines[0]).toBe("3 things need you.");
		const needs = lines.indexOf("needs you: 3");
		expect(lines.slice(needs + 1, needs + 4)).toEqual([
			`  1. A halt of lane lane-b is in force, since ${localTime(eventTime(17))}. It is lifted on the approval channel: reply /lift on its approvals issue. Raised by ${APPROVER}: beta misbehaves [lane:lane-b, event 17]`,
			"  2. The Beta lane's wall-clock window is not given, so every task for it is refused. [lane:lane-b: not recorded]",
			"  3. t-1 asks you to approve: raise the task's budget by $1 and 1000 tokens.",
		]);
		// t-1 was run by hand: nothing records its pull request after submission, so it is folded apart, not moving.
		const moving = lines.indexOf("moving now: 1");
		expect(lines[moving + 1]).toStartWith("  t-2: Working for ");
		expect(lines.find(line => line.startsWith("run by hand, nothing recorded after submission: 1"))).toBeDefined();
		expect(lines).toContain(`  t-1: submitted as pull request #7, ${localTime(eventTime(8))}; “Write the alpha docs.” [event 8]`);
		expect(lines).toContain("waiting to start: 0");
		expect(lines).toContain("  Queued tasks start when the orchestrator runs (bun src/orchestrator/cli.ts start).");
		const recent = lines.indexOf("recently, newest first (the whole log: factctl ledger):");
		expect(lines.slice(recent + 1, recent + 3)).toEqual([
			`  ${localTime(eventTime(21))}  The halt of lane lane-b was reported on approvals issue #43.  [event 21, halt.reported]`,
			`  ${localTime(eventTime(20))}  @someone-else lifted the halt of lane lane-b.  [event 20, halt.lifted]`,
		]);
		expect(lines).toContain("  lane-a Alpha: 0 of 2 criteria built [----------]; recorded spend $0.15 of $10.00; 12 days left (factctl lane lane-a)");
		expect(lines).toContain("    still open: 1. Alpha works; 2. Alpha is documented");
		expect(lines).toContain("raised, no answer recorded: 1");
		expect(lines.at(-1)).toBe("interruptions recorded: 3 (approval requests 1, other decisions asked of you 1, halt reports 1) [time spent on them: not recorded]");
		expect(JSON.parse((await run("home", "--json")).out)).toEqual(home(readModel()));
	});

	test("the Vision's and the Desk's commands are gone: home replaces them", async () => {
		for (const command of ["vision", "desk"]) {
			const result = await run(command);
			expect([command, result.code, result.err.startsWith(`factctl: unknown command: ${command}`)]).toEqual([command, 2, true]);
		}
		expect(USAGE).not.toMatch(/vision|desk/);
	});
});

describe("factctl halt", () => {
	beforeEach(recorded);

	test.skipIf(!dockerAvailable)("raises a halt through the halt's own code: recorded as halt.raised and written to the halt file", async () => {
		// A repository no container is labelled with, so the kill stops nothing.
		const scope = `repo:sf-factctl-test/run-${process.pid}`;
		const result = await run("halt", `repo:SF-Factctl-Test/run-${process.pid}`, "--by", APPROVER, "--reason", "checking the halt");
		expect(result).toEqual({ code: 0, out: `halted ${scope}; stopped 0 container(s)`, err: "" });
		const last = logged().at(-1);
		expect([last?.seq, last?.type, last?.actor, last?.payload]).toEqual([22, "halt.raised", APPROVER, { scope, reason: "checking the halt" }]);
		expect(JSON.parse(readFileSync(join(haltDir, HALT_FILE_NAME), "utf8"))).toEqual({ scopes: ["lane:lane-b", scope] });
		expect(JSON.parse((await run("halt", "status", "--json")).out).inForce.map((entry: { scope: string }) => entry.scope)).toEqual(["lane:lane-b", scope]);
	}, 60_000);

	test.skipIf(!dockerAvailable)("raises a halt when a charter, the budget file or a laws directory can't be read, as the halt reads only the roster", async () => {
		await Bun.write(join(root, "lanes/0001-alpha.md"), "---\nid: lane-a\nbudget: [not, a, budget\n---\n");
		await Bun.write(join(root, "lanes/factory-budget.yml"), "money_usd: [\n");
		rmSync(join(root, "amendments"), { recursive: true });
		expect((await run("flow")).code).not.toBe(0);
		const scope = `repo:sf-factctl-test/broken-${process.pid}`;
		expect(await run("halt", scope, "--by", APPROVER, "--reason", "checkout broken")).toEqual({ code: 0, out: `halted ${scope}; stopped 0 container(s)`, err: "" });
		expect(logged().at(-1)?.payload).toEqual({ scope, reason: "checkout broken" });
		expect(JSON.parse(readFileSync(join(haltDir, HALT_FILE_NAME), "utf8")).scopes).toContain(scope);
	}, 60_000);

	test("refuses what the halt refuses, and records nothing", async () => {
		const cases: [string[], string][] = [
			[["halt", "lane:Not_A_Lane", "--by", APPROVER], 'factctl: not a halt scope: "lane:Not_A_Lane" (use factory, lane:<id> or repo:<owner>/<name>)'],
			// A repository no container carries: were the check to fail, the halt would stop nothing outside the test.
			[["halt", `repo:sf-factctl-test/refused-${process.pid}`, "--by", "@nobody"], "factctl: @nobody is not an approver"],
			[["halt", `repo:sf-factctl-test/refused-${process.pid}`, "--by", "control-plane"], "factctl: control-plane is reserved for the control plane: raise a halt as yourself"],
		];
		for (const [args, message] of cases) {
			expect(await run(...args)).toEqual({ code: 1, out: "", err: message });
		}
		expect(logged().length).toBe(EVENTS.length);
		expect(existsSync(haltDir)).toBe(false);
	});

	test("never lifts a halt, and writes nothing when asked to", async () => {
		const result = await run("halt", "lift", "lane:lane-b", "--by", APPROVER);
		expect(result).toEqual({ code: 1, out: "", err: "factctl: factctl does not lift a halt (decision 0005 §3). An approver lifts one by replying /lift on its approvals issue." });
		expect(logged().length).toBe(EVENTS.length);
		expect((await run("halt", "status")).out.split("\n")[0]).toBe("halted: lane lane-b");
	});

	test("takes the halt command's arguments and no others", async () => {
		// A repository no container carries, so were a refusal to fail the halt would stop nothing outside the test.
		const scope = `repo:sf-factctl-test/usage-${process.pid}`;
		for (const args of [["halt", scope], ["halt", scope, "--by", APPROVER, "--at", "3"], ["halt", scope, "--by", APPROVER, "--json"], ["halt", "status", "--by", APPROVER], ["halt"]]) {
			const result = await run(...args);
			expect([args, result.code, result.err.endsWith(USAGE)]).toEqual([args, 2, true]);
		}
		expect(logged().length).toBe(EVENTS.length);
	});
});

describe("factctl's usage", () => {
	test("a command it doesn't know, or an option a command doesn't take, prints the usage and exits 2", async () => {
		recorded();
		for (const args of [[], ["status"], ["rules", "--at", "3"], ["flow", "extra"], ["home", "extra"], ["floor"], ["lane"], ["ledger", "--limit", "x"], ["flow", "--verbose"]]) {
			const result = await run(...args);
			expect([args, result.code, result.out, result.err.endsWith(USAGE)]).toEqual([args, 2, "", true]);
		}
	});

	test("home on a log that can't be read says it is the one thing that needs you, and exits 1", async () => {
		mkdirSync(join(dir, "state"));
		await Bun.write(logPath, "this is not a database");
		const result = await run("home");
		expect(result.code).toBe(1);
		const lines = result.out.split("\n");
		expect(lines.slice(0, 3)).toEqual(["1 thing needs you.", "", "needs you: 1"]);
		expect(lines[3]).toStartWith("  1. The event log can't be read, so nothing the factory recorded can be shown. [");
		expect(lines[3]).toContain("not an SQLite database");
		// Every other room reports the fault as before.
		expect((await run("flow")).code).toBe(1);
	});

	test("a room that reads the log says when there is none, and creates nothing", async () => {
		expect(await run("home")).toEqual({ code: 1, out: "", err: `factctl: no event log at ${logPath}` });
		expect(existsSync(join(dir, "state"))).toBe(false);
		expect((await run("rules")).code).toBe(0);
	});

	test("docs/operations.md gives the usage exactly as factctl prints it", () => {
		expect(readFileSync(join(CHECKOUT_ROOT, "docs/operations.md"), "utf8")).toContain(`\`\`\`\n${USAGE}\n\`\`\``);
	});

	test("runs as a command, reading the log in the state directory and the checkout it is in", () => {
		recorded();
		const result = Bun.spawnSync(["bun", join(CHECKOUT_ROOT, "src/factctl/factctl.ts"), "halt", "status"], { env: { ...process.env, STRAIGHT_FACTS_STATE: join(dir, "state") } });
		// The real roster doesn't hold the fixture's approver, so that approver's lift of the factory halt counts for nothing.
		expect([result.exitCode, result.stdout.toString().split("\n")[0]]).toEqual([0, "halted: the whole factory, lane lane-b"]);
	});
});
