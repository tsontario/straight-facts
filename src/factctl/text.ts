import type { Amount } from "../model-proxy/policy";
import { codeWords, criterionTerm, eventSentence, LAMP_TERMS, localTime, pullRequestWords, scopeWords, stateWords, STATION_TERMS, stationTerm, taskLead } from "../read-model/phrasebook";
import {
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
	type TaskTag,
	type VisionProjection,
	type WindowGauge,
} from "../read-model/types";

/**
 * `factctl`'s readable form of each projection. It formats the projection's figures and
 * computes none: every number and word comes from the projection or the phrasebook. Each line
 * leads with plain words; the raw facts behind it (event numbers, codes, what is not
 * recorded) follow in brackets, as the console folds them (decision 0008 §3).
 */

export function visionText(vision: VisionProjection): string {
	const history = vision.history;
	return lines(
		positionText(vision.log, vision.asOf),
		history === NOT_RECORDED
			? `main's history can't be read [${NOT_RECORDED}], so no merged pull request is known`
			: `main's history: ${history.commits} commits, ${history.pullRequests} merged pull requests, read from the checkout [${history.ref} at ${history.head}]`,
		"a criterion is in progress once work is linked to it, and built once every decision step it cites is merged; met is recorded by the approver closing the lane",
		...vision.lanes.map(lane =>
			lines(
				`\n${lane.id} ${titleOf(lane)}: ${lampText(lane.lamp)}; ${progressText(lane)}`,
				...lane.criteria.map(criterion => criterionText(lane, criterion, "  ")),
				lane.upkeep.length === 0 ? undefined : `  upkeep, serving no criterion: ${lane.upkeep.join(", ")}`,
				lane.servesNotRecorded.length === 0 ? undefined : `  recorded before tasks named the criteria they serve: ${lane.servesNotRecorded.join(", ")}`,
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
		`wall-clock window: ${windowText(flow.factory.window)}`,
		supervisionText(flow.supervision),
		`waiting on you: ${flow.waitingOnYou}; interruptions recorded: ${flow.interruptions.total} [time spent on them: ${flow.interruptions.time}]`,
		`stations: ${flow.stations.map(column => `${STATION_TERMS[column.station].name}${column.recorded === "yes" ? "" : ` (${column.recorded === "no" ? NOT_RECORDED : "partly recorded"})`}`).join(" > ")}`,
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
		`${projection.id}: ${lampText(projection.lamp)}; ${taskLead(projection)}`,
		reasonsText(projection.lamp, "  "),
		positionText(projection.log, projection.asOf),
		`lane: ${projection.lane}; where it is: ${stationText(projection.station, projection.state)}, ${stateWords(projection.state)} [${projection.station}]`,
		recorded === NOT_RECORDED
			? `recorded: ${NOT_RECORDED}`
			: lines(
					`recorded by ${recorded.by}, ${localTime(recorded.ts)} [event ${recorded.seq}]: ${recorded.title}`,
					`repository: ${recorded.repo}; kind: ${recorded.kind}; model: ${recorded.model}${recorded.deadlineMinutes === NOT_RECORDED ? "" : `; minutes allowed: ${recorded.deadlineMinutes}`}${recorded.deadline === NOT_RECORDED ? "" : `; deadline: ${localTime(recorded.deadline)}`} [base ${recorded.base}${recorded.deadlineMinutes === NOT_RECORDED ? `; minutes allowed ${NOT_RECORDED}` : ""}${recorded.deadline === NOT_RECORDED ? `; deadline ${NOT_RECORDED}` : `; deadline ${recorded.deadline}`}]`,
					`serves: ${recorded.serves === NOT_RECORDED ? `recorded before tasks named the criteria they serve [${NOT_RECORDED}]` : recorded.serves.length === 0 ? "no criterion (upkeep)" : recorded.serves.map(number => `criterion ${number}`).join(", ")}`,
					"acceptance criteria:",
					...recorded.acceptance.map(
						criterion =>
							`  ${criterion.number}. ${criterion.text} (${
								criterion.verdict === NOT_RECORDED
									? `no verdict yet [${NOT_RECORDED}]`
									: `${codeWords("verification.verdict", criterion.verdict.value)} [verification ${criterion.verdict.verification}, event ${criterion.verdict.seq}; comment ${criterion.verdict.comment ? "recorded" : NOT_RECORDED}]`
							})`,
					),
				),
		`budget: ${projection.budget === NOT_RECORDED ? `no spend recorded [budget ${NOT_RECORDED}]` : budgetText(projection.budget)}`,
		"where it has been:",
		...projection.stamps.map(stamp => `  ${stationText(stamp.station, stamp.state)}: ${stateWords(stamp.state)}, ${localTime(stamp.ts)} [event ${stamp.seq}]`),
		"sessions:",
		...projection.sessions.map(session =>
			lines(
				`  ${session.number === NOT_RECORDED ? "a session" : `session ${session.number}`}${session.purpose === NOT_RECORDED ? "" : ` (${session.purpose})`}, started ${localTime(session.started)}: ${minutes(session.elapsedMs)} in its sandbox${session.minutes === NOT_RECORDED ? "" : ` of ${session.minutes} allowed`}; recorded spend ${amountText(session.spent)} [event ${session.seq}; model ${session.model}${session.number === NOT_RECORDED ? `; number, purpose and minutes allowed ${NOT_RECORDED}` : ""}]`,
				`    ${session.ended === NOT_RECORDED ? `no end recorded [${NOT_RECORDED}]` : `ended: ${codeWords("task.session_ended", session.ended.reason)} [event ${session.ended.seq}, ${session.ended.reason}, ${session.ended.minutes} minutes used]`}${
					session.stop === NOT_RECORDED ? ` [sandbox stop ${NOT_RECORDED}]` : ` [sandbox stopped at event ${session.stop.seq}: ${session.stop.reason}, exit code ${session.stop.exitCode}]`
				}`,
			),
		),
		"checks:",
		...projection.gates.map(gate => `  ${gate.gate}: ${gate.result === NOT_RECORDED ? `no result [${NOT_RECORDED}]` : codeWords("gate.result", gate.result)} [on ${gate.head}, event ${gate.seq}]`),
		"verifications:",
		...projection.verifications.map(verification =>
			lines(
				`  verification ${verification.number}, started ${localTime(verification.ts)}: cap: ${verification.budget === NOT_RECORDED ? `no spend recorded [cap ${NOT_RECORDED}]` : budgetText(verification.budget)} [event ${verification.seq}; session ${verification.session}; commit ${verification.head}; model ${verification.model}]`,
				`    commands run: ${verification.runs.length === 0 ? "none" : verification.runs.map(run => `${run.run}: ${run.timedOut ? "timed out" : run.exitCode === 0 ? "succeeded" : run.exitCode === null ? "stopped" : `failed, exit code ${run.exitCode}`} [event ${run.seq}]`).join(", ")}`,
				...verification.refusals.map(refusal => `    refused: ${codeWords(refusal.type, refusal.code)} [${refusal.type}: ${refusal.code}, event ${refusal.seq}]`),
				`    verdict: ${verification.verdict === NOT_RECORDED ? `none yet [${NOT_RECORDED}]` : `${codeWords("verification.verdict", verification.verdict.outcome)} [${verification.verdict.criteria.join(", ")}; event ${verification.verdict.seq}]`}`,
				`    ended: ${verification.ended === NOT_RECORDED ? `no end recorded [${NOT_RECORDED}]` : `${codeWords("verification.ended", verification.ended.reason)} [event ${verification.ended.seq}]`}`,
			),
		),
		projection.verified === NOT_RECORDED ? undefined : `verified: by verification ${projection.verified.verification} [head ${projection.verified.head}, event ${projection.verified.seq}]`,
		projection.closed === NOT_RECORDED ? undefined : `closed: ${projection.closed.outcome === "merged" ? "merged" : codeWords("task.closed", projection.closed.reason)} [event ${projection.closed.seq}]`,
		projection.pullRequest === NOT_RECORDED ? undefined : `pull request: ${pullRequestWords(projection.pullRequest)}`,
		projection.endReason === NOT_RECORDED ? undefined : `hand run ended: ${codeWords("task.run_ended", projection.endReason)} [${projection.endReason}]`,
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
						`  approve: ${slip.action}? asked for ${slip.task} (${slip.lane}), ${localTime(slip.ts)}, on approvals issue #${slip.issue} [request ${slip.request}, event ${slip.seq}]`,
						`    its decision, options, recommendation and evidence are on the issue, not in the log [${slip.decision}]`,
						`    reply on the issue: ${slip.replies.join(" or ")}; no expiry until granted`,
						slip.cites.length > 0 ? `    cites: ${slip.cites.join(", ")}` : undefined,
					)
				: lines(
						`  ${slip.decision} (${codeWords("interruption.pending", slip.category)}), ${localTime(slip.ts)}, ${slip.issue === NOT_RECORDED ? `not yet on an approvals issue [${NOT_RECORDED}]` : `on approvals issue #${slip.issue}`} [event ${slip.seq}, ${slip.category}]`,
						`    options: ${slip.options === NOT_RECORDED ? NOT_RECORDED : slip.options.join(" | ")}`,
						`    recommendation: ${slip.recommendation}`,
						`    evidence: ${typeof slip.evidence === "string" ? slip.evidence : JSON.stringify(slip.evidence)}`,
						`    nothing reads a reply to it yet [reply ${slip.replies}; expires ${slip.expires}]`,
					),
		),
		`waiting quietly: ${desk.waitingQuietly.length}`,
		...desk.waitingQuietly.map(item => `  ${item.task}: ${item.approver} approved its request until ${item.until}; not carried out yet, on approvals issue #${item.issue} [request ${item.request}]`),
		`interruptions recorded: ${desk.interruptions.total} (approval requests ${desk.interruptions.approvalRequests}, other decisions asked of you ${desk.interruptions.pending}, halt reports ${desk.interruptions.haltReports}) [time spent on them: ${desk.interruptions.time}]`,
	);
}

