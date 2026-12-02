import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_PORT, startConsole, type RunningConsole } from "../console/server";
import { loadApprovers } from "../control-plane/roster";
import { EventLogError, NoEventLogError, type EventLog } from "../event-log/event-log";
import { EVENT_LOG_PATH, HALT_DIR, openEventLog } from "../control-plane/state";
import { HaltError, raiseHaltAsApprover } from "../halt/halt";
import { CHECKOUT_ROOT, CheckoutError, loadCheckout } from "../read-model/checkout";
import { readInput } from "../read-model/input";
import { ReplayError } from "../read-model/log";
import { flow, halt, home, lane, ledger, ProjectionError, rules, task, type ReadModelInput } from "../read-model/projections";
import type { LedgerFilter, Projection } from "../read-model/types";
import { flowText, haltText, homeText, laneProjectionText, ledgerText, rulesText, taskText, unreadableHomeText } from "./text";

/**
 * `factctl`, the control plane's command line (decision 0005 §2): one entry point with a
 * subcommand for each room. Each prints a projection of the read model, as JSON with
 * `--json` and as text otherwise, and computes no figure of its own. `--at <event>` shows
 * the factory as of that event; charters, laws, decisions and main's history are always as in the checkout.
 *
 * It reads the event log through a read-only connection. The one thing it writes is a
 * halt, through `raiseHaltAsApprover` in `src/halt/` (decision 0005 §3). It does not lift
 * a halt, or do anything else that writes (lane-0003 criterion 4). `console` serves the
 * same projections as pages, on loopback (`src/console/server.ts`).
 */

export const USAGE = [
	"usage: bun src/factctl/factctl.ts <command> [--json]",
	"  home [--at <event>]",
	"  flow [--at <event>]",
	"  lane <lane id> [--at <event>]",
	"  task <task id> [--at <event>]",
	"  ledger [--type <type>] [--task <task id>] [--lane <lane id>] [--limit <n>] [--at <event>]",
	"  rules",
	"  halt status [--at <event>]",
	"  halt <factory|lane:<id>|repo:<owner>/<name>> --by @handle [--reason text]",
	`  console [--port <n>]  (serves the rooms at http://127.0.0.1:<n>/; default ${DEFAULT_PORT})`,
].join("\n");

export interface FactctlContext {
	readonly logPath: string;
	readonly haltDir: string;
	/** Opens the log for writing; only a halt calls it. */
	readonly openLog: () => EventLog;
	readonly checkoutRoot: string;
	readonly now: () => Date;
	readonly out: (text: string) => void;
	readonly err: (text: string) => void;
}

const OPTIONS = {
	json: { type: "boolean" },
	at: { type: "string" },
	type: { type: "string" },
	task: { type: "string" },
	lane: { type: "string" },
	limit: { type: "string" },
	by: { type: "string" },
	reason: { type: "string" },
	port: { type: "string" },
} as const;

/** Which options each command takes, besides `--json`. */
const ACCEPTS: Readonly<Record<string, readonly string[]>> = {
	home: ["at"],
	flow: ["at"],
	lane: ["at"],
	task: ["at"],
	ledger: ["at", "type", "task", "lane", "limit"],
	rules: [],
	"halt status": ["at"],
	"halt raise": ["by", "reason"],
	console: ["port"],
};

class UsageError extends Error {}

/** Runs one command and returns its exit code: 0, 1 when refused or the chain is broken, 2 for a usage error. */
export async function factctl(args: readonly string[], context: FactctlContext): Promise<number> {
	try {
		return await run(args, context);
	} catch (error) {
		if (error instanceof UsageError) {
			if (error.message !== "") context.err(`factctl: ${error.message}`);
			context.err(USAGE);
			return 2;
		}
		if (error instanceof EventLogError || error instanceof ReplayError || error instanceof ProjectionError || error instanceof HaltError || error instanceof CheckoutError) {
			context.err(`factctl: ${error.message}`);
			return 1;
		}
		throw error;
	}
}

