import type { EventLog } from "../event-log/event-log";
import { LABELS, dockerClientEnv } from "../sandbox/sandbox";
import { isRecord } from "../util/guards";
import { ID_PATTERN } from "../util/ids";
import { minutesBetween, openSession, recordedTasks, taskHistory, type RecordedTask, type SessionRecord } from "./tasks";
import { taskProgress } from "./verification";

/**
 * Restarting after a crash (decision 0007 §1). Every session the log shows as started and
 * not ended was lost with the orchestrator that ran it. For each, the next orchestrator,
 * before anything else:
 *
 * 1. kills the session's containers and removes its networks, by the task's Docker label;
 *    a lost verification's runs by their ids' prefix, `<task>--v<n>--r`, since a run's
 *    copying sandboxes, gateway and networks exist before its `sandbox.started` is recorded;
 * 2. records `sandbox.stopped`, reason `lost`, if its sandbox started and no stop is
 *    recorded, with the time from `sandbox.started` to now as its wall time: an upper bound
 *    on sandbox spend (L-0027 §6);
 * 3. records `task.session_ended`, reason `lost`, charging the session's minutes from its
 *    `sandbox.started` to its `sandbox.stopped` if one is recorded, and otherwise only up
 *    to its last own event: the events its model calls and host tools record (`OWN_EVENTS`).
 *    With neither, or no sandbox started, it charges none. The outage isn't the agent's
 *    work: a restart waits for the approver at the keychain prompt, and charging it would
 *    close the retried task `deadline`;
 * 4. queues the task again, as a retry (decision 0007 §3).
 *
 * `lostSessions` computes every charge from the log as it stood when the orchestrator
 * opened it, before anything is recorded, so neither this restart's records nor anything
 * else written during the outage, such as a `task.refused` that `record` writes for the
 * same id, moves a charge.
 */

/** The events a session's own model calls and host tools record (decision 0007 §1). */
export const OWN_EVENTS: readonly string[] = [
	"model.reserved",
	"model.call",
	"model.refused",
	"change.submitted",
	"change.refused",
	"change.pushed",
	"change.delivered",
	"approval.requested",
	"approval.request_refused",
];

export interface LostSession {
	readonly task: RecordedTask;
	readonly session: SessionRecord;
	/** When its sandbox started, epoch milliseconds, unless its sandbox never started or its stop is recorded. */
	readonly unstopped: number | undefined;
	/** The minutes it is charged. */
	readonly minutes: number;
}

/** Every session the log shows as started and not ended, with the minutes each is charged. */
export function lostSessions(log: EventLog, approvers: ReadonlySet<string>): LostSession[] {
	const lost: LostSession[] = [];
	for (const task of recordedTasks(log, approvers)) {
		const session = openSession(taskHistory(log, task.id));
		if (session === undefined) continue;
		let started: number | undefined;
		let stopped: number | undefined;
		let lastOwn: number | undefined;
		for (const event of log.readTask(task.id)) {
			if (event.seq <= session.seq || event.actor !== "control-plane") continue;
			if (event.type === "sandbox.started" && started === undefined) started = Date.parse(event.ts);
			else if (event.type === "sandbox.stopped" && started !== undefined && stopped === undefined) stopped = Date.parse(event.ts);
			else if (started !== undefined && OWN_EVENTS.includes(event.type)) lastOwn = Date.parse(event.ts);
		}
		const end = stopped ?? lastOwn;
		const minutes = started === undefined || end === undefined ? 0 : minutesBetween(started, end);
		lost.push({ task, session, unstopped: stopped === undefined ? started : undefined, minutes });
	}
	return lost;
}

