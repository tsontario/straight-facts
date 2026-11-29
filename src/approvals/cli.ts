import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadApprovers } from "../control-plane/roster";
import { HALT_DIR, openEventLog, STATE_DIR } from "../control-plane/state";
import { isRecord } from "../util/guards";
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
 *
 * Run one watcher: two would each deliver a pending interruption before either recorded
 * it, and post it twice. A pass that fails with one issue goes on with the others, and
 * `sync` then exits 1. Where the last pass read comments up to is kept in the state
 * directory, so the next `sync`, or a restarted watcher, reads only what came after.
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

const log = openEventLog();
const issues = githubIssues();
const CURSOR_PATH = join(STATE_DIR, "approvals-cursor.json");
const saved: unknown = await Bun.file(CURSOR_PATH)
	.json()
	.catch(() => undefined);
const savedSince = isRecord(saved) && typeof saved.since === "string" ? new Date(saved.since) : undefined;
const cursor: { since?: Date } = savedSince && !Number.isNaN(savedSince.getTime()) ? { since: savedSince } : {};
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pass = async (): Promise<void> => {
	// The roster is read each pass, so a roster change takes effect without a restart.
	const approvers = await loadApprovers();
	await syncChannel({
		log,
		approvers,
		issues,
		halt: { log, approvers, haltDir: HALT_DIR },
		cursor,
		onError: (issue, error) => {
			process.exitCode = 1;
			console.error(`approvals: ${issue === 0 ? "" : `issue #${issue}: `}${message(error)}`);
		},
	});
	if (cursor.since) {
		// Written whole, then renamed over the old one, so a crash never leaves half a file.
		await writeFile(`${CURSOR_PATH}.new`, JSON.stringify({ since: cursor.since.toISOString() }));
		await rename(`${CURSOR_PATH}.new`, CURSOR_PATH);
	}
};

try {
	if (args[0] === "sync") {
		await pass();
	} else {
		for (;;) {
			// A failed pass, say GitHub being unreachable, is reported and retried.
			await pass().catch((error: unknown) => console.error(`approvals: ${message(error)}`));
			await Bun.sleep(every * 1000);
		}
	}
} finally {
	log.close();
}