export function ledgerText(ledger: LedgerProjection): string {
	const filter = Object.entries(ledger.filter).map(([key, value]) => `${key} ${value}`);
	return lines(
		positionText(ledger.log),
		`${ledger.events.length} of ${ledger.matched} matching events${filter.length > 0 ? ` (${filter.join(", ")})` : ""}`,
		...ledger.events.map(event => `${event.seq}  ${localTime(event.ts)}  ${eventSentence(event)}  [${[event.type, event.actor, event.lane ?? "-", event.task ?? "-", JSON.stringify(event.payload)].join("  ")}]`),
	);
}

export function haltText(projection: HaltProjection): string {
	return lines(
		projection.inForce.length === 0 ? "no halt in force" : `halted: ${projection.inForce.map(halt => scopeWords(halt.scope)).join(", ")}`,
		positionText(projection.log),
		...projection.inForce.map(halt => `  ${haltLine(halt)}`),
		`sessions with no stop recorded: ${projection.sessions.length}`,
		...projection.sessions.map(session => `  ${session.task}${session.session === session.task ? "" : " (its verifier)"}, lane ${session.lane}, repository ${session.repo}, started ${localTime(session.started)} [${session.session}, event ${session.seq}]`),
		`scopes: ${projection.scopes.join(", ")}`,
		"factctl does not lift a halt: an approver replies /lift on its approvals issue.",
	);
}