async function run(args: readonly string[], context: FactctlContext): Promise<number> {
	const { values, positionals } = parse(args);
	const [command, argument, ...rest] = positionals;
	if (command === undefined) throw new UsageError("");
	if (command === "halt" && argument === "lift") {
		context.err("factctl: factctl does not lift a halt (decision 0005 §3). An approver lifts one by replying /lift on its approvals issue.");
		return 1;
	}
	const key = command === "halt" ? (argument === "status" ? "halt status" : "halt raise") : command;
	const accepted = ACCEPTS[key];
	if (accepted === undefined) throw new UsageError(`unknown command: ${command}`);
	const given = Object.keys(values).filter(name => name !== "json");
	const refused = given.find(name => !accepted.includes(name));
	if (refused !== undefined) throw new UsageError(`${key} takes no --${refused}`);
	const takesArgument = command === "lane" || command === "task" || command === "halt";
	if ((takesArgument && argument === undefined) || (!takesArgument && argument !== undefined) || rest.length > 0) throw new UsageError("");

	if (command === "console") {
		if (values.json) throw new UsageError("console takes no --json");
		const port = values.port === undefined ? DEFAULT_PORT : eventNumber(values.port);
		if (port < 1 || port > 65_535) throw new UsageError(`a port is a whole number from 1 to 65535: ${values.port}`);
		let running: RunningConsole;
		try {
			running = startConsole({ ...context, port });
		} catch (error) {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE") {
				context.err(`factctl: port ${port} is in use; choose another with --port`);
				return 1;
			}
			throw error;
		}
		context.out(`console at ${running.url} (stop it with Ctrl-C)`);
		return 0;
	}

	if (key === "halt raise") {
		if (values.json) throw new UsageError("halt takes --json only with status");
		if (values.by === undefined) throw new UsageError("a halt needs --by @handle");
		// Only the roster, as the halt command reads it: a charter or budget file that fails to
		// load must not keep a halt from being raised (L-0005).
		const approvers = await loadApprovers(join(context.checkoutRoot, "APPROVERS.md"));
		const log = context.openLog();
		try {
			const scope = argument as string;
			const { killed } = await raiseHaltAsApprover({ log, approvers, haltDir: context.haltDir }, scope, values.by, values.reason ?? "");
			context.out(`halted ${scope.startsWith("repo:") ? scope.toLowerCase() : scope}; stopped ${killed.length} container(s)`);
			return 0;
		} finally {
			log.close();
		}
	}

	if (command === "rules") return print(rules(await loadCheckout(context.checkoutRoot)), rulesText, values.json, context);
	const at = values.at === undefined ? undefined : eventNumber(values.at);
	let input: ReadModelInput;
	try {
		input = await readInput({ ...context, at });
	} catch (error) {
		// A log or checkout that can't be read is the one thing that needs the approver (decision 0008 §1): Home says so, and exits 1 as every room does on a fault.
		if (command !== "home" || values.json || error instanceof NoEventLogError || !(error instanceof EventLogError || error instanceof CheckoutError)) throw error;
		context.out(unreadableHomeText(error instanceof CheckoutError ? "checkout" : "log", error.message));
		return 1;
	}
	const snapshot = input.log;
	switch (command) {
		case "home":
			return print(home(input), homeText, values.json, context);
		case "flow":
			return print(flow(input), flowText, values.json, context);
		case "lane":
			return print(lane(input, argument as string), laneProjectionText, values.json, context);
		case "task":
			return print(task(input, argument as string), taskText, values.json, context);
		case "ledger":
			return print(ledger(snapshot, ledgerFilter(values)), ledgerText, values.json, context);
		default:
			return print(halt(input), haltText, values.json, context);
	}
}

/** Prints the projection; a broken chain, which every log room reports, exits 1. */
function print<P extends Projection>(projection: P, text: (projection: P) => string, json: boolean | undefined, context: FactctlContext): number {
	context.out(json ? JSON.stringify(projection, null, 2) : text(projection));
	return "log" in projection && !projection.log.chain.ok ? 1 : 0;
}

function parse(args: readonly string[]) {
	try {
		return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
}

function ledgerFilter(values: { readonly type?: string; readonly task?: string; readonly lane?: string; readonly limit?: string }): LedgerFilter {
	return {
		...(values.type === undefined ? {} : { type: values.type }),
		...(values.task === undefined ? {} : { task: values.task }),
		...(values.lane === undefined ? {} : { lane: values.lane }),
		...(values.limit === undefined ? {} : { limit: eventNumber(values.limit) }),
	};
}

function eventNumber(text: string): number {
	if (!/^\d+$/.test(text)) throw new UsageError(`not a whole number: ${text}`);
	return Number(text);
}

if (import.meta.main) {
	process.exitCode = await factctl(process.argv.slice(2), {
		logPath: EVENT_LOG_PATH,
		haltDir: HALT_DIR,
		openLog: openEventLog,
		checkoutRoot: CHECKOUT_ROOT,
		now: () => new Date(),
		out: text => console.log(text),
		err: text => console.error(text),
	});
}