/** A verification the log shows as started and not ended, with its sandboxes, verifier's and runs', that have no stop recorded. */
export interface LostVerification {
	readonly task: RecordedTask;
	readonly verification: number;
	/** The verifier session's id, `<task>--v<n>`. */
	readonly session: string;
	/** Its sandboxes, the verifier's and each run's, `<task>--v<n>--r<m>`, whose stop isn't recorded, with when each started, epoch milliseconds. */
	readonly unstopped: readonly { readonly id: string; readonly started: number }[];
	/** The verifier session's minutes, to its sandbox's stop, or else to its last model call or tool's record. */
	readonly minutes: number;
}

/** The verification events of the verifier session's own tools. */
const OWN_VERIFICATION_EVENTS: readonly string[] = ["verification.run", "verification.run_refused", "verification.verdict", "verification.verdict_refused"];

/**
 * Every verification the log shows as started and not ended (decision 0007 §1, §4), with
 * what restarting needs: its sandboxes to record as stopped, and the
 * verifier session's minutes, charged as a doer session's are.
 */
export function lostVerifications(log: EventLog, approvers: ReadonlySet<string>): LostVerification[] {
	const lost: LostVerification[] = [];
	for (const task of recordedTasks(log, approvers)) {
		for (const record of taskProgress(log, task.id).verifications) {
			if (record.ended !== undefined) continue;
			const runPrefix = `${record.session}--r`;
			const starts = new Map<string, number>();
			const stops = new Map<string, number>();
			let lastOwn: number | undefined;
			for (const event of log.read(record.seq + 1)) {
				if (event.actor !== "control-plane" || event.task === null) continue;
				const ours = event.task === record.session || event.task.startsWith(runPrefix);
				if (ours && event.type === "sandbox.started" && !starts.has(event.task)) starts.set(event.task, Date.parse(event.ts));
				else if (ours && event.type === "sandbox.stopped" && starts.has(event.task) && !stops.has(event.task)) stops.set(event.task, Date.parse(event.ts));
				else if (event.task === record.session && event.type.startsWith("model.")) lastOwn = Date.parse(event.ts);
				else if (event.task === task.id && OWN_VERIFICATION_EVENTS.includes(event.type) && isRecord(event.payload) && event.payload.verification === record.number) lastOwn = Date.parse(event.ts);
			}
			const started = starts.get(record.session);
			const end = stops.get(record.session) ?? lastOwn;
			lost.push({
				task,
				verification: record.number,
				session: record.session,
				unstopped: [...starts].filter(([id]) => !stops.has(id)).map(([id, at]) => ({ id, started: at })),
				minutes: started === undefined || end === undefined ? 0 : minutesBetween(started, end),
			});
		}
	}
	return lost;
}

/**
 * Removes every container and network labelled with the task, as a halt finds them; with
 * `prefix`, every one whose task label starts with `taskId`. Docker filters labels only by
 * their whole value, so those are listed by the label's key and matched here.
 */
export async function removeTaskContainers(taskId: string, match?: { readonly prefix: true }): Promise<void> {
	if (!ID_PATTERN.test(taskId)) throw new Error(`invalid task id or prefix: ${JSON.stringify(taskId)}`);
	const ids = async (list: string[]): Promise<string[]> => {
		if (match === undefined) return (await docker([...list, "--quiet", "--no-trunc", "--filter", `label=${LABELS.task}=${taskId}`])).split("\n").filter(Boolean);
		const lines = (await docker([...list, "--no-trunc", "--filter", `label=${LABELS.task}`, "--format", `{{.ID}}\t{{.Label "${LABELS.task}"}}`])).split("\n");
		return lines.flatMap(line => {
			const [id, task] = line.split("\t");
			return id && task?.startsWith(taskId) ? [id] : [];
		});
	};
	const containers = await ids(["ps", "--all"]);
	if (containers.length > 0) await docker(["rm", "--force", ...containers]);
	const networks = await ids(["network", "ls"]);
	if (networks.length > 0) await docker(["network", "rm", ...networks]);
}

async function docker(args: string[]): Promise<string> {
	const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", env: dockerClientEnv() });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`docker ${args[0]} failed (exit ${code}): ${stderr.trim()}`);
	return stdout;
}