export function rulesText(rules: RulesProjection): string {
	return lines(
		"laws (* one of the five supervision waits on, L-0037):",
		...rules.laws.map(law => `  ${law.supervising ? "*" : " "} ${law.id}  ${listText(law.enforcement)}  ${law.status}  ${law.title}`),
		supervisionText(rules.supervision),
		"amendments:",
		...rules.amendments.map(amendment => `  ${amendment.id}  ${amendment.status}  ${amendment.kind}  ${amendment.title} (proposed ${amendment.proposed}, approved ${amendment.approved})`),
		"decisions:",
		...rules.decisions.map(decision => `  ${decision.number}  ${decision.title}: ${decision.status}`),
		"from the checkout as it is now; the glossary of plain words is the console's Rulebook",
	);
}

function laneText(lane: LaneLine): string {
	return lines(
		`${lane.id} ${titleOf(lane)} [${lane.status}, priority ${lane.priority}]: ${lampText(lane.lamp)}`,
		reasonsText(lane.lamp, "    "),
		`  budget: ${budgetText(lane.budget)}`,
		`  wall-clock window: ${windowText(lane.window)}`,
		`  progress: ${progressText(lane)}`,
		...lane.criteria.map(criterion => `    ${criterion.number}. ${criterion.title}: ${criterionTerm(lane.closed, criterion.status).name}`),
		`  open decisions: ${lane.openDecisions} [breaker: ${lane.breaker}; recent defects: ${lane.recentDefects}]`,
		`  tasks: ${lane.tasks.length}`,
		...lane.tasks.map(task => `    ${task.id}  ${tagWhere(task)}  ${lampText(task.lamp)}  ${task.title === NOT_RECORDED ? `[title ${NOT_RECORDED}]` : task.title}`),
	);
}

