import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The orchestrator's lock, `orchestrator.lock` in the state directory (decision 0007 §1):
 * made only if it isn't there, holding the process id of the orchestrator that made it.
 * One orchestrator runs at a time, holding the only model proxy; `approvals watch`
 * refuses to run while one does, since the orchestrator runs the approvals pass itself;
 * `record --follow` needs one running.
 *
 * A lock whose process no longer runs, left by an orchestrator that crashed, counts as
 * not held: the next orchestrator removes it and takes the lock.
 * - Limit: two orchestrators that start at once and find the same dead holder can both
 *   remove the lock; the second can then remove the first's new one, and both run.
 */

export const ORCHESTRATOR_LOCK = "orchestrator.lock";

export class OrchestratorLocked extends Error {
	override readonly name = "OrchestratorLocked";
}

/** The process id of the running orchestrator that holds the lock in `stateDir`, if one does. */
export function orchestratorHolder(stateDir: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(join(stateDir, ORCHESTRATOR_LOCK), "utf8");
	} catch {
		return undefined;
	}
	const pid = Number.parseInt(text, 10);
	return Number.isInteger(pid) && pid > 0 && processRuns(pid) ? pid : undefined;
}

/**
 * Takes the lock in `stateDir`, removing one whose holder no longer runs. Returns what
 * releases it. Throws `OrchestratorLocked`, naming the holder, if a running process holds it.
 */
export function lockOrchestrator(stateDir: string): () => void {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const path = join(stateDir, ORCHESTRATOR_LOCK);
	for (;;) {
		try {
			writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
			return () => rmSync(path, { force: true });
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
		const holder = orchestratorHolder(stateDir);
		if (holder !== undefined) {
			throw new OrchestratorLocked(`an orchestrator, process ${holder}, holds ${path}; if no orchestrator is running, another process has taken its process id: remove that file`);
		}
		rmSync(path, { force: true });
	}
}

/** Whether a process runs; EPERM means it runs under another user. */
function processRuns(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}
