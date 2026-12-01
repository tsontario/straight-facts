import type { Amount } from "../model-proxy/policy";
import type { TaskState } from "../orchestrator/state";
import {
	LAMP_WORDS,
	NOT_RECORDED,
	type BudgetGauge,
	type DeskProjection,
	type FloorProjection,
	type HaltInForce,
	type HaltProjection,
	type Lamp,
	type LaneLine,
	type LaneProjection,
	type LedgerProjection,
	type LogPosition,
	type Recorded,
	type RulesProjection,
	type Supervision,
	type TaskProjection,
	type WindowGauge,
} from "../read-model/types";

/**
 * `factctl`'s readable form of each projection. It formats the projection's figures and
 * computes none: every number and word comes from the projection itself.
 */

export function floorText(floor: FloorProjection): string {
	return lines(
		`factory: ${lampText(floor.lamp)}`,
		reasonsText(floor.lamp, "  "),
		positionText(floor.log, floor.asOf),
		haltsText(floor.halts),
		`budget: ${budgetText(floor.factory.budget)}`,
		`window: ${windowText(floor.factory.window)}`,
		supervisionText(floor.supervision),
		`waiting on you: ${floor.waitingOnYou}; interruptions recorded: ${floor.interruptions.total}; time: ${floor.interruptions.time}`,
		`stations: ${floor.stations.map(column => `${column.station}${column.recorded === "yes" ? "" : ` (${column.recorded === "no" ? NOT_RECORDED : "partly recorded"})`}`).join(" > ")}`,
		...floor.lanes.map(lane => `\n${laneText(lane)}`),
	);
}

export function laneProjectionText(projection: LaneProjection): string {
	const { charter } = projection;
	return lines(
		laneText(projection.lane),
		positionText(projection.log, projection.asOf),
		`sponsor: ${charter.sponsor}; opened: ${charter.opened}; closed: ${charter.closed}`,
		`\n## Goal\n\n${charter.goal}`,
		`\n## Success criteria\n\n${charter.successCriteria}`,
		`\n## Scope\n\n${charter.scope}`,
	);
}

export function taskText(projection: TaskProjection): string {
	const recorded = projection.recorded;
	return lines(
		`${projection.id}: ${lampText(projection.lamp)}`,
		reasonsText(projection.lamp, "  "),
		positionText(projection.log, projection.asOf),
		`lane: ${projection.lane}; state: ${stateText(projection.state)}; station: ${projection.station}`,
		recorded === NOT_RECORDED
			? `recorded: ${NOT_RECORDED}`
			: lines(
					`recorded by ${recorded.by} at event ${recorded.seq} (${recorded.ts}): ${recorded.title}`,
					`repo: ${recorded.repo}; kind: ${recorded.kind}; base: ${recorded.base}; model: ${recorded.model}; deadline minutes: ${recorded.deadlineMinutes}; deadline: ${recorded.deadline}`,
					"acceptance criteria:",
					...recorded.acceptance.map(criterion => `  ${criterion.number}. ${criterion.text} (shown: ${criterion.shown})`),
				),
		`budget: ${projection.budget === NOT_RECORDED ? NOT_RECORDED : budgetText(projection.budget)}`,
		"stamps:",
		...projection.stamps.map(stamp => `  ${stamp.station} (${stateText(stamp.state)}) at event ${stamp.seq}, ${stamp.ts}`),
		"sessions:",
		...projection.sessions.map(
			session =>
				`  started at event ${session.seq}, ${session.started}; model ${session.model}; ${minutes(session.elapsedMs)}; spent ${amountText(session.spent)}; stop: ${
					session.stop === NOT_RECORDED ? NOT_RECORDED : `event ${session.stop.seq}, ${session.stop.ts}, reason ${session.stop.reason}, exit code ${session.stop.exitCode}`
				}`,
		),
		`pull request: ${projection.pullRequest}`,
		`run ended: ${projection.endReason}`,
		`events: ${projection.events.map(event => `${event.seq} ${event.type}`).join(", ")}`,
	);
}

