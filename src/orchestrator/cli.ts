import { openEventLog } from "../control-plane/state";
import { SOURCE_REPO } from "../images/images";
import { RecordError, TaskRefused, loadChecks, record } from "./record";
import { TaskFileError, parseTaskFile } from "./task-file";

/**
 * The orchestrator's command (decision 0007).
 *
 *   bun src/orchestrator/cli.ts record <task file> --by @handle
 *
 * `record` checks the task file (`src/orchestrator/task-file.ts` describes it) and, if
 * the task passes, appends `task.recorded` to the event log under the approver's roster
 * handle, and exits. A refused task is recorded only as `task.refused`, with a code
 * (`src/orchestrator/record.ts` lists them); a malformed file, or a handle not on the
 * roster, records nothing. It starts no model proxy and reads no keychain. Nothing runs
 * a recorded task yet: the orchestrator that starts its sessions is decision 0007's
 * step 2.
 */

const USAGE = "usage: bun src/orchestrator/cli.ts record <task file> --by @handle";

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	const at = args.indexOf("--by");
	const by = at === -1 ? undefined : args[at + 1];
	const files = args.filter((_, index) => at === -1 || (index !== at && index !== at + 1));
	const [file] = files;
	if (command !== "record" || by === undefined || file === undefined || files.length !== 1) {
		console.error(USAGE);
		process.exit(2);
	}
	const log = openEventLog();
	try {
		const task = parseTaskFile(await Bun.file(file).text());
		const { plane, options } = await loadChecks(log, by, SOURCE_REPO);
		const checked = await record(plane, task, options);
		console.log(`recorded task ${task.id}: lane ${task.lane}, kind ${checked.kind.name}, base ${checked.base}`);
	} catch (error) {
		if (!(error instanceof TaskFileError || error instanceof TaskRefused || error instanceof RecordError)) throw error;
		console.error(`record: ${error instanceof TaskRefused ? `refused (${error.code}): ` : ""}${error.message}`);
		process.exitCode = 1;
	} finally {
		log.close();
	}
}
