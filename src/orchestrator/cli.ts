import { join } from "node:path";
import { githubIssues } from "../approvals/issues";
import { approvalsPass } from "../approvals/pass";
import { factoryPublisher } from "../changes/publish";
import { HALT_DIR, STATE_DIR, openEventLog } from "../control-plane/state";
import { SOURCE_REPO, loadImages, pinnedReference } from "../images/images";
import type { ControlPlane } from "../launcher/launcher";
import { fetchRescanReport } from "../launcher/rescan";
import { KeychainError } from "../model-proxy/keychain";
import type { ModelProxy } from "../model-proxy/proxy";
import { startModelProxy } from "../model-proxy/start";
import { followTask, summary } from "./follow";
import { githubPullRequests } from "./github";
import { OrchestratorLocked, lockOrchestrator, orchestratorHolder } from "./lock";
import { Orchestrator } from "./orchestrator";
import { OrchestratorPolicyError, loadOrchestratorPolicy } from "./policy";
import { RecordError, TaskRefused, loadChecks, loadPolicies, record } from "./record";
import { TaskFileError, parseTaskFile } from "./task-file";
import { VerifierPolicyError, loadVerifierPolicy } from "./verifier-policy";

/**
 * The orchestrator's command (decision 0007).
 *
 *   bun src/orchestrator/cli.ts start
 *   bun src/orchestrator/cli.ts record <task file> --by @handle [--follow]
 *
 * `start` runs the orchestrator (`src/orchestrator/orchestrator.ts`) in this terminal until
 * it is stopped. It takes the lock `orchestrator.lock` in the state directory, and refuses
 * to start while another orchestrator holds it; then it reads the roster, taxonomy,
 * charters, factory budget, price policy, images file, `policy/orchestrator.toml` and
 * `tasks/verifier.toml` from this checkout, starts the one model proxy, which asks for the
 * keychain's password, and asks Anthropic whether the key is accepted for each model in the
 * price policy. It runs the approvals pass, as `bun src/approvals/cli.ts watch` does, every
 * 30 seconds. It reads a task's gates from GitHub Actions' check runs and posts verdicts on
 * pull requests as the factory's App (`src/orchestrator/github.ts`). Every minute it fetches
 * `main` into its clone and catches up each open pull request's branch, and reads each
 * task's pull request's state, recording its merge or close (decision 0007 §5). The first
 * SIGINT or SIGTERM stops it starting sessions and catch-ups and waits for the running ones
 * to end; a second stops the sessions at once.
 *
 * `record` checks the task file (`src/orchestrator/task-file.ts` describes it) and, if
 * the task passes, appends `task.recorded` to the event log under the approver's roster
 * handle. A refused task is recorded only as `task.refused`, with a code
 * (`src/orchestrator/record.ts` lists them); a malformed file, or a handle not on the
 * roster, records nothing. It starts no model proxy and reads no keychain: a running
 * orchestrator starts the task's sessions. With `--follow`, it first checks that an
 * orchestrator is running, recording nothing if none is, and after recording follows the
 * task's events until it has submitted or closed, then prints its summary
 * (`src/orchestrator/follow.ts`). It exits 0 if the task submitted, and 1 otherwise.
 */

const USAGE = "usage: bun src/orchestrator/cli.ts start\n       bun src/orchestrator/cli.ts record <task file> --by @handle [--follow]";

/**
 * Why the key check at start failed, for the operator: Anthropic's HTTP status, or
 * `unreachable`. Only a 401 or 403 is the key's fault; a 404 is the model's; anything
 * else, such as 429 or 529, is Anthropic's answer at the time, worth trying again.
 */
export function keyCheckFailure(status: number | "unreachable", model: string): string {
	if (status === "unreachable") return "the model proxy couldn't reach Anthropic to check its key";
	if (status === 401 || status === 403) return `Anthropic refused the model proxy's key (HTTP ${status}): check the API key in the keychain item straight-facts/anthropic`;
	if (status === 404) return `Anthropic doesn't know the model ${model} (HTTP 404): check policy/models.toml`;
	return `Anthropic answered HTTP ${status} to the key check for ${model}; try again`;
}

