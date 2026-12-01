import type { Amount } from "../model-proxy/policy";
import type { TaskState } from "../orchestrator/state";
import {
	LAMP_WORDS,
	criterionStatusWords,
	laneClosedWords,
	NOT_RECORDED,
	type BudgetGauge,
	type CriterionProgress,
	type DeskProjection,
	type FlowProjection,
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
	type VisionProjection,
	type WindowGauge,
} from "../read-model/types";

/**
 * `factctl`'s readable form of each projection. It formats the projection's figures and
 * computes none: every number and word comes from the projection itself.
 */

export function visionText(vision: VisionProjection): string {
	const history = vision.history;
	return lines(
		positionText(vision.log, vision.asOf),
		history === NOT_RECORDED
			? `main's history: ${NOT_RECORDED}`
			: `main's history: ${history.ref} at ${history.head}, ${history.commits} commits, ${history.pullRequests} merged pull requests, from the checkout`,
		"a criterion's status comes from the work linked to it; met is never shown: the approver attests it (L-0008 §4)",
		...vision.lanes.map(lane =>
			lines(
				`\n${lane.id} ${lane.title} [${lane.status}, priority ${lane.priority}]: ${lampText(lane.lamp)}; ${progressText(lane)}`,
				...lane.criteria.map(criterion => criterionText(lane, criterion, "  ")),
				lane.upkeep.length === 0 ? undefined : `  upkeep, serving no criterion: ${lane.upkeep.join(", ")}`,
				lane.servesNotRecorded.length === 0 ? undefined : `  serves ${NOT_RECORDED}, recorded before serves: ${lane.servesNotRecorded.join(", ")}`,
			),
		),
		`\nmerged, linked to no criterion: ${vision.unlinked.length}`,
		...vision.unlinked.map(pr => `  #${pr.number} ${pr.date.slice(0, 10)} ${pr.title}`),
		vision.problems.length === 0 ? undefined : `links that don't resolve: ${vision.problems.length}`,
		...vision.problems.map(problem => `  ${problem.pullRequest === 0 ? "" : `#${problem.pullRequest}: `}${problem.problem}`),
	);
}

export function flowText(flow: FlowProjection): string {
	return lines(
		`factory: ${lampText(flow.lamp)}`,
		reasonsText(flow.lamp, "  "),
		positionText(flow.log, flow.asOf),
		haltsText(flow.halts),
		`budget: ${budgetText(flow.factory.budget)}`,
		`window: ${windowText(flow.factory.window)}`,
		supervisionText(flow.supervision),
		`waiting on you: ${flow.waitingOnYou}; interruptions recorded: ${flow.interruptions.total}; time: ${flow.interruptions.time}`,
		`stations: ${flow.stations.map(column => `${column.station}${column.recorded === "yes" ? "" : ` (${column.recorded === "no" ? NOT_RECORDED : "partly recorded"})`}`).join(" > ")}`,
		...flow.lanes.map(lane => `\n${laneText(lane)}`),
	);
}

export function laneProjectionText(projection: LaneProjection): string {
	const { charter } = projection;
	return lines(
		laneText(projection.lane),
		positionText(projection.log, projection.asOf),
		`sponsor: ${charter.sponsor}; opened: ${charter.opened}; closed: ${charter.closed}`,
		`\n## Goal\n\n${charter.goal}`,
		"\n## Success criteria\n",
		...projection.lane.criteria.map(criterion => criterionText(projection.lane, criterion, "")),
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
					`serves: ${recorded.serves === NOT_RECORDED ? NOT_RECORDED : recorded.serves.length === 0 ? "no criterion (upkeep)" : recorded.serves.map(number => `#${number}`).join(", ")}`,
					"acceptance criteria:",
					...recorded.acceptance.map(
						criterion =>
							`  ${criterion.number}. ${criterion.text} (verdict: ${
								criterion.verdict === NOT_RECORDED
									? NOT_RECORDED
									: `${criterion.verdict.value}, verification ${criterion.verdict.verification} at event ${criterion.verdict.seq}; comment ${criterion.verdict.comment ? "recorded" : NOT_RECORDED}`
							})`,
					),
				),
		`budget: ${projection.budget === NOT_RECORDED ? NOT_RECORDED : budgetText(projection.budget)}`,
		"stamps:",
		...projection.stamps.map(stamp => `  ${stamp.station} (${stateText(stamp.state)}) at event ${stamp.seq}, ${stamp.ts}`),
		"sessions:",
		...projection.sessions.map(session =>
			lines(
				`  session ${session.number}; purpose ${session.purpose}; started at event ${session.seq}, ${session.started}; minutes allowed ${session.minutes}; model ${session.model}; ${minutes(session.elapsedMs)} in its sandbox; spent ${amountText(session.spent)}`,
				`    stop: ${session.stop === NOT_RECORDED ? NOT_RECORDED : `event ${session.stop.seq}, ${session.stop.ts}, reason ${session.stop.reason}, exit code ${session.stop.exitCode}`}; ended: ${
					session.ended === NOT_RECORDED ? NOT_RECORDED : `event ${session.ended.seq}, reason ${session.ended.reason}, ${session.ended.minutes} minutes used`
				}`,
			),
		),
		"gates:",
		...projection.gates.map(gate => `  ${gate.gate} on ${gate.head}: ${gate.result} (event ${gate.seq})`),
		"verifications:",
		...projection.verifications.map(verification =>
			lines(
				`  verification ${verification.number} (${verification.session}) at event ${verification.seq}: head ${verification.head}; model ${verification.model}; cap ${verification.budget === NOT_RECORDED ? NOT_RECORDED : budgetText(verification.budget)}`,
				`    runs: ${verification.runs.length === 0 ? "none" : verification.runs.map(run => `${run.run}: ${run.timedOut ? "timed out" : run.exitCode === null ? "killed" : `exit ${run.exitCode}`} (event ${run.seq})`).join(", ")}`,
				...verification.refusals.map(refusal => `    ${refusal.type}: ${refusal.code} (event ${refusal.seq})`),
				`    verdict: ${verification.verdict === NOT_RECORDED ? NOT_RECORDED : `${verification.verdict.outcome} [${verification.verdict.criteria.join(", ")}] at event ${verification.verdict.seq}`}`,
				`    ended: ${verification.ended === NOT_RECORDED ? NOT_RECORDED : `${verification.ended.reason} at event ${verification.ended.seq}`}`,
			),
		),
		`verified: ${projection.verified === NOT_RECORDED ? NOT_RECORDED : `head ${projection.verified.head} by verification ${projection.verified.verification} at event ${projection.verified.seq}`}`,
		`closed: ${projection.closed === NOT_RECORDED ? NOT_RECORDED : `${projection.closed.outcome}, ${projection.closed.reason} at event ${projection.closed.seq}`}`,
		`pull request: ${projection.pullRequest}`,
		`run ended: ${projection.endReason}`,
		`events: ${projection.events.map(event => `${event.seq} ${event.type}${event.task === projection.id ? "" : ` (${event.task})`}`).join(", ")}`,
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
		...projection.sessions.map(session => `  ${session.task}${session.session === session.task ? "" : ` (${session.session})`} (lane ${session.lane}, repo ${session.repo}), started at event ${session.seq}, ${session.started}`),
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
		`  progress: ${progressText(lane)}`,
		...lane.criteria.map(criterion => `    ${criterion.number}. ${criterion.title}: ${criterionStatusWords(lane.closed, criterion.status)}`),
		`  breaker: ${lane.breaker}; recent defects: ${lane.recentDefects}; open decisions: ${lane.openDecisions}`,
		`  tasks: ${lane.tasks.length}`,
		...lane.tasks.map(task => `    ${task.id}  ${task.station}  ${stateText(task.state)}  ${lampText(task.lamp)}  ${task.title}`),
	);
}

