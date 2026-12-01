import type { EventLog } from "../event-log/event-log";
import { LABELS, dockerClientEnv } from "../sandbox/sandbox";
import { minutesBetween, openSession, recordedTasks, taskHistory, type RecordedTask, type SessionRecord } from "./tasks";

/**
 * Restarting after a crash (decision 0007 §1). Every session the log shows as started and
 * not ended was lost with the orchestrator that ran it. For each, the next orchestrator,
 * before anything else:
 *
 * 1. kills the session's containers and removes its networks, by the task's Docker label;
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

/** Removes every container and network labelled with the task, as a halt finds them. */
export async function removeTaskContainers(taskId: string): Promise<void> {
	const label = `label=${LABELS.task}=${taskId}`;
	const containers = (await docker(["ps", "--all", "--quiet", "--no-trunc", "--filter", label])).split("\n").filter(Boolean);
	if (containers.length > 0) await docker(["rm", "--force", ...containers]);
	const networks = (await docker(["network", "ls", "--quiet", "--no-trunc", "--filter", label])).split("\n").filter(Boolean);
	if (networks.length > 0) await docker(["network", "rm", ...networks]);
}

async function docker(args: string[]): Promise<string> {
	const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", env: dockerClientEnv() });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`docker ${args[0]} failed (exit ${code}): ${stderr.trim()}`);
	return stdout;
}