async function start(): Promise<void> {
	const release = lockOrchestrator(STATE_DIR);
	const log = openEventLog();
	let proxy: ModelProxy | undefined;
	try {
		const [{ plane: checks, lanes, factory, taxonomy, models }, images, limits] = await Promise.all([loadPolicies(log), loadImages(), loadOrchestratorPolicy()]);
		const verifier = await loadVerifierPolicy(models);
		// Docker Desktop's containers reach the host's loopback; on Linux the gateway reaches the host's bridge address.
		proxy = await startModelProxy({ log, hostname: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0", port: 0 });
		// A key Anthropic refuses would fail every call of every session; found here, nothing starts.
		for (const model of models) {
			const status = await proxy.checkKey(model).catch(() => "unreachable" as const);
			if (status !== undefined) throw new KeychainError(keyCheckFailure(status, model));
		}
		const plane: ControlPlane = {
			log,
			approvers: checks.approvers,
			haltDir: HALT_DIR,
			proxy,
			proxyUrl: `http://host.docker.internal:${proxy.port}`,
			images: { sandbox: pinnedReference(images, "sandbox"), gateway: pinnedReference(images, "gateway") },
			rescanReport: fetchRescanReport,
			clone: checks.clone,
			publisher: factoryPublisher(),
			scanner: checks.scanner,
			approvals: githubIssues(),
		};
		const approvals = await approvalsPass({
			log,
			issues: plane.approvals,
			haltDir: HALT_DIR,
			cursorPath: join(STATE_DIR, "approvals-cursor.json"),
			onError: (issue, error) => console.error(`approvals: ${issue === 0 ? "" : `issue #${issue}: `}${error instanceof Error ? error.message : String(error)}`),
		});
		const orchestrator = new Orchestrator({
			plane,
			lanes,
			factory,
			limits,
			taxonomy,
			verifier,
			pullRequests: githubPullRequests,
			workspaces: join(STATE_DIR, "workspaces"),
			approvals,
			say: line => console.error(line),
		});
		const onSignal = (): void => {
			const stopping = orchestrator.interrupt();
			console.error(
				stopping === "stopping"
					? `orchestrator: stopping: no new sessions; waiting for ${orchestrator.running.length} running; interrupt again to stop them`
					: "orchestrator: stopping every running session",
			);
		};
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
		console.error(`orchestrator: started, process ${process.pid}; at most ${limits.sessions} sessions, ${limits.sessionsPerLane} per lane`);
		await orchestrator.run();
		console.error("orchestrator: stopped");
	} finally {
		proxy?.stop();
		log.close();
		release();
	}
}

async function recordTask(file: string, by: string, follow: boolean): Promise<void> {
	if (follow && orchestratorHolder(STATE_DIR) === undefined) {
		console.error("record: no orchestrator is running, so --follow would wait forever; start one with `bun src/orchestrator/cli.ts start`, or record without --follow. Nothing was recorded.");
		process.exitCode = 1;
		return;
	}
	const log = openEventLog();
	try {
		const task = parseTaskFile(await Bun.file(file).text());
		const { plane, options } = await loadChecks(log, by, SOURCE_REPO);
		const checked = await record(plane, task, options);
		console.log(`recorded task ${task.id}: lane ${task.lane}, kind ${checked.kind.name}, base ${checked.base}`);
		if (!follow) return;
		const result = await followTask(log, plane.approvers, task.id, { running: () => orchestratorHolder(STATE_DIR) !== undefined, say: line => console.error(line) });
		if (result === undefined) {
			console.error(`record: the orchestrator stopped before task ${task.id} submitted or closed; it goes on when an orchestrator runs again`);
			process.exitCode = 1;
			return;
		}
		console.log(summary(result));
		process.exitCode = result.outcome === "submitted" ? 0 : 1;
	} finally {
		log.close();
	}
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	const follow = args.includes("--follow");
	const at = args.indexOf("--by");
	const by = at === -1 ? undefined : args[at + 1];
	const files = args.filter((arg, index) => arg !== "--follow" && (at === -1 || (index !== at && index !== at + 1)));
	const [file] = files;
	const valid = command === "start" ? args.length === 0 : command === "record" && by !== undefined && file !== undefined && files.length === 1;
	if (!valid) {
		console.error(USAGE);
		process.exit(2);
	}
	try {
		if (command === "start") await start();
		else if (file !== undefined && by !== undefined) await recordTask(file, by, follow);
	} catch (error) {
		const known = [TaskFileError, TaskRefused, RecordError, KeychainError, OrchestratorLocked, OrchestratorPolicyError, VerifierPolicyError];
		if (!known.some(type => error instanceof type)) throw error;
		console.error(`${command}: ${error instanceof TaskRefused ? `refused (${error.code}): ` : ""}${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
	// A stopped session can leave a grace timer running; the command is over.
	process.exit();
}