/** A criterion with its status and the work linked to it. */
function criterionText(lane: LaneLine, criterion: CriterionProgress, indent: string): string {
	return lines(
		`${indent}${criterion.number}. ${criterion.title} — ${criterionStatusWords(lane.closed, criterion.status)}; met: ${criterion.met}`,
		...criterion.decisions.map(
			decision =>
				`${indent}   decision ${decision.decision} (${decision.title}): ${
					decision.steps === NOT_RECORDED
						? `build order ${NOT_RECORDED}`
						: `${decision.cited === "every step" ? "every step" : `cites steps ${decision.cited.join(", ")}`}: ${decision.steps.map(step => `step ${step.step} ${step.title === NOT_RECORDED ? "not in its build order" : step.built ? `built by ${step.builtBy.map(by => `#${by.number}${by.carries === undefined ? "" : `, carrying #${by.carries}`}`).join(" ")}` : "not built"}`).join("; ")}`
				}`,
		),
		...criterion.pullRequests.map(pr => `${indent}   merged #${pr.number} ${pr.date.slice(0, 10)} ${pr.title} (via ${pr.via.join(", ")})`),
		...criterion.tasks.map(
			task => `${indent}   task ${task.id}: ${task.station}, ${stateText(task.state)}, ${lampText(task.lamp)}${task.verdicts.map(verdict => `; verdict ${verdict.verification}: ${verdict.outcome}`).join("")}`,
		),
	);
}

function progressText(lane: LaneLine): string {
	const { progress } = lane;
	// A closed lane's criteria have no derived status: none is counted not started.
	if (lane.closed !== null) return `${lane.criteria.length} criteria: ${laneClosedWords(lane.closed)}; met: ${progress.met}`;
	return `${lane.criteria.length} criteria: ${progress.built} built, ${progress.inProgress} in progress, ${progress.notStarted} not started${progress.notRecorded > 0 ? `, ${progress.notRecorded} ${NOT_RECORDED}` : ""}; met: ${progress.met}`;
}

function positionText(log: LogPosition, asOf?: string): string {
	const where = log.at < log.head ? `replay: event ${log.at} of ${log.head}; charters, laws, decisions and main's history are as in the checkout now, not as of event ${log.at}` : `event ${log.at} of ${log.head}`;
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