export function deskText(desk: DeskProjection): string {
	return lines(
		positionText(desk.log),
		`waiting on you: ${desk.waitingOnYou.length}`,
		...desk.waitingOnYou.map(slip =>
			slip.kind === "approval"
				? lines(
						`  approval request ${slip.request} for ${slip.task} (${slip.lane}), event ${slip.seq}, issue #${slip.issue}`,
						`    action: ${slip.action}`,
						`    decision: ${slip.decision}; options: ${slip.options}; recommendation: ${slip.recommendation}; evidence: ${slip.evidence}`,
						`    reply on the issue: ${slip.replies.join(" or ")}; expires: ${slip.expires}`,
						slip.cites.length > 0 ? `    cites: ${slip.cites.join(", ")}` : undefined,
					)
				: lines(
						`  interruption at event ${slip.seq} (${slip.category}), issue ${slip.issue === NOT_RECORDED ? NOT_RECORDED : `#${slip.issue}`}`,
						`    decision: ${slip.decision}`,
						`    options: ${slip.options === NOT_RECORDED ? NOT_RECORDED : slip.options.join(" | ")}`,
						`    recommendation: ${slip.recommendation}`,
						`    evidence: ${typeof slip.evidence === "string" ? slip.evidence : JSON.stringify(slip.evidence)}`,
						`    reply: ${slip.replies}; expires: ${slip.expires}`,
					),
		),
		`waiting quietly: ${desk.waitingQuietly.length}`,
		...desk.waitingQuietly.map(item => `  ${item.request} for ${item.task}, issue #${item.issue}: granted by ${item.approver} until ${item.until}, not yet carried out`),
		`interruptions recorded: ${desk.interruptions.total} (approval requests ${desk.interruptions.approvalRequests}, other interruptions ${desk.interruptions.pending}, halt reports ${desk.interruptions.haltReports}); time: ${desk.interruptions.time}`,
	);
}

export function ledgerText(ledger: LedgerProjection): string {
	const filter = Object.entries(ledger.filter).map(([key, value]) => `${key} ${value}`);
	return lines(
		positionText(ledger.log),
		`${ledger.events.length} of ${ledger.matched} matching events${filter.length > 0 ? ` (${filter.join(", ")})` : ""}`,
		...ledger.events.map(event => [event.seq, event.ts, event.type, event.actor, event.lane ?? "-", event.task ?? "-", JSON.stringify(event.payload)].join("  ")),
	);
}

export function haltText(projection: HaltProjection): string {
	return lines(
		projection.inForce.length === 0 ? "no halt in force" : `halted: ${projection.inForce.map(halt => halt.scope).join(", ")}`,
		positionText(projection.log),
		...projection.inForce.map(halt => `  ${haltLine(halt)}`),
		`sessions with no stop recorded: ${projection.sessions.length}`,
		...projection.sessions.map(session => `  ${session.task} (lane ${session.lane}, repo ${session.repo}), started at event ${session.seq}, ${session.started}`),
		`scopes: ${projection.scopes.join(", ")}`,
		"factctl does not lift a halt: an approver replies /lift on its approvals issue.",
	);
}

export function rulesText(rules: RulesProjection): string {
	return lines(
		"laws (* one of the five L-0037 waits on):",
		...rules.laws.map(law => `  ${law.supervising ? "*" : " "} ${law.id}  ${listText(law.enforcement)}  ${law.status}  ${law.title}`),
		supervisionText(rules.supervision),
		"amendments:",
		...rules.amendments.map(amendment => `  ${amendment.id}  ${amendment.status}  ${amendment.kind}  ${amendment.title} (proposed ${amendment.proposed}, approved ${amendment.approved})`),
		"decisions:",
		...rules.decisions.map(decision => `  ${decision.number}  ${decision.title}: ${decision.status}`),
		"from the checkout as it is now",
	);
}

