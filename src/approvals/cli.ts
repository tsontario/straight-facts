import { loadApprovers } from "../control-plane/roster";
import { HALT_DIR, openEventLog } from "../control-plane/state";
import { syncChannel } from "./channel";
import { githubIssues } from "./issues";

/**
 * `straight-facts approvals` (decision 0002 §5):
 *
 *   bun src/approvals/cli.ts sync              one pass over the approvals channel
 *   bun src/approvals/cli.ts watch [--every S] a pass every S seconds (default 30)
 *
 * A pass delivers pending interruptions and in-force halts as issues, then records the
 * approvers' replies and lifts the halts they lift. Approved actions are carried out by
 * the task's own session, which checks each approval with GitHub first.
 */
const args = process.argv.slice(2);
const every = Number(args[args.indexOf("--every") + 1] ?? "30");
if (args[0] !== "sync" && args[0] !== "watch") {
	console.error("usage: bun src/approvals/cli.ts sync | watch [--every seconds]");
	process.exit(2);
}
if (args[0] === "watch" && (!Number.isInteger(every) || every < 5)) {
	console.error("approvals: --every takes a whole number of seconds, at least 5");
	process.exit(2);
}

const log = openEventLog();
const issues = githubIssues();
const pass = async (): Promise<void> => {
	// The roster is read each pass, so a roster change takes effect without a restart.
	const approvers = await loadApprovers();
	await syncChannel({ log, approvers, issues, halt: { log, approvers, haltDir: HALT_DIR } });
};

try {
	if (args[0] === "sync") {
		await pass();
	} else {
		for (;;) {
			// A failed pass, say GitHub being unreachable, is reported and retried.
			await pass().catch((error: unknown) => console.error(`approvals: ${error instanceof Error ? error.message : String(error)}`));
			await Bun.sleep(every * 1000);
		}
	}
} finally {
	log.close();
}
