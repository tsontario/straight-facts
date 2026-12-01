import { join } from "node:path";
import { HALT_DIR, openEventLog, STATE_DIR } from "../control-plane/state";
import { ORCHESTRATOR_LOCK, orchestratorHolder } from "../orchestrator/lock";
import { githubIssues } from "./issues";
import { approvalsPass } from "./pass";

/**
 * `straight-facts approvals` (decision 0002 §5):
 *
 *   bun src/approvals/cli.ts sync              one pass over the approvals channel
 *   bun src/approvals/cli.ts watch [--every S] a pass every S seconds (default 30)
 *
 * A pass delivers pending interruptions and in-force halts as issues, then records the
 * approvers' replies and lifts the halts they lift. Approved actions are carried out by
 * the task's own session, which checks each approval with GitHub first.
 *
 * The orchestrator (`bun src/orchestrator/cli.ts start`) runs the same pass on the same
 * interval, so `watch` refuses to start, and stops before its next pass, exiting 1, while
 * an orchestrator holds its lock, `orchestrator.lock` in the state directory (decision
 * 0007 §1). Run one watcher, and
 * none beside an orchestrator: two would each deliver a pending interruption before
 * either recorded it, and post it twice. A pass that fails with one issue goes on with
 * the others, and `sync` then exits 1. Where the last pass read comments up to is kept in
 * the state directory, so the next `sync`, or a restarted watcher, reads only what came
 * after.
 */
const args = process.argv.slice(2);
const at = args.indexOf("--every");
const every = at === -1 ? 30 : Number(args[at + 1]);
if (args[0] !== "sync" && args[0] !== "watch") {
	console.error("usage: bun src/approvals/cli.ts sync | watch [--every seconds]");
	process.exit(2);
}
if (args[0] === "watch" && (!Number.isInteger(every) || every < 5)) {
	console.error("approvals: --every takes a whole number of seconds, at least 5");
	process.exit(2);
}
/** Says so, and returns true, if an orchestrator holds its lock: it runs the approvals pass itself. */
const orchestratorRuns = (): boolean => {
	const holder = orchestratorHolder(STATE_DIR);
	if (holder === undefined) return false;
	console.error(`approvals: an orchestrator, process ${holder}, holds ${join(STATE_DIR, ORCHESTRATOR_LOCK)} and runs the approvals pass itself; don't run watch beside it`);
	process.exitCode = 1;
	return true;
};
if (args[0] === "watch" && orchestratorRuns()) process.exit(1);

const log = openEventLog();
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pass = await approvalsPass({
	log,
	issues: githubIssues(),
	haltDir: HALT_DIR,
	cursorPath: join(STATE_DIR, "approvals-cursor.json"),
	onError: (issue, error) => {
		process.exitCode = 1;
		console.error(`approvals: ${issue === 0 ? "" : `issue #${issue}: `}${message(error)}`);
	},
});

try {
	if (args[0] === "sync") {
		await pass();
	} else {
		// An orchestrator started since, which runs the pass itself, stops the watcher.
		while (!orchestratorRuns()) {
			// A failed pass, say GitHub being unreachable, is reported and retried.
			await pass().catch((error: unknown) => console.error(`approvals: ${message(error)}`));
			await Bun.sleep(every * 1000);
		}
	}
} finally {
	log.close();
}