function laneText(lane: LaneLine): string {
	return lines(
		`${lane.id} ${lane.title} [${lane.status}, priority ${lane.priority}]: ${lampText(lane.lamp)}${lane.quiet ? ", quiet" : ""}`,
		reasonsText(lane.lamp, "    "),
		`  budget: ${budgetText(lane.budget)}`,
		`  window: ${windowText(lane.window)}`,
		"  progress against success criteria:",
		...(lane.criteria.length === 0 ? [`    ${NOT_RECORDED}`] : lane.criteria.map(criterion => `    ${criterion.number}. ${criterion.title}: ${criterion.progress}`)),
		`  breaker: ${lane.breaker}; recent defects: ${lane.recentDefects}; open decisions: ${lane.openDecisions}`,
		`  tasks: ${lane.tasks.length}`,
		...lane.tasks.map(task => `    ${task.id}  ${task.station}  ${stateText(task.state)}  ${lampText(task.lamp)}  ${task.title}`),
	);
}

function positionText(log: LogPosition, asOf?: string): string {
	const where = log.at < log.head ? `replay: event ${log.at} of ${log.head}; charters and laws as in the checkout` : `event ${log.at} of ${log.head}`;
	const chain = log.chain.ok ? `chain verified (${log.chain.count} events)` : `chain broken at event ${log.chain.seq}: ${log.chain.reason}`;
	return `${where}; ${chain}${asOf === undefined ? "" : `; as of ${asOf}`}`;
}

function haltsText(halts: readonly HaltInForce[]): string {
	return halts.length === 0 ? "halts: none in force" : lines("halts in force:", ...halts.map(halt => `  ${haltLine(halt)}`));
}

function haltLine(halt: HaltInForce): string {
	return `${halt.scope}: raised by ${halt.by} at event ${halt.seq}, ${halt.ts}${halt.reason === "" ? "" : `: ${halt.reason}`}`;
}

function supervisionText(supervision: Supervision): string {
	return `supervision (L-0037): ${supervision.inForce ? "in force" : "lifted (L-0037 §2); merges still need an approver under L-0039"}; ${supervision.laws.map(law => `${law.id} ${listText(law.enforcement)}`).join(", ")}`;
}

function lampText(lamp: Lamp): string {
	return `${lamp.color} (${LAMP_WORDS[lamp.color]})`;
}

function reasonsText(lamp: Lamp, indent: string): string | undefined {
	return lamp.reasons.length === 0 ? undefined : lines(...lamp.reasons.map(reason => `${indent}${reason.color}: ${reason.text}${reason.seq === undefined ? "" : ` (event ${reason.seq})`}`));
}

function budgetText(budget: BudgetGauge): string {
	return `recorded spend ${usd(budget.spent.nanoUsd)} of ${usd(budget.total.nanoUsd)}, ${usd(budget.remaining.nanoUsd)} left; ${count(budget.spent.tokens)} of ${count(budget.total.tokens)} tokens, ${count(budget.remaining.tokens)} left`;
}

function amountText(amount: Amount): string {
	return `${usd(amount.nanoUsd)} and ${count(amount.tokens)} tokens`;
}

function windowText(window: Recorded<WindowGauge>): string {
	return window === NOT_RECORDED ? NOT_RECORDED : `${window.start} to ${window.closes} (${window.weeks} weeks), ${window.open ? "open" : "not open"}, ${window.daysLeft} days left`;
}

function stateText(state: Recorded<TaskState>): string {
	if (state === NOT_RECORDED) return NOT_RECORDED;
	if (state.state === "held") return `held (${state.code})`;
	if (state.state === "closed") return state.outcome === "merged" ? "closed (merged)" : `closed (not done: ${state.reason})`;
	return state.state;
}

function listText(list: Recorded<readonly string[]>): string {
	return list === NOT_RECORDED ? NOT_RECORDED : `[${list.join(", ")}]`;
}

function usd(nanoUsd: number): string {
	return `${nanoUsd < 0 ? "-" : ""}$${(Math.abs(nanoUsd) / 1_000_000_000).toFixed(2)}`;
}

function count(value: number): string {
	return value.toLocaleString("en-US");
}

function minutes(ms: number): string {
	return `${(ms / 60_000).toFixed(1)} minutes`;
}

function lines(...parts: readonly (string | undefined)[]): string {
	return parts.filter(part => part !== undefined).join("\n");
}