/** A criterion with its status and the work linked to it. */
function criterionText(lane: LaneLine, criterion: CriterionProgress, indent: string): string {
	const empty = criterion.decisions.length === 0 && criterion.pullRequests.length === 0 && criterion.tasks.length === 0;
	return lines(
		`${indent}${criterion.number}. ${criterion.title} — ${criterionTerm(lane.closed, criterion.status).name}${empty ? "; nothing yet" : ""}`,
		...criterion.decisions.map(
			decision =>
				`${indent}   decision ${decision.decision}${decision.title === NOT_RECORDED ? "" : ` (${decision.title})`}: ${
					decision.steps === NOT_RECORDED
						? "its build order isn't in the checkout"
						: `${decision.cited === "every step" ? "every step" : `cites steps ${decision.cited.join(", ")}`}: ${decision.steps.map(step => `step ${step.step} ${step.title === NOT_RECORDED ? "not in its build order" : step.built ? `built by ${step.builtBy.map(by => `#${by.number}${by.carries === undefined ? "" : `, carrying #${by.carries}`}`).join(" ")}` : "not built"}`).join("; ")}`
				}`,
		),
		...criterion.pullRequests.map(pr => `${indent}   merged #${pr.number} ${pr.date.slice(0, 10)} ${pr.title} [via ${pr.via.join(", ")}]`),
		...criterion.tasks.map(task => `${indent}   task ${task.id}: ${tagWhere(task)}, ${lampText(task.lamp)}${task.verdicts.map(verdict => `; verdict ${verdict.verification}: ${verdict.outcome === NOT_RECORDED ? NOT_RECORDED : codeWords("verification.verdict", verdict.outcome)}`).join("")}`),
	);
}

/** Where a task is, in plain words: its station and its state. */
function tagWhere(task: TaskTag): string {
	return task.state === NOT_RECORDED ? stateWords(task.state) : `${stationText(task.station, task.state)}, ${stateWords(task.state)}`;
}

function stationText(station: TaskTag["station"], state: TaskTag["state"]): string {
	return stationTerm(station, state)?.name ?? "never recorded";
}

function titleOf(lane: LaneLine): string {
	return lane.title === NOT_RECORDED ? lane.id : lane.title;
}

function progressText(lane: LaneLine): string {
	const { progress } = lane;
	// A closed lane's criteria have no derived status: none is counted not started.
	if (lane.closed !== null) return `${lane.criteria.length} criteria; lane closed ${lane.closed === NOT_RECORDED ? `[closed date ${NOT_RECORDED}: the pull request that closed it is in main's history]` : lane.closed}`;
	return `${lane.criteria.length} criteria: ${progress.built} built, ${progress.inProgress} in progress, ${progress.notStarted} not started${progress.notRecorded > 0 ? `, ${progress.notRecorded} not known [${NOT_RECORDED}]` : ""}; met is recorded by the approver closing the lane`;
}

function positionText(log: LogPosition, asOf?: string): string {
	const where = log.at < log.head ? `replay: as of event ${log.at} of ${log.head}; charters, laws, decisions and main's history are as in the checkout now` : `${log.at} events`;
	const chain = log.chain.ok ? `record intact [hash chain verified, ${log.chain.count} events]` : `record broken at event ${log.chain.seq} [${log.chain.reason}]`;
	return `${where}; ${chain}${asOf === undefined ? "" : `; as of ${localTime(asOf)}`}`;
}

function haltsText(halts: readonly HaltInForce[]): string {
	return halts.length === 0 ? "halts: none in force" : lines("halts in force:", ...halts.map(halt => `  ${haltLine(halt)}`));
}

function haltLine(halt: HaltInForce): string {
	return `${scopeWords(halt.scope)}: raised by ${halt.by}, ${localTime(halt.ts)}${halt.reason === "" ? "" : `: ${halt.reason}`} [${halt.scope}, event ${halt.seq}]`;
}

function supervisionText(supervision: Supervision): string {
	return `supervision: ${supervision.inForce ? "in force: every merge needs the approver" : "lifted (L-0037 §2); every merge still needs the approver (L-0039)"} [${supervision.laws.map(law => `${law.id} ${listText(law.enforcement)}`).join(", ")}]`;
}

function lampText(lamp: Lamp): string {
	return LAMP_TERMS[lamp.color].name;
}

function reasonsText(lamp: Lamp, indent: string): string | undefined {
	return lamp.reasons.length === 0
		? undefined
		: lines(...lamp.reasons.map(reason => `${indent}${LAMP_TERMS[reason.color].name}: ${reason.text}${reason.fact === undefined && reason.seq === undefined ? "" : ` [${[reason.fact, reason.seq === undefined ? undefined : `event ${reason.seq}`].filter(part => part !== undefined).join(", ")}]`}`));
}

function budgetText(budget: BudgetGauge): string {
	return `recorded spend ${usd(budget.spent.nanoUsd)} of ${usd(budget.total.nanoUsd)}, ${usd(budget.remaining.nanoUsd)} left; ${count(budget.spent.tokens)} of ${count(budget.total.tokens)} tokens, ${count(budget.remaining.tokens)} left`;
}

function amountText(amount: Amount): string {
	return `${usd(amount.nanoUsd)} and ${count(amount.tokens)} tokens`;
}

function windowText(window: Recorded<WindowGauge>): string {
	return window === NOT_RECORDED ? `none given, so every task is refused [${NOT_RECORDED}]` : `${window.start} to ${window.closes} (${window.weeks} weeks), ${window.open ? "open" : "closed"}, ${window.daysLeft} days left`;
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
