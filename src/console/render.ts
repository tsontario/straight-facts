import { isRecord } from "../util/guards";
import type { JsonValue } from "../event-log/canonical-json";
import type { LoggedEvent } from "../event-log/event-log";
import type { Amount } from "../model-proxy/policy";
import {
	codeWords,
	criterionTerm,
	CRITERION_TERMS,
	elapsedWords,
	ENFORCEMENT_TERMS,
	eventSentence,
	eventTerm,
	glossary,
	GATE_TERMS,
	HAND_RUN_TERM,
	headline,
	HELD_TERM,
	LAMP_TERMS,
	localTime,
	needsYouSentence,
	pullRequestWords,
	QUEUED_NOTE,
	scopeWords,
	sentenceCase,
	stateWords,
	STATION_TERMS,
	stationTerm,
	taskLead,
	taskOf,
	CODE_WORDS,
	type Term,
} from "../read-model/phrasebook";
import {
	NOT_RECORDED,
	OFF_THE_LINE,
	type ApprovalSlip,
	type BudgetGauge,
	type CriterionProgress,
	type DecisionProgress,
	type FlowProjection,
	type HaltInForce,
	type HaltProjection,
	type HomeProjection,
	type InterruptionSlip,
	type Lamp,
	type LampColor,
	type LaneLine,
	type LaneProjection,
	type LaneRow,
	type LedgerProjection,
	type LogPosition,
	type NeedsYouItem,
	type Recorded,
	type RulesProjection,
	type SessionView,
	type StationColumn,
	type Supervision,
	type TaskProjection,
	type TaskAfter,
	type TaskTag,
	type VerificationView,
	type WindowGauge,
} from "../read-model/types";
import type { TaskState } from "../orchestrator/state";
import { html, Html, type Fragment } from "./html";
import { inline, markdown } from "./markdown";

/**
 * The console's pages (decision 0005 §4, and the design brief): each draws one projection
 * of the read model and computes no figure of its own. Pages are rendered here, on the
 * server, and carry no script. Every value from the log or the checkout goes through
 * `html`, which escapes it, or `markdown`, which escapes all but its own few tags.
 *
 * Every item leads with a sentence in the phrasebook's plain words, each plain term with its
 * definition on hover; the raw facts behind it (event numbers, hashes, codes, and what is not
 * recorded) sit in a `<details>` fold on that item (decision 0008 §2 and §3).
 */

export type Room = "home" | "flow" | "lane" | "task" | "ledger" | "rules" | "stop";

/** What every page's header and footer draw: the factory's state from the Flow, and the replay position asked for. */
export interface Frame {
	/** Undefined when there is no event log yet, or the state can't be read. */
	readonly flow: FlowProjection | undefined;
	readonly at: number | undefined;
	/** Why the factory's state can't be read, when it can't: never shown as "no event log". */
	readonly fault?: string;
}

/**
 * What the Stop page reports of a halt: one a POST recorded, shown from its event after the
 * redirect; one recorded whose kill or halt file then failed; or one the halt refused.
 */
export type HaltResult =
	| { readonly kind: "raised"; readonly event: LoggedEvent; readonly inForce: boolean }
	| { readonly kind: "partial"; readonly event: LoggedEvent; readonly message: string }
	| { readonly kind: "refused"; readonly message: string }
	| { readonly kind: "unknown"; readonly message: string };

/** Which part of the factory's state can't be read: the event log, or the checkout. */
export type FaultPart = "log" | "checkout";

const FACTCTL = "bun src/factctl/factctl.ts";
/** Live rooms reload themselves; the brief's refresh, without script. */
const REFRESH_SECONDS = 10;
const SHAPES: Readonly<Record<LampColor, string>> = { white: "○", green: "●", blue: "◆", amber: "▲", red: "■" };
const ROOM_TITLES: Readonly<Record<Room, string>> = { home: "Home", flow: "Flow", lane: "Lane", task: "Task", ledger: "Ledger", rules: "Rulebook", stop: "Stop" };
const TABS: readonly [Room, string][] = [
	["home", "/"],
	["flow", "/flow"],
	["ledger", "/ledger"],
	["rules", "/rules"],
	["stop", "/stop"],
];
/** A pull request's number, from the URL the control plane recorded; the page shows the number, not the address. */
const PULL_REQUEST_NUMBER = /\/pull\/(\d+)$/;
/** Merged pull requests a criterion shows before the rest fold away. */
const PULL_REQUESTS_SHOWN = 4;
/** A criterion's status as its stamp says it, and the class that draws it. */
const STATUS_CLASS: Readonly<Record<string, string>> = { built: "status-built", "in progress": "status-progress", "not started": "status-none", "lane closed": "status-none" };
/** A task never recorded by an approver is on no station. */
const NEVER_RECORDED: Term = { name: "Never recorded", definition: "No approver recorded this task, so it is on no station and never ran." };
/** What the header says of the log's hash chain. */
const RECORD_INTACT: Term = { name: "Record intact ✓", definition: "The event log's hash chain verifies: no event in it was changed or removed." };

/**
 * Home, the briefing (decision 0008 §1): a headline, what needs the approver, what is moving and what
 * waits to start, what just happened, then the lanes, one row each; the rest folded.
 */
export function homePage(frame: Frame, home: HomeProjection): Html {
	const history = home.history;
	const counts = home.interruptions;
	const body = html`
		<div class="room-title"><h1>${headline(home.needsYou.length)}</h1><span class="sub">as of ${time(home.asOf)}</span></div>
		<p class="lede">What needs you, what is moving, and what just happened. Each lane's criteria, and the work linked to each, are on the lane's own page.</p>
		${checkoutNow(home.log)}
		<h2 class="section-title">${term(LAMP_TERMS.blue)}</h2>
		${home.needsYou.length === 0 ? html`<div class="empty">Nothing needs you.</div>` : html`<div class="stack needs">${home.needsYou.map(item => needsCard(frame, item))}</div>`}
		<section class="grid brief">
			<article class="card span-6"><h2>Moving now</h2>${
				home.movingNow.length === 0
					? html`<p class="dim">Nothing is moving.</p>`
					: html`<ul class="brief-list">${home.movingNow.map(
							task => html`<li><a class="mono" href="${href(roomPath("task", task.task), frame.at)}">${task.task}</a> ${stationChip(task.station, task.state)} <span>for ${elapsedWords(task.elapsedMs)}</span><span class="brief-title">${task.title === NOT_RECORDED ? undefined : task.title}</span>${details([["since", html`${time(task.since)} · ${eventLink(task.seq, task.task)}`]])}</li>`,
						)}</ul>`
			}</article>
			<article class="card span-6"><h2>Waiting to start</h2>${
				home.waitingToStart.length === 0
					? html`<p class="dim">No task is queued or held.</p>`
					: html`<ul class="brief-list">${home.waitingToStart.map(
							task => html`<li><a class="mono" href="${href(roomPath("task", task.task), frame.at)}">${task.task}</a> ${task.state.state === "held" ? html`<span class="chip">${term(HELD_TERM)}</span> <span>${codeWords("task.held", task.state.code)}</span>` : html`<span class="chip">${term(STATION_TERMS.Orders)}</span>`}<span class="brief-title">${task.title === NOT_RECORDED ? undefined : task.title}</span>${details([["since", html`${time(task.since)} · ${eventLink(task.seq, task.task)}`]])}</li>`,
						)}</ul>`
			}<p class="dim small">${QUEUED_NOTE}</p></article>
		</section>
		<h2 class="section-title">Recently</h2>
		${
			home.recently.length === 0
				? html`<p class="dim">Nothing is recorded yet.</p>`
				: html`<ol class="recent">${home.recently.map(
						event => html`<li><span class="num">${time(event.ts)}</span><span>${eventSentence(event)}</span>${details([["as recorded", html`<abbr class="mono" title="${eventTerm(event.type).definition}">${event.type}</abbr>`], ["event", eventLink(event.seq)]])}</li>`,
					)}</ol>`
		}
		<p><a href="${href("/ledger", frame.at)}">Every event is in the Ledger →</a></p>
		<h2 class="section-title">Lanes</h2>
		${home.lanes.length === 0 ? html`<p class="dim">No lane is open.</p>` : html`<section class="lane-rows">${home.lanes.map(row => laneRow(frame, row))}</section>`}
		${
			home.closedLanes.length === 0
				? undefined
				: html`<ul class="closed-lanes">${home.closedLanes.map(
						lane => html`<li><a href="${href(roomPath("lane", lane.id), frame.at)}">${lane.title === NOT_RECORDED ? lane.id : lane.title}</a> <span class="dim">${lane.id} · ${criterionTerm(lane.closed, "lane closed").name}</span></li>`,
					)}</ul>`
		}
		${
			home.handRuns.length === 0
				? undefined
				: html`<details class="card"><summary class="dim">${term(HAND_RUN_TERM)}: nothing records what happened after submission (${home.handRuns.length})</summary>
			<p class="dim">${HAND_RUN_TERM.definition}</p>
			<ul class="quiet-list">${home.handRuns.map(task => html`<li><a class="mono" href="${href(roomPath("task", task.task), frame.at)}">${task.task}</a>: submitted as ${task.pullRequest === NOT_RECORDED ? "a pull request" : pullRequestText(task.pullRequest)}, ${time(task.ts)}${task.title === NOT_RECORDED ? undefined : html` <span class="dim">· ${task.title}</span>`}${details([["submitted at", eventLink(task.seq, task.task)]])}</li>`)}</ul>
		</details>`
		}
		<details class="card"><summary class="dim">Merged, linked to no criterion (${home.unlinked.length})</summary>
			${
				home.unlinked.length === 0
					? html`<p class="dim">${history === NOT_RECORDED ? "main's history can't be read, so no merged pull request is known." : "None."}</p>`
					: html`<p class="dim">Merged pull requests that name no lane criterion, and build no step of a decision one names: upkeep, or work from before the convention.</p><ul class="pr-list panel-list">${home.unlinked.map(pr => html`<li><span class="pr-n">#${pr.number}</span><span class="pr-title">${pr.title}</span><span class="pr-date">${pr.date.slice(0, 10)}</span></li>`)}</ul>`
			}
			${home.problems.length === 0 ? undefined : html`<h3>Links that don't resolve (${home.problems.length})</h3><ul class="reasons">${home.problems.map(problem => html`<li>${lampMark("amber")}<span>${problem.pullRequest === 0 ? undefined : html`<span class="mono">#${problem.pullRequest}</span> `}${problem.problem}</span></li>`)}</ul>`}
			${details(
				[
					["how work is linked", html`A merged pull request links to a criterion with a <code>Serves:</code> line naming it, or by building a decision step the criterion cites in a sentence such as <code>Built by [decision 0007](…) steps 1 and 2.</code>; a task, by naming it in <code>serves</code>.`],
					["main's history", history === NOT_RECORDED ? html`${nr()}: the checkout is not a git checkout, or git can't read it` : html`read from the checkout's <span class="mono">${history.ref}</span> at <span class="mono">${history.head.slice(0, 12)}</span>: ${history.commits} commits, ${history.pullRequests} merged pull requests; never from GitHub`],
				],
				"How this page knows",
			)}
		</details>
		<details class="card"><summary class="dim">Raised, no answer recorded (${home.raisedNoAnswer.length})</summary>
			<p class="dim">Decisions the factory asked of you that nothing in the log can answer, such as a stale image pin's. They count toward nothing above.</p>
			${home.raisedNoAnswer.length === 0 ? html`<p class="dim">None.</p>` : html`<div class="stack">${home.raisedNoAnswer.map(slip => interruptionCard(frame, slip, slip.decision === NOT_RECORDED ? sentenceCase(codeWords("interruption.pending", slip.category)) : slip.decision))}</div>`}
		</details>
		<details class="card"><summary class="dim">Waiting quietly (${home.waitingQuietly.length})</summary>
			${
				home.waitingQuietly.length === 0
					? html`<p class="dim">Nothing.</p>`
					: html`<ul class="quiet-list">${home.waitingQuietly.map(
							item => html`<li><a href="${href(roomPath("task", item.task), frame.at)}">${item.task}</a>: ${item.approver} approved its request until ${item.until}; it is not carried out yet. On ${issueText(item.issue)}.${details([["request", html`<span class="mono">${item.request}</span>`]])}</li>`,
						)}</ul>`
			}
		</details>
		<p class="dim">${counts.total} ${counts.total === 1 ? "interruption" : "interruptions"} recorded: ${counts.approvalRequests} approval ${counts.approvalRequests === 1 ? "request" : "requests"}, ${counts.pending} other ${counts.pending === 1 ? "decision" : "decisions"} asked of you, and ${counts.haltReports} halt ${counts.haltReports === 1 ? "report" : "reports"}.</p>
		${details([["time you spent on them", shown(counts.time)]])}`;
	return layout(frame, "home", "Home", body, command(["home"], frame.at), true);
}

export function flowPage(frame: Frame, flow: FlowProjection): Html {
	const counts = flow.interruptions;
	const body = html`
		<div class="room-title"><h1>Flow</h1><span class="sub">${lampWith(flow.lamp.color)}</span><span class="sub">as of ${time(flow.asOf)}</span></div>
		<section class="grid">
			<article class="card span-4"><h2>Factory budget</h2>${gauges(flow.factory.budget)}</article>
			<article class="card span-4"><h2>Factory wall-clock window</h2>${windowCard(flow.factory.window)}</article>
			<article class="card span-4"><h2>Supervision</h2>${supervisionCard(flow.supervision)}</article>
		</section>
		${flow.halts.map(halt => html`<div class="banner banner-bad">${lampMark("red")} ${haltSentence(halt)}${details([["event", eventLink(halt.seq)]])}</div>`)}
		${flow.needsYou > 0 ? html`<a class="banner" href="${href("/", frame.at)}">${lampMark("blue")} ${headline(flow.needsYou)}: see Home</a>` : undefined}
		${firstReason(flow.lamp)}
		${flow.lamp.reasons.length > 1 ? html`<details class="card"><summary class="dim">Every reason the factory's lamp says ${LAMP_TERMS[flow.lamp.color].name} (${flow.lamp.reasons.length})</summary>${reasons(flow.lamp)}</details>` : undefined}
		<h2 class="section-title">Lanes</h2>
		<section class="lanes">${flow.lanes.map(line => laneCard(frame, line, flow.stations))}</section>
		<p class="dim">${counts.total} ${counts.total === 1 ? "interruption" : "interruptions"} recorded: approval requests, other decisions asked of you, and halt reports.</p>
		${details([
			["approval requests", String(counts.approvalRequests)],
			["other decisions asked of you", String(counts.pending)],
			["halt reports", String(counts.haltReports)],
			["time you spent on them", shown(counts.time)],
		])}`;
	return layout(frame, "flow", "Flow", body, command(["flow"], frame.at), true);
}

export function lanePage(frame: Frame, projection: LaneProjection): Html {
	const { lane: line, charter } = projection;
	const meta = [line.id, line.status === NOT_RECORDED ? undefined : line.status, line.priority === NOT_RECORDED ? undefined : `priority ${line.priority}`, charter.sponsor === NOT_RECORDED ? undefined : `sponsor ${charter.sponsor}`, charter.opened === NOT_RECORDED ? undefined : `opened ${charter.opened}`, charter.closed === NOT_RECORDED ? undefined : `closed ${charter.closed}`].filter(part => part !== undefined);
	const body = html`
		<div class="room-title"><h1>${line.id} · ${titleOf(line)}</h1><span class="sub">${lampWith(line.lamp.color)}</span><span class="sub">${progressWords(line)}</span></div>
		${checkoutNow(projection.log)}
		<section class="grid">
			<article class="paper sheet span-8">
				<h2>${titleOf(line)}</h2>
				<p class="faint">${meta.join(" · ")}</p>
				${details([
					["title", line.title === NOT_RECORDED ? nr() : undefined],
					["status", line.status === NOT_RECORDED ? nr() : undefined],
					["priority", line.priority === NOT_RECORDED ? nr() : undefined],
					["sponsor", charter.sponsor === NOT_RECORDED ? nr() : undefined],
					["opened", charter.opened === NOT_RECORDED ? nr() : undefined],
				])}
				<h3>Goal</h3>
				${charter.goal === NOT_RECORDED ? html`<p>The charter has no Goal section.</p>` : html`<div class="md">${markdown(charter.goal)}</div>`}
				<h3>Success criteria</h3>
				${line.criteria.length === 0 ? html`<p>The charter numbers no success criteria.</p>` : html`${progressStrip(line)}<ol class="vcriteria">${line.criteria.map(criterion => criterionBlock(frame, line, criterion, true))}</ol>`}
				<h3>Scope</h3>
				${charter.scope === NOT_RECORDED ? html`<p>The charter has no Scope section.</p>` : html`<div class="md">${markdown(charter.scope)}</div>`}
			</article>
			<div class="span-4 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(line.lamp.color)}${reasons(line.lamp)}</article>
				<article class="card"><h2>Budget</h2>${gauges(line.budget)}</article>
				<article class="card"><h2>Wall-clock window</h2>${windowCard(line.window)}</article>
				<article class="card"><h2>Status</h2>${laneFacts(line)}</article>
				<article class="card"><h2>Tasks</h2>${line.tasks.length === 0 ? html`<p class="dim">None recorded.</p>` : html`<div class="tags">${line.tasks.map(tag => taskTag(frame, tag, true))}</div>`}
					${line.upkeep.length === 0 ? undefined : html`<p class="dim upkeep">${term({ name: "Upkeep", definition: "A task that serves no criterion of its lane." })}, serving no criterion: ${line.upkeep.join(", ")}</p>`}
					${line.servesNotRecorded.length === 0 ? undefined : html`<p class="dim upkeep">Recorded before tasks named the criteria they serve: ${line.servesNotRecorded.join(", ")}</p>`}</article>
			</div>
		</section>`;
	return layout(frame, "lane", line.id, body, command(["lane", line.id], frame.at), false);
}

export function taskPage(frame: Frame, projection: TaskProjection): Html {
	const recorded = projection.recorded;
	const verdicts = recorded === NOT_RECORDED ? [] : recorded.acceptance.flatMap(criterion => (criterion.verdict === NOT_RECORDED ? [] : [criterion.verdict]));
	const judgedBy = verdicts[0];
	const traveler =
		recorded === NOT_RECORDED
			? html`<article class="paper traveler span-7"><h2>${projection.id}</h2><p class="faint">No approver recorded this task, so what was asked of it is not known.</p>${details([["what was asked of it", nr()]])}</article>`
			: html`<article class="paper traveler span-7">
				<h2>${recorded.title === "" ? projection.id : recorded.title}</h2>
				<dl class="fields">
					<dt>task</dt><dd>${projection.id}</dd>
					<dt>lane</dt><dd>${projection.lane === NOT_RECORDED ? "none named" : html`<a href="${href(roomPath("lane", projection.lane), frame.at)}">${projection.lane}</a>`}</dd>
					<dt>serves</dt><dd>${recorded.serves === NOT_RECORDED ? "recorded before tasks named the criteria they serve" : recorded.serves.length === 0 ? "no criterion: upkeep" : recorded.serves.map(number => `criterion ${number}`).join(", ")}</dd>
					${recorded.kind === NOT_RECORDED ? undefined : html`<dt>kind</dt><dd>${recorded.kind}</dd>`}
					${recorded.repo === NOT_RECORDED ? undefined : html`<dt>repository</dt><dd>${recorded.repo}</dd>`}
					${recorded.model === NOT_RECORDED ? undefined : html`<dt>model</dt><dd>${recorded.model}</dd>`}
					${projection.budget === NOT_RECORDED ? undefined : html`<dt>budget</dt><dd>${usd(projection.budget.total.nanoUsd)} · ${count(projection.budget.total.tokens)} tokens</dd>`}
					<dt>time allowed</dt><dd>${recorded.deadlineMinutes !== NOT_RECORDED ? `${recorded.deadlineMinutes} minutes` : recorded.deadline !== NOT_RECORDED ? `until ${/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(recorded.deadline) ? time(recorded.deadline) : recorded.deadline}, as recorded` : "not given"}</dd>
					<dt>recorded</dt><dd>by ${recorded.by}, ${time(recorded.ts)}</dd>
				</dl>
				${details([
					["recorded at", eventLink(recorded.seq, projection.id)],
					["base commit", shown(recorded.base, base => html`<span class="mono">${base.slice(0, 12)}</span>`)],
					["kind", recorded.kind === NOT_RECORDED ? nr() : undefined],
					["repository", recorded.repo === NOT_RECORDED ? nr() : undefined],
					["model", recorded.model === NOT_RECORDED ? nr() : undefined],
					["budget", projection.budget === NOT_RECORDED ? nr() : undefined],
					["serves", recorded.serves === NOT_RECORDED ? nr() : undefined],
				])}
				<h3>Acceptance criteria</h3>
				<ol class="criteria">${recorded.acceptance.map(
					criterion => html`<li><span class="n">${criterion.number}.</span><span>${criterion.text}</span>${criterion.verdict === NOT_RECORDED ? undefined : verdictStamp(criterion.verdict.value)}</li>`,
				)}</ol>
				<p class="faint small">${
					judgedBy === undefined
						? "No verdict is recorded yet."
						: html`Judged by verification ${judgedBy.verification}${judgedBy.comment ? ", whose comment is on the pull request" : ""}.`
				}</p>
				${details([
					["verdict", judgedBy === undefined ? nr() : eventLink(judgedBy.seq, projection.id)],
					["verdict's comment", judgedBy === undefined || judgedBy.comment ? undefined : nr()],
				])}
				${recorded.instructions === NOT_RECORDED ? undefined : html`<details><summary class="faint">Instructions</summary><div class="prose">${recorded.instructions}</div></details>`}
			</article>`;
	const body = html`
		<div class="room-title"><h1>Task ${projection.id}</h1><span class="sub">${lampWith(projection.lamp.color)}</span><span class="sub">${stationChip(projection.station, projection.state, projection.after)}</span></div>
		<p class="lede">${taskLead(projection)}</p>
		<section class="grid">
			${traveler}
			<div class="span-5 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(projection.lamp.color)}${reasons(projection.lamp)}</article>
				<article class="card"><h2>Recorded spend against its budget</h2>${projection.budget === NOT_RECORDED ? html`<p>Its budget is not known.</p>${details([["budget", nr()]])}` : gauges(projection.budget)}<p class="dim small">What its working sessions spent. A verification has its own cap, below.</p></article>
				<article class="card"><h2>Pull request</h2>
					<p>${projection.pullRequest === NOT_RECORDED ? "No pull request yet." : html`${sentenceCase(pullRequestText(projection.pullRequest))}.`}
					${projection.verified === NOT_RECORDED ? undefined : html` Verified by verification ${shown(projection.verified.verification)}.`}
					${projection.closed === NOT_RECORDED ? undefined : html` ${projection.closed.outcome === "merged" ? "Closed: merged." : `Closed, not done: ${codeWords("task.closed", projection.closed.reason)}.`}`}
					${projection.endReason === NOT_RECORDED ? undefined : html` A hand run ended: ${codeWords("task.run_ended", projection.endReason)}.`}</p>
					${details([
						["verified", projection.verified === NOT_RECORDED ? nr() : html`head ${shown(projection.verified.head, head => html`<span class="mono">${head.slice(0, 12)}</span>`)} · ${eventLink(projection.verified.seq, projection.id)}`],
						["closed", projection.closed === NOT_RECORDED ? nr() : html`${shown(projection.closed.outcome)}${projection.closed.reason === NOT_RECORDED ? "" : `, ${projection.closed.reason}`} · ${eventLink(projection.closed.seq, projection.id)}`],
						["squash commit on main", projection.after?.kind === "merged on main" ? html`<span class="mono">${projection.after.commit.slice(0, 12)}</span>, pull request #${projection.after.number}` : undefined],
						["run by hand", projection.after?.kind === "run by hand" ? html`nothing recorded after its submission · ${eventLink(projection.after.seq, projection.id)}` : undefined],
					])}
				</article>
			</div>
		</section>
		<h2 class="section-title">Where it has been</h2>
		${
			projection.stamps.length === 0
				? html`<p class="dim">It has been on no station.</p>`
				: html`<ol class="stamps">${projection.stamps.map(stamp => html`<li>${stationChip(stamp.station, stamp.state)}${["submitted", "gating", "held", "closed"].includes(stamp.state.state) ? html`<span class="dim">${stateWords(stamp.state)}</span>` : undefined}<span class="num">${time(stamp.ts)}</span></li>`)}</ol>
					${details([["the event behind each step", html`${projection.stamps.map(stamp => html`${stationTerm(stamp.station, stamp.state)?.name ?? ""} ${eventLink(stamp.seq, projection.id)} · `)}`]])}`
		}
		<section class="grid lower">
			<div class="span-6 stack">
				<h2 class="section-title">${term(STATION_TERMS.Cells)} · sessions</h2>
				${projection.sessions.length === 0 ? html`<p class="dim">No session recorded.</p>` : projection.sessions.map(session => sessionCard(projection.id, session))}
			</div>
			<div class="span-6 stack">
				<h2 class="section-title">${term(STATION_TERMS.Gates)}</h2>
				${
					projection.gates.length === 0
						? html`<p class="dim">No check result recorded.</p>`
						: html`<article class="card"><table class="mini"><thead><tr><th scope="col">check</th><th scope="col">result</th></tr></thead><tbody>${projection.gates.map(
								gate => html`<tr><td>${gate.gate === NOT_RECORDED ? "a check" : GATE_TERMS[gate.gate] === undefined ? html`<span class="mono">${gate.gate}</span>` : term(GATE_TERMS[gate.gate] as Term)}</td><td>${gate.result === NOT_RECORDED ? "no result recorded" : html`<span class="result result-${gate.result}">${codeWords("gate.result", gate.result)}</span>`}</td></tr>`,
							)}</tbody></table>${details([["each result's commit and event", html`<ul class="raw-list">${projection.gates.map(gate => html`<li>${shown(gate.gate)}: ${shown(gate.result)} on <span class="mono">${shown(gate.head, head => head.slice(0, 12))}</span> · ${eventLink(gate.seq, projection.id)}</li>`)}</ul>`]])}</article>`
				}
				<h2 class="section-title">${term(STATION_TERMS.Assay)}</h2>
				${projection.verifications.length === 0 ? html`<p class="dim">No verification recorded.</p>` : projection.verifications.map(verification => verificationCard(projection.id, verification))}
			</div>
		</section>
		<details class="card"><summary class="dim">Every event of this task (${projection.events.length}), its verifier's included</summary>
		<div class="chips">${projection.events.map(event => html`<a class="chip" href="${href("/ledger", event.seq, { task: event.task })}"><span class="num">${event.seq}</span> <span class="${family(event.type)}" title="${event.type}">${eventTerm(event.type).name}</span>${event.task === projection.id ? undefined : html` <span class="dim">${event.task.slice(projection.id.length)}</span>`}</a>`)}</div></details>`;
	return layout(frame, "task", projection.id, body, command(["task", projection.id], frame.at), false);
}

export function ledgerPage(frame: Frame, projection: LedgerProjection): Html {
	const { filter, events } = projection;
	const query = { type: filter.type, task: filter.task, lane: filter.lane };
	const without = (name: "type" | "task" | "lane"): string => href("/ledger", frame.at, { ...query, [name]: undefined });
	const first = events[0];
	const body = html`
		<div class="room-title"><h1>Ledger</h1><span class="sub">${events.length} of ${projection.matched} matching events, newest last</span></div>
		${chainBanner(projection)}
		<form class="filters" method="get" action="/ledger">
			<label>event type<input name="type" value="${filter.type ?? ""}" placeholder="halt.raised"></label>
			<label>task<input name="task" value="${filter.task ?? ""}" placeholder="task id"></label>
			<label>lane<input name="lane" value="${filter.lane ?? ""}" placeholder="lane id"></label>
			<label>newest<input name="limit" value="${filter.limit ?? ""}" inputmode="numeric"></label>
			${frame.at === undefined ? undefined : html`<input type="hidden" name="at" value="${frame.at}">`}
			<button class="button" type="submit">Filter</button>
		</form>
		<div class="chips">${(["type", "task", "lane"] as const).map(name => (filter[name] === undefined ? undefined : html`<a class="chip" href="${without(name)}" title="remove this filter">${name}: ${filter[name]} ×</a>`))}</div>
		${
			events.length === 0
				? html`<div class="empty">No event matches.</div>`
				: html`<table class="ledger"><thead><tr><th scope="col">#</th><th scope="col">time</th><th scope="col">event</th><th scope="col">what happened</th><th scope="col">task</th><th scope="col">as recorded</th></tr></thead>
				<tbody>${events.map(event => ledgerRow(frame, event))}</tbody></table>`
		}
		<div class="pager">
			<span>${first !== undefined && events.length < projection.matched ? html`<a href="${href("/ledger", first.seq - 1, { ...query, limit: filter.limit })}">← older events</a>` : undefined}</span>
			<span>${frame.at === undefined ? undefined : html`<a href="${href("/ledger", undefined, { ...query, limit: filter.limit })}">newest events →</a>`}</span>
		</div>`;
	const args = ["ledger", ...(filter.type ? ["--type", filter.type] : []), ...(filter.task ? ["--task", filter.task] : []), ...(filter.lane ? ["--lane", filter.lane] : []), ...(filter.limit === undefined ? [] : ["--limit", String(filter.limit)])];
	return layout(frame, "ledger", "Ledger", body, command(args, frame.at), false);
}

export function rulesPage(frame: Frame, projection: RulesProjection): Html {
	const body = html`
		<div class="room-title"><h1>Rulebook</h1><span class="sub">from the checkout as it is now</span></div>
		<div class="banner">${supervisionCard(projection.supervision)}</div>
		<h2 class="section-title">Laws</h2>
		<section class="laws">${projection.laws.map(
			law => html`<article class="paper law${law.supervising ? " supervising" : ""}">
				<span class="law-id">${law.id}</span>${law.supervising ? html`<span class="ribbon" title="One of the five laws supervision waits on (L-0037): until each is enforced, every merge needs the approver.">supervision waits on it</span>` : undefined}
				<h3>${law.title === NOT_RECORDED ? law.file : law.title}</h3>
				<div>${law.enforcement === NOT_RECORDED ? html`<span class="faint">Its enforcement is not stated.</span>` : law.enforcement.map(value => enforcementBadge(value))} <span class="faint">${law.status === NOT_RECORDED ? undefined : law.status}</span></div>
				${details([
					["enforcement", law.enforcement === NOT_RECORDED ? nr() : undefined],
					["status", law.status === NOT_RECORDED ? nr() : undefined],
					["title", law.title === NOT_RECORDED ? nr() : undefined],
				])}
			</article>`,
		)}</section>
		<h2 class="section-title">Amendments</h2>
		<article class="paper"><ul class="docs-list">${projection.amendments.map(
			amendment => html`<li><span class="doc-id">${amendment.id === NOT_RECORDED ? amendment.file : amendment.id}</span><span>${amendment.title === NOT_RECORDED ? undefined : amendment.title}</span>
				<span class="doc-status">${amendment.status === NOT_RECORDED ? undefined : html`<span class="badge badge-${amendment.status}">${amendment.status}</span>`} ${[amendment.kind === NOT_RECORDED ? undefined : amendment.kind, amendment.proposed === NOT_RECORDED ? undefined : `proposed ${amendment.proposed}`, amendment.approved === NOT_RECORDED ? undefined : `approved ${amendment.approved}`].filter(part => part !== undefined).join(" · ")}</span>
				${details(
					(["id", "title", "kind", "status", "proposed", "approved"] as const).map(field => [field, amendment[field] === NOT_RECORDED ? nr() : undefined]),
				)}</li>`,
		)}</ul></article>
		<h2 class="section-title">Decisions</h2>
		<article class="paper"><ul class="docs-list">${projection.decisions.map(
			decision => html`<li><span class="doc-id">${decision.number}</span><span>${decision.title === NOT_RECORDED ? decision.file : decision.title}</span><span class="doc-status">${decision.status === NOT_RECORDED ? undefined : decision.status}</span>${details([
				["title", decision.title === NOT_RECORDED ? nr() : undefined],
				["status", decision.status === NOT_RECORDED ? nr() : undefined],
			])}</li>`,
		)}</ul></article>
		<h2 class="section-title" id="glossary">Glossary</h2>
		<article class="paper glossary">
			<p class="faint">The plain words both surfaces use, and what each means. Each is shown on hover where it is used. The name in brackets is the one the log, the JSON and the decisions use.</p>
			${glossary().map(
				group => html`<h3>${group.title}</h3>${
					group.title === "What the log records"
						? html`<details><summary class="faint">Every event type the log records (${group.terms.length})</summary>${glossaryList(group.terms)}</details>`
						: glossaryList(group.terms)
				}`,
			)}
			<h3>Refusal and reason codes</h3>
			<details><summary class="faint">Every code an event records, by event type, in plain words</summary>
			${Object.entries(CODE_WORDS).map(([type, codes]) => html`<h4>${eventTerm(type).name} <span class="faint mono">${type}</span></h4><dl class="glossary-list">${Object.entries(codes).map(([code, words]) => html`<dt class="mono">${code}</dt><dd>${words}</dd>`)}</dl>`)}
			</details>
		</article>`;
	return layout(frame, "rules", "Rulebook", body, command(["rules"], undefined), false);
}

/** The Stop page, from the halt's projection; or, when the log or checkout can't be read, which of them and why, with the scope typed in. */
export function stopPage(frame: Frame, projection: HaltProjection | { readonly part: FaultPart; readonly unread: string }, token: string, result: HaltResult | undefined): Html {
	const known = "inForce" in projection ? projection : undefined;
	const body = html`
		<div class="room-title"><h1>Stop</h1><span class="sub">${known === undefined ? "what is in force can't be read" : known.inForce.length === 0 ? "no halt in force" : html`${lampWith("red")} halted: ${known.inForce.map(halt => scopeWords(halt.scope)).join(", ")}`}</span></div>
		${result === undefined ? undefined : haltBanner(result)}
		${known === undefined && "unread" in projection ? unreadBanner(projection.part, projection.unread) : undefined}
		<article class="paper sheet stop">
			<h2>Raise a halt</h2>
			<p class="faint">A halt is recorded in the event log, written to the halt file every gateway reads, and every container in its scope is killed. It is the same halt as <span class="mono">factctl halt</span>.</p>
			<form method="post" action="/stop">
				<input type="hidden" name="token" value="${token}">
				<label>scope${
					known === undefined
						? html`<input name="scope" required autocomplete="off" placeholder="factory, lane:<id> or repo:<owner>/<name>">`
						: html`<select name="scope">${known.scopes.map(scope => html`<option value="${scope}">${scopeWords(scope)}</option>`)}</select>`
				}</label>
				<label>reason<textarea name="reason" maxlength="500" placeholder="what you saw"></textarea></label>
				<label>--by, your handle on the approver roster<input name="by" required autocomplete="off" placeholder="@handle"></label>
				<button class="raise" type="submit">${lampMark("red")} Raise halt</button>
			</form>
			<h3>In force now</h3>
			${known === undefined ? html`<p>What is in force can't be read.</p>` : known.inForce.length === 0 ? html`<p class="faint">No halt is in force.</p>` : html`<ul>${known.inForce.map(halt => html`<li>${haltSentence(halt)}${details([["event", eventLink(halt.seq)]])}</li>`)}</ul>`}
			<h3>What it will stop</h3>
			${
				known === undefined
					? html`<p>What is running can't be read.</p>`
					: known.sessions.length === 0
						? html`<p class="faint">No session is running: none has a start without a recorded stop.</p>`
						: html`<p class="faint">Sessions with no stop recorded. A factory halt stops all of them; a lane or repository halt, those in its scope.</p><ul>${known.sessions.map(
								session => html`<li><a href="${href(roomPath("task", session.task), frame.at)}">${session.task}</a>${session.session === session.task ? undefined : " (its verifier)"}${session.lane === NOT_RECORDED ? undefined : ` · lane ${session.lane}`}${session.repo === NOT_RECORDED ? undefined : ` · repository ${session.repo}`} · started ${time(session.started)}${details([
									["sandbox", html`<span class="mono">${session.session}</span>`],
									["lane", session.lane === NOT_RECORDED ? nr() : undefined],
									["repository", session.repo === NOT_RECORDED ? nr() : undefined],
									["started at", eventLink(session.seq, session.task)],
								])}</li>`,
							)}</ul>`
			}
			<h3>Afterwards</h3>
			<p>Every session in the scope is stopped within 60 seconds (L-0005 §3). Its gateways and the model proxy refuse it, and no task in it can be recorded or launched. The halt holds until an approver lifts it.</p>
			<p class="note">This console does not lift a halt. An approver lifts one by replying <span class="mono">/lift</span> on its approvals issue, or, when GitHub can't be reached, with <span class="mono">bun src/halt/cli.ts lift &lt;scope&gt; --by @handle</span>.</p>
		</article>`;
	return layout(frame, "stop", "Stop", body, command(["halt", "status"], frame.at), false);
}

/** A room that reads the log, when there is no log yet. */
export function missingLogPage(frame: Frame, room: Room): Html {
	const body = html`
		<div class="room-title"><h1>${ROOM_TITLES[room]}</h1></div>
		<div class="empty">No event log yet: nothing has been recorded in the state directory, so this room has nothing to show. The <a href="/rules">Rulebook</a> reads only the checkout.</div>`;
	return layout(frame, room, ROOM_TITLES[room], body, command(room === "stop" ? ["halt", "status"] : [room], frame.at), false);
}

export function errorPage(frame: Frame, title: string, message: string): Html {
	return layout(frame, "home", title, html`<div class="room-title"><h1>${title}</h1></div><div class="empty">${message}</div>`, command(["home"], frame.at), false);
}

/** The factory's lamp as an icon: its shape and colour. */
export function faviconSvg(color: LampColor | undefined): string {
	const fill = { white: "none", green: "#3ecf8e", blue: "#4da3ff", amber: "#f2a93b", red: "#ff5a5f" }[color ?? "white"];
	const stroke = color === undefined || color === "white" ? ' stroke="#e8ecf1" stroke-width="3"' : "";
	const shape =
		color === "red"
			? `<rect x="5" y="5" width="22" height="22" rx="2" fill="${fill}"/>`
			: color === "blue"
				? `<path d="M16 3 29 16 16 29 3 16Z" fill="${fill}"/>`
				: color === "amber"
					? `<path d="M16 4 29 28H3Z" fill="${fill}"/>`
					: `<circle cx="16" cy="16" r="11" fill="${fill}"${stroke}/>`;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${shape}</svg>`;
}

function layout(frame: Frame, room: Room, title: string, body: Html, footer: string, refresh: boolean): Html {
	const flow = frame.flow;
	// A state that can't be read needs the approver (decision 0008 §1): blue, never idle (L-0003).
	const color: LampColor | undefined = flow?.lamp.color ?? (frame.fault === undefined ? undefined : "blue");
	const live = refresh && frame.at === undefined;
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${color === undefined ? "○ no event log" : `${SHAPES[color]} ${frame.fault === undefined ? LAMP_TERMS[color].name : "state not read"}`} · ${title} · straight-facts</title>
${live ? html`<meta http-equiv="refresh" content="${REFRESH_SECONDS}">` : undefined}
<link rel="icon" type="image/svg+xml" href="${href("/favicon.svg", frame.at)}">
<link rel="stylesheet" href="/console.css">
</head>
<body>
<header class="bar">
	<a class="brand" href="${href("/", frame.at)}">${color === undefined ? html`<span class="lamped">${lampMark("white")}</span>` : lampWith(color)} straight-facts</a>
	<nav class="tabs" aria-label="rooms">${TABS.map(([tab, path]) => html`<a href="${href(path, tab === "rules" ? undefined : frame.at)}"${tab === room ? html` aria-current="page"` : undefined}>${ROOM_TITLES[tab]}</a>`)}</nav>
	<div class="status">${statusLine(frame)}${live ? html`<span>refreshes every ${REFRESH_SECONDS} s</span>` : undefined}</div>
</header>
<main>${body}</main>
<footer class="cmd">Printed by <code>${footer}</code></footer>
</body>
</html>
`;
}

function statusLine(frame: Frame): Html {
	const flow = frame.flow;
	if (flow === undefined) return frame.fault === undefined ? html`<span class="pill">no event log</span>` : html`<span class="pill pill-fault">${lampMark("blue")} state not read</span>`;
	const { log } = flow;
	return html`
		${flow.needsYou === 0 ? undefined : html`<a class="pill pill-needs" href="${href("/", frame.at)}">${lampMark("blue")} ${headline(flow.needsYou)}</a>`}
		${flow.halts.length === 0 ? html`<span class="pill">No halt</span>` : html`<span class="pill pill-halted">${lampMark("red")} HALTED · ${flow.halts.map(halt => scopeWords(halt.scope)).join(", ")}</span>`}
		<span class="${log.at < log.head ? "replay" : ""}">${log.at < log.head ? html`replay · as of event ${log.at} of ${log.head} · <a href="/">live</a>` : `${log.at} events`}</span>
		${log.chain.ok ? html`<abbr class="chain-ok" title="${RECORD_INTACT.definition}">${RECORD_INTACT.name}</abbr>` : html`<abbr class="chain-broken" title="The event log's hash chain doesn't verify: an event was changed or removed. The Ledger says where.">Record broken at event ${log.chain.seq}</abbr>`}`;
}

function laneCard(frame: Frame, line: LaneLine, stations: readonly StationColumn[]): Html {
	const laneLink = html`<a class="lane-id" href="${href(roomPath("lane", line.id), frame.at)}">${line.id}</a>`;
	const money = html`<meter class="gauge mini" min="0" max="${line.budget.total.nanoUsd}" value="${line.budget.spent.nanoUsd}" title="recorded spend"></meter><span class="num" title="Recorded spend: what the model proxy recorded as spent">recorded spend ${usd(line.budget.spent.nanoUsd)} of ${usd(line.budget.total.nanoUsd)}</span>`;
	if (line.quiet) {
		return html`<article class="lane-folded">${lampWith(line.lamp.color)} ${laneLink} <span>${titleOf(line)}</span><span class="push">${money}</span></article>`;
	}
	// A hand run nothing followed after it submitted is on no station: nothing says where its pull request went.
	const off = line.tasks.filter(tag => tag.station === OFF_THE_LINE || tag.station === NOT_RECORDED || tag.after?.kind === "run by hand");
	return html`<article class="card lane">
		<header class="lane-head">${lampWith(line.lamp.color)} ${laneLink} <span class="lane-title">${titleOf(line)}</span>${line.priority === NOT_RECORDED ? undefined : html` <span class="chip">priority ${line.priority}</span>`}${line.status === NOT_RECORDED ? undefined : html` <span class="chip">${line.status}</span>`}
			<span class="push">${money}<span>${line.window === NOT_RECORDED ? "no wall-clock window" : `${line.window.daysLeft} days left`}</span></span></header>
		${laneStations(frame, line, stations)}
		${off.length > 0 ? html`<div class="offline"><span>on no station</span><div class="tags">${off.map(tag => taskTag(frame, tag, true))}</div></div>` : undefined}
		${laneFacts(line)}
		${reasons(line.lamp)}
	</article>`;
}

/** Tags that fit under one station on the rail; more and the stations' tags are laid out under the rail, in a grid. */
const TAGS_UNDER_A_STATION = 2;

function laneStations(frame: Frame, line: LaneLine, stations: readonly StationColumn[]): Html {
	const at = (column: StationColumn): readonly TaskTag[] => line.tasks.filter(tag => tag.station === column.station && tag.after?.kind !== "run by hand");
	const crowded = stations.some(column => at(column).length > TAGS_UNDER_A_STATION);
	const rail = html`<ol class="rail">${stations.map(column => {
		const tags = at(column);
		return html`<li class="station${column.recorded === "no" ? " hollow" : column.recorded === "partly" ? " partly" : ""}">
			<span class="node"></span><span class="station-name">${term(STATION_TERMS[column.station])}</span>
			${crowded && tags.length > 0 ? html`<span class="chip">${tags.length} ${tags.length === 1 ? "task" : "tasks"}</span>` : undefined}
			${column.recorded === "no" && tags.length === 0 ? html`<span class="dim">not recorded yet</span>` : column.recorded === "partly" ? html`<span class="dim">partly recorded</span>` : undefined}
			${!crowded && tags.length > 0 ? html`<div class="tags">${tags.map(tag => taskTag(frame, tag, false))}</div>` : undefined}
		</li>`;
	})}</ol>`;
	if (!crowded) return rail;
	return html`${rail}${stations.map(column => {
		const tags = at(column);
		return tags.length === 0 ? undefined : html`<section class="station-group"><h3 class="station-name">${STATION_TERMS[column.station].name} · ${tags.length}</h3><div class="tag-grid">${tags.map(tag => taskTag(frame, tag, false))}</div></section>`;
	})}`;
}

/** The five things L-0032 §1 names for a lane: what isn't recorded yet is in the fold, never shown as zero. */
function laneFacts(line: LaneLine): Html {
	return html`<dl class="facts">
		<div><dt>progress</dt><dd>${progressWords(line)}</dd></div>
		<div><dt>open decisions</dt><dd class="num">${line.openDecisions}</dd></div>
		<div><dt>tokens</dt><dd class="num">${count(line.budget.spent.tokens)} of ${count(line.budget.total.tokens)}</dd></div>
	</dl>
	${details(
		[
			["breaker", shown(line.breaker)],
			["recent defects", shown(line.recentDefects)],
		],
		"Not recorded yet: breaker state and recent defects",
	)}`;
}

function taskTag(frame: Frame, tag: TaskTag, withStation: boolean): Html {
	return html`<a class="tag paper" href="${href(roomPath("task", tag.id), frame.at)}">
		<span class="tag-head"><span class="tag-id">${tag.id}</span>${lampWith(tag.lamp.color)}</span>
		<span class="tag-title">${tag.title === NOT_RECORDED ? NEVER_RECORDED.name : tag.title}</span>
		${withStation ? html`<span class="tag-title">${where(tag)}</span>` : undefined}
	</a>`;
}

/**
 * Where a task is, on a tag or chip: its station's plain name, its definition on hover, and
 * what its state adds that the name doesn't already say.
 */
function where(tag: TaskTag): Html {
	const station = term(stationTerm(tag.station, tag.state, tag.after) ?? NEVER_RECORDED);
	const state = tag.state;
	if (state === NOT_RECORDED || tag.after !== null) return station;
	const detail =
		state.state === "held"
			? codeWords("task.held", state.code)
			: state.state === "closed" && state.outcome !== "merged"
				? codeWords("task.closed", state.reason)
				: state.state === "submitted" || state.state === "gating"
					? stateWords(state)
					: undefined;
	return detail === undefined ? station : html`${station} · ${detail}`;
}
/** In a replay, what replay doesn't move (decision 0005 §1): the checkout's files and main's history are as they are now. */
function checkoutNow(log: LogPosition): Html | undefined {
	return log.at < log.head ? html`<p class="dim replay-note">Replay: charters, decisions and main's history are as in the checkout now, not as of event ${log.at}.</p>` : undefined;
}

/** The lane's criteria counted by status, as a strip of stamps, and once for the lane that none is recorded as met. */
function progressStrip(line: LaneLine): Html {
	const { progress } = line;
	const part = (count: number, status: CriterionProgress["status"], kind: string): Fragment =>
		count === 0 ? undefined : html`<span class="tally ${kind}"><span class="tally-n">${count}</span> ${term(criterionTerm(line.closed, status))}</span>`;
	return html`<div class="progress-strip">
		${part(progress.built, "built", "status-built")}${part(progress.inProgress, "in progress", "status-progress")}${part(progress.notStarted, "not started", "status-none")}${part(progress.notRecorded, NOT_RECORDED, "status-none")}${line.closed === null ? undefined : part(progress.laneClosed, "lane closed", "status-none")}
		${metNote(line)}
	</div>`;
}

/** Met appears once per lane until a charter records one (decision 0008 §3). */
function metNote(line: LaneLine): Fragment {
	return line.criteria.length === 0 || line.closed !== null ? undefined : html`<span class="tally status-met">${term(CRITERION_TERMS.met)} is recorded by the approver closing the lane, once its criteria are shown met.</span>`;
}

/** A lane's progress in a few words: how many criteria, and where they stand. */
function progressWords(line: LaneLine): string {
	const { progress } = line;
	const total = `${line.criteria.length} ${line.criteria.length === 1 ? "criterion" : "criteria"}`;
	if (line.closed !== null) return `${total}; ${criterionTerm(line.closed, "lane closed").name.toLowerCase()}`;
	const parts = [
		[progress.built, "built"],
		[progress.inProgress, "in progress"],
		[progress.notStarted, "not started"],
		[progress.notRecorded, "not known"],
	] as const;
	const counted = parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
	return counted.length === 0 ? total : `${total}: ${counted.join(", ")}`;
}

/** One criterion: its number, title and status, and the evidence under it. On the Lane page, its whole text as well. */
function criterionBlock(frame: Frame, line: LaneLine, criterion: CriterionProgress, whole: boolean): Html {
	const status = criterion.status;
	const shownPrs = criterion.pullRequests.slice(0, PULL_REQUESTS_SHOWN);
	const morePrs = criterion.pullRequests.slice(PULL_REQUESTS_SHOWN);
	const prItem = (pr: CriterionProgress["pullRequests"][number]): Html =>
		html`<li title="linked by: ${pr.via.join(", ")}"><span class="pr-n">#${pr.number}</span><span class="pr-title">${pr.title}</span><span class="pr-date">${pr.date.slice(0, 10)}</span></li>`;
	const empty = criterion.decisions.length === 0 && criterion.pullRequests.length === 0 && criterion.tasks.length === 0;
	return html`<li class="vcriterion ${status === NOT_RECORDED ? "status-none" : (STATUS_CLASS[status] ?? "")}">
		<div class="vc-head">
			<span class="vc-n">${criterion.number}</span>
			<span class="vc-title">${whole ? html`<span class="md">${markdown(criterion.text)}</span>` : criterion.title}</span>
			<span class="vc-stamps"><span class="stamp ${status === NOT_RECORDED ? "stamp-dashed" : (STATUS_CLASS[status] ?? "")}">${term(criterionTerm(line.closed, status))}</span></span>
		</div>
		${
			empty
				? html`<p class="evidence-none">Nothing yet.</p>`
				: html`<div class="evidence-list">
			${criterion.decisions.map(decisionLine)}
			${criterion.pullRequests.length === 0 ? undefined : html`<div class="ev"><span class="ev-label">merged</span><ul class="pr-list">${shownPrs.map(prItem)}</ul>${morePrs.length === 0 ? undefined : html`<details class="more"><summary>and ${morePrs.length} more</summary><ul class="pr-list">${morePrs.map(prItem)}</ul></details>`}</div>`}
			${criterion.tasks.length === 0 ? undefined : html`<div class="ev"><span class="ev-label">tasks</span><div class="works">${criterion.tasks.map(tag => workChip(frame, tag))}</div></div>`}
		</div>`
		}
		${criterion.problems.length === 0 ? undefined : details([["its citations", html`<ul class="raw-list">${criterion.problems.map(problem => html`<li>${problem}</li>`)}</ul>`]], "A citation of it doesn't resolve")}
	</li>`;
}

/** A decision a criterion names, with a pip for each step of its build order: filled once a merged pull request builds it. */
function decisionLine(decision: DecisionProgress): Html {
	const steps = decision.steps;
	return html`<div class="ev"><span class="ev-label">decision ${decision.decision}</span><div class="decision">
		<span class="decision-title">${decision.title === NOT_RECORDED ? undefined : decision.title}${decision.cited === "every step" ? undefined : html` · cites ${decision.cited.length === 1 ? "step" : "steps"} ${decision.cited.join(", ")}`}</span>
		${
			steps === NOT_RECORDED
				? html`<span class="faint">Its build order isn't in the checkout, so no step of it counts as built.</span>`
				: html`<ol class="steps">${steps.map(
						step => html`<li class="step${step.built ? " built" : ""}" title="${step.title === NOT_RECORDED ? "not in its build order" : step.title}"><span class="pip" aria-hidden="true"></span><span class="step-n">step ${step.step}</span><span class="step-by">${step.title === NOT_RECORDED ? "not in its build order" : step.built ? step.builtBy.map(by => `#${by.number}${by.step === String(step.step) ? "" : ` (${by.step})`}${by.carries === undefined ? "" : `, carrying #${by.carries}`}`).join(" ") : "not built"}</span></li>`,
					)}</ol>`
		}
	</div></div>`;
}

/** A task linked to a criterion, as one line on paper: its lamp, id, station and state, and its verdicts. */
function workChip(frame: Frame, tag: TaskTag): Html {
	return html`<a class="work" href="${href(roomPath("task", tag.id), frame.at)}">
		${lampWith(tag.lamp.color)}<span class="work-id">${tag.id}</span><span class="work-at">${where(tag)}</span>
		${tag.verdicts.map(verdict => html`<span class="verdict-chip verdict-${verdict.outcome === NOT_RECORDED ? "none" : verdict.outcome}">verdict ${verdict.verification}: ${verdict.outcome === NOT_RECORDED ? "no outcome recorded" : codeWords("verification.verdict", verdict.outcome)}</span>`)}
		${tag.pullRequest === NOT_RECORDED ? undefined : html`<span class="work-pr">${pullRequestText(tag.pullRequest)}</span>`}
	</a>`;
}

function verdictStamp(value: string): Html {
	return html`<span class="stamp verdict-${value}">${codeWords("verification.verdict", value)}</span>`;
}

/** A doer session: a sentence on what it was for, how long it ran, what it spent and how it ended; its sandbox and events folded. */
function sessionCard(taskId: string, session: SessionView): Html {
	const allowed = session.minutes;
	const purpose = session.purpose === NOT_RECORDED ? undefined : ({ work: "to do the work", rework: "to rework it", conflict: "to resolve a conflict with main", retry: "to retry" } as Record<string, string>)[session.purpose];
	return html`<article class="card session">
		<div class="session-head"><span class="session-n">${session.number === NOT_RECORDED ? "A session" : `Session ${session.number}`}</span>${purpose === undefined ? undefined : html`<span class="chip">${purpose}</span>`}<span class="dim">started ${time(session.started)}</span></div>
		<div class="gauge-line"><span>time in its sandbox</span><span class="num">${(session.elapsedMs / 60_000).toFixed(1)} min${allowed === NOT_RECORDED ? "" : ` of ${allowed} allowed`}</span></div>
		${allowed === NOT_RECORDED ? undefined : html`<meter class="gauge" min="0" max="${allowed * 60_000}" value="${session.elapsedMs}"></meter>`}
		<div class="gauge-line"><span>recorded spend</span><span class="num">${amount(session.spent)}</span></div>
		<p>${session.ended === NOT_RECORDED ? (session.stop === NOT_RECORDED ? "No end is recorded yet." : "Its sandbox stopped; no end of the session is recorded.") : html`Ended: ${codeWords("task.session_ended", session.ended.reason)}.`}</p>
		${details([
			["started at", eventLink(session.seq, taskId)],
			["purpose", session.purpose === NOT_RECORDED ? nr() : html`<span class="mono">${session.purpose}</span>`],
			["model", shown(session.model)],
			["sandbox", session.sandbox === NOT_RECORDED ? html`start ${nr()}` : session.stop === NOT_RECORDED ? html`stop ${nr()}` : html`stopped: ${shown(session.stop.reason)}, exit code ${shown(session.stop.exitCode)} · ${eventLink(session.stop.seq, taskId)}`],
			["ended", session.ended === NOT_RECORDED ? nr() : html`${shown(session.ended.reason)}${session.ended.minutes === NOT_RECORDED ? "" : `, ${session.ended.minutes.toFixed(1)} min used`} · ${eventLink(session.ended.seq, taskId)}`],
		])}
	</article>`;
}

/** A verification: a sentence on its verdict, its spend against its cap, its runs and refusals; its session, commit and events folded. */
function verificationCard(taskId: string, verification: VerificationView): Html {
	const verdict = verification.verdict;
	const session = verification.session === NOT_RECORDED ? taskId : verification.session;
	const met = verdict === NOT_RECORDED ? 0 : verdict.criteria.filter(value => value === "met").length;
	return html`<article class="card verification">
		<div class="session-head"><span class="session-n">Verification ${verification.number}</span><span class="dim">started ${time(verification.ts)}</span></div>
		<p>${verdict === NOT_RECORDED ? "No verdict yet." : html`Verdict: ${verdict.outcome === NOT_RECORDED ? "no outcome recorded" : codeWords("verification.verdict", verdict.outcome)}, ${met} of ${verdict.criteria.length} criteria met.`} ${verdict === NOT_RECORDED ? undefined : verdict.criteria.map((value, index) => html`<span class="crit-pip verdict-${value}" title="criterion ${index + 1}: ${codeWords("verification.verdict", value)}">${index + 1}</span>`)}</p>
		${verification.budget === NOT_RECORDED ? undefined : html`<div class="gauge-line"><span>recorded spend against its cap</span><span class="num">${usd(verification.budget.spent.nanoUsd)} of ${usd(verification.budget.total.nanoUsd)}</span></div><meter class="gauge" min="0" max="${verification.budget.total.nanoUsd}" value="${verification.budget.spent.nanoUsd}"></meter>`}
		<div class="gauge-line"><span>commands it ran</span><span>${
			verification.runs.length === 0
				? "none"
				: verification.runs.map(run => html`<span class="chip">run ${shown(run.run)}: ${run.timedOut ? "timed out" : run.exitCode === 0 ? "succeeded" : run.exitCode === null ? "stopped" : html`failed, exit code ${shown(run.exitCode)}`}${run.wallMs === NOT_RECORDED ? "" : ` · ${(run.wallMs / 1000).toFixed(0)} s`}</span> `)
		}</span></div>
		${verification.refusals.length === 0 ? undefined : html`<ul class="reasons">${verification.refusals.map(refusal => html`<li>${lampMark("amber")}<span>${refusal.type === "verification.verdict_refused" ? "A verdict it gave was refused" : "A command it asked to run was refused"}: ${codeWords(refusal.type, refusal.code)}.</span>${details([["as recorded", html`<span class="mono">${refusal.type}: ${refusal.code}</span>`], ["event", eventLink(refusal.seq, taskId)]])}</li>`)}</ul>`}
		${verdict === NOT_RECORDED || verdict.gates.length === 0 ? undefined : html`<div class="gauge-line"><span>manual checks</span><span>${verdict.gates.map(gate => html`<span class="chip">${gate.gate}: ${codeWords("verification.verdict", gate.value)}</span> `)}</span></div>`}
		<p>${verification.ended === NOT_RECORDED ? "It has not ended yet." : html`Ended: ${codeWords("verification.ended", verification.ended.reason)}${verification.ended.minutes === NOT_RECORDED ? "" : `, after ${verification.ended.minutes.toFixed(1)} min`}.`}</p>
		${details([
			["verifier session", html`<span class="mono">${session}</span>; its runs are <span class="mono">${session}--r&lt;m&gt;</span>`],
			["commit judged", shown(verification.head, head => html`<span class="mono">${head.slice(0, 12)}</span>`)],
			["model", shown(verification.model)],
			["cap", verification.budget === NOT_RECORDED ? nr() : undefined],
			["started at", eventLink(verification.seq, taskId)],
			["runs", verification.runs.length === 0 ? undefined : html`${verification.runs.map(run => html`<a href="${href("/ledger", run.seq, { task: taskId })}">run ${shown(run.run)}, event ${run.seq}</a> `)}`],
			["verdict", verdict === NOT_RECORDED ? nr() : html`<span class="mono">${shown(verdict.outcome)}</span> · ${eventLink(verdict.seq, taskId)}`],
			["ended", verification.ended === NOT_RECORDED ? nr() : html`<span class="mono">${shown(verification.ended.reason)}</span> · ${eventLink(verification.ended.seq, taskId)}`],
		])}
	</article>`;
}

/** One thing that needs the approver: its sentence first, then what answers it, the raw facts folded. */
function needsCard(frame: Frame, item: NeedsYouItem): Html {
	const lead = needsYouSentence(item);
	switch (item.kind) {
		case "approval":
			return approvalCard(frame, item, lead);
		case "interruption":
			return interruptionCard(frame, item, lead);
		case "review":
			return html`<article class="paper slip">
				<h3>${lead}</h3>
				<p><a href="${href(roomPath("task", item.task), frame.at)}">${item.title === NOT_RECORDED ? item.task : item.title}</a> <span class="faint">${item.task}${item.lane === NOT_RECORDED ? "" : ` · ${item.lane}`}</span></p>
				<div class="slip-foot"><span>${item.met === NOT_RECORDED ? "No verdict is recorded." : `${item.met.met} of ${item.met.of} criteria met`}</span><span>${item.budget === NOT_RECORDED ? "Its budget is not known." : `recorded spend ${usd(item.budget.spent.nanoUsd)} of ${usd(item.budget.total.nanoUsd)}`}</span><span>verified ${time(item.ts)}</span></div>
				${details([
					["verified at", eventLink(item.seq, item.task)],
					["criteria met", item.met === NOT_RECORDED ? nr() : undefined],
					["budget", item.budget === NOT_RECORDED ? nr() : undefined],
				])}
			</article>`;
		case "halt":
			return html`<article class="paper slip slip-red">
				<h3>${lead}</h3>
				<p class="faint">Raised by ${item.by}${item.reason === "" ? "." : html`: “${item.reason}”`} The <a href="${href("/stop", frame.at)}">Stop page</a> shows what it stopped.</p>
				${details([["as recorded", html`<span class="mono">${item.scope}</span>`], ["raised at", eventLink(item.seq)]])}
			</article>`;
		case "held":
			return html`<article class="paper slip">
				<h3>${lead}</h3>
				<p><a href="${href(roomPath("task", item.task), frame.at)}">${item.title === NOT_RECORDED ? item.task : item.title}</a> <span class="faint">held ${time(item.ts)}</span></p>
				${details([["as recorded", html`<span class="mono">task.held: ${item.code}</span>`], ["held at", eventLink(item.seq, item.task)]])}
			</article>`;
		case "lane_built":
			return html`<article class="paper slip">
				<h3>${lead}</h3>
				<p><a href="${href(roomPath("lane", item.lane), frame.at)}">Its criteria, and the work behind each</a>. Closing it is setting <code>status: closed</code> in its charter.</p>
			</article>`;
		case "budget_spent":
			return html`<article class="paper slip slip-red">
				<h3>${lead}</h3>
				<p class="faint">Recorded spend ${usd(item.budget.spent.nanoUsd)} of ${usd(item.budget.total.nanoUsd)}; ${count(item.budget.spent.tokens)} of ${count(item.budget.total.tokens)} tokens. Only an approver can raise a budget.</p>
				${item.scope === "factory" ? undefined : html`<p><a href="${href(roomPath("lane", item.scope.slice("lane:".length)), frame.at)}">The lane's page</a></p>`}
			</article>`;
		case "window":
			return html`<article class="paper slip slip-red">
				<h3>${lead}</h3>
				${details([["window", item.window === NOT_RECORDED ? nr() : `${item.window.start} to ${item.window.closes}, ${item.window.weeks} weeks`], ["scope", html`<span class="mono">${item.scope}</span>`]])}
			</article>`;
		case "chain_broken":
			return html`<article class="paper slip slip-red">
				<h3>${lead}</h3>
				<p>The <a href="${href("/ledger", item.seq)}">Ledger</a> shows the log up to that event.</p>
				${details([["as recorded", item.reason]])}
			</article>`;
	}
}

function approvalCard(frame: Frame, slip: ApprovalSlip, lead: string): Html {
	return html`<article class="paper slip">
		<h3>${lead}</h3>
		<p class="faint">Asked for <a href="${href(roomPath("task", slip.task), frame.at)}">${slip.task}</a> in ${slip.lane}, ${time(slip.ts)}.</p>
		<p>The request's own text, its decision, options, recommendation and evidence, is on ${issueText(slip.issue)}, not in the log.</p>
		<div class="label">reply on the issue</div>${slip.replies.map(reply => html`<code class="reply">${reply}</code>`)}
		<div class="slip-foot"><span>${issueText(slip.issue)}</span><span>no expiry until granted</span>${slip.cites.length > 0 ? html`<span>it cites ${slip.cites.length} earlier refused ${slip.cites.length === 1 ? "request" : "requests"}</span>` : undefined}</div>
		${details([
			["request", html`<span class="mono">${slip.request}</span>`],
			["asked at", eventLink(slip.seq, slip.task)],
			["decision, options, recommendation, evidence", shown(slip.decision)],
			["cites", slip.cites.length === 0 ? undefined : html`<span class="mono">${slip.cites.join(", ")}</span>`],
		])}
	</article>`;
}

/** An interruption as a slip: its decision, options and recommendation, and for a budget hold the tasks it holds. */
function interruptionCard(frame: Frame, slip: InterruptionSlip, lead: string): Html {
	return html`<article class="paper slip">
		<h3>${lead}</h3>
		<p class="faint">${slip.decision === NOT_RECORDED || slip.decision === lead ? sentenceCase(codeWords("interruption.pending", slip.category)) : slip.decision}. Raised ${time(slip.ts)}.</p>
		${slip.held.length === 0 ? undefined : html`<div class="label">held</div><ul>${slip.held.map(task => html`<li><a href="${href(roomPath("task", task.task), frame.at)}">${task.task}</a>${task.title === NOT_RECORDED ? undefined : html` ${task.title}`} <span class="faint">since ${time(task.ts)}</span></li>`)}</ul>`}
		<div class="label">options</div>${slip.options === NOT_RECORDED ? html`<p>None are recorded.</p>` : html`<ol>${slip.options.map(option => html`<li>${option}</li>`)}</ol>`}
		<div class="label">recommendation</div><div>${slip.recommendation === NOT_RECORDED ? "None is recorded." : slip.recommendation}</div>
		<div class="label">reply</div><div>Nothing reads a reply to an interruption yet.</div>
		<div class="slip-foot"><span>${slip.issue === NOT_RECORDED ? "not yet on an approvals issue" : issueText(slip.issue)}</span></div>
		${details([
			["evidence", slip.evidence === NOT_RECORDED ? nr() : html`<pre class="evidence">${evidenceText(slip.evidence)}</pre>`],
			["category", html`<span class="mono">${shown(slip.category)}</span>`],
			["reference", html`<span class="mono">${shown(slip.reference)}</span>`],
			["decision", slip.decision === NOT_RECORDED ? nr() : undefined],
			["options", slip.options === NOT_RECORDED ? nr() : undefined],
			["recommendation", slip.recommendation === NOT_RECORDED ? nr() : undefined],
			["issue", slip.issue === NOT_RECORDED ? nr() : undefined],
			["reply", shown(slip.replies)],
			["expires", shown(slip.expires)],
			["raised at", eventLink(slip.seq)],
			["each hold", slip.held.length === 0 ? undefined : html`${slip.held.map(task => html`${task.task}: ${eventLink(task.seq, task.task)} `)}`],
		])}
	</article>`;
}

/** An open lane as one row of Home: criteria built of the total with a bar, those still open, spend and days left. */
function laneRow(frame: Frame, row: LaneRow): Html {
	return html`<article class="card lane-row">
		<div class="lane-row-head">${lampWith(row.lamp.color)} <a class="lane-row-title" href="${href(roomPath("lane", row.id), frame.at)}">${row.title === NOT_RECORDED ? row.id : row.title}</a> <span class="mono dim">${row.id}</span>
			<span class="push"><span class="num">${term({ name: "recorded spend", definition: "What the model proxy recorded as spent; spend made outside it is not counted." })} ${usd(row.budget.spent.nanoUsd)} of ${usd(row.budget.total.nanoUsd)}</span><span>${row.window === NOT_RECORDED ? "no wall-clock window" : `${row.window.daysLeft} days left`}</span></span></div>
		<div class="lane-row-progress"><meter class="gauge mini" min="0" max="${Math.max(row.criteria, 1)}" value="${row.built}" title="criteria built"></meter><span>${row.built} of ${row.criteria} criteria ${term({ ...CRITERION_TERMS.built, name: "built" })}</span></div>
		${firstReasonLine(row.lamp)}
		${row.open.length === 0 ? undefined : html`<p class="dim lane-row-open">Still open: ${row.open.map((criterion, index) => html`${index === 0 ? undefined : " · "}${criterion.number}. ${new Html(inline(criterion.title))}`)}</p>`}
	</article>`;
}

function ledgerRow(frame: Frame, event: LoggedEvent): Html {
	const name = eventTerm(event.type);
	const owner = event.task === null ? undefined : taskOf(event.task);
	return html`<tr>
		<td class="num">${event.seq}</td>
		<td>${time(event.ts)}</td>
		<td><abbr class="type ${family(event.type)}" title="${name.definition}">${name.name}</abbr></td>
		<td class="said">${eventSentence(event)}</td>
		<td>${owner === undefined ? "–" : html`<a href="${href(roomPath("task", owner), frame.at)}">${owner}</a>${owner === event.task ? undefined : html` <span class="dim">(its verifier)</span>`}`}</td>
		<td>${details([
			["type", html`<a class="mono" href="${href("/ledger", frame.at, { type: event.type })}">${event.type}</a>`],
			["actor", event.actor],
			["lane", event.lane === null ? undefined : html`<a href="${href("/ledger", frame.at, { lane: event.lane })}">${event.lane}</a>`],
			["task", event.task === null ? undefined : html`<a class="mono" href="${href("/ledger", frame.at, { task: event.task })}">${event.task}</a>`],
			["payload", html`<code class="payload">${JSON.stringify(event.payload)}</code>`],
		])}</td>
	</tr>`;
}

function chainBanner(projection: LedgerProjection): Html {
	const { log } = projection;
	return log.chain.ok
		? html`<div class="banner banner-ok"><span class="chain-ok">✓</span> The record is intact: ${log.chain.count} events, each chained by its hash to the one before, so none was changed or removed.${log.at < log.head ? ` Showing the log as of event ${log.at} of ${log.head}.` : ""}</div>`
		: html`<div class="banner banner-bad">${lampMark("red")} The record is broken at event ${log.chain.seq}: its hash chain doesn't verify (${log.chain.reason}).</div>`;
}

function supervisionCard(supervision: Supervision): Html {
	return html`<div class="stack">
		<div>${
			supervision.inForce
				? html`<strong>${term({ name: "Supervision", definition: "Until the five laws L-0037 names are enforced, every merge needs the approver." })} is in force:</strong> every merge needs the approver, until the five laws it waits on are enforced.`
				: html`<strong>${term({ name: "Supervision", definition: "Until the five laws L-0037 names are enforced, every merge needs the approver." })} is lifted:</strong> the five laws it waited on are enforced (L-0037 §2). Every merge still needs the approver (L-0039).`
		}</div>
		${details([["the five laws", html`<div class="chips">${supervision.laws.map(law => html`<span class="chip">${law.id} ${law.enforcement === NOT_RECORDED ? nr() : law.enforcement.map(value => enforcementBadge(value))}</span>`)}</div>`]], "Which laws, and how each is enforced")}
	</div>`;
}

function enforcementBadge(value: string): Html {
	const known = ENFORCEMENT_TERMS[value];
	return html`<abbr class="badge panel-badge badge-${value}" title="${known === undefined ? "An enforcement word laws/README.md doesn't define: nothing counts it as enforced." : known.definition}">${known === undefined ? value : known.name}</abbr>`;
}

function glossaryList(terms: readonly (Term & { readonly internal?: string })[]): Html {
	return html`<dl class="glossary-list">${terms.map(entry => html`<dt>${entry.name}${entry.internal === undefined ? undefined : html` <span class="faint mono">(${entry.internal})</span>`}</dt><dd>${entry.definition}</dd>`)}</dl>`;
}

function gauges(budget: BudgetGauge): Html {
	return html`<div class="gauge-line"><span>${term({ name: "recorded spend", definition: "What the model proxy recorded as spent; spend made outside it is not counted." })}</span><span class="num">${usd(budget.spent.nanoUsd)} of ${usd(budget.total.nanoUsd)}</span></div>
		<meter class="gauge" min="0" max="${budget.total.nanoUsd}" value="${budget.spent.nanoUsd}"></meter>
		<div class="gauge-line dim"><span></span><span class="num">${usd(budget.remaining.nanoUsd)} left</span></div>
		<div class="gauge-line"><span>recorded tokens</span><span class="num">${count(budget.spent.tokens)} of ${count(budget.total.tokens)}</span></div>
		<meter class="gauge" min="0" max="${budget.total.tokens}" value="${budget.spent.tokens}"></meter>
		<div class="gauge-line dim"><span></span><span class="num">${count(budget.remaining.tokens)} left</span></div>`;
}

function windowCard(window: Recorded<WindowGauge>): Html {
	if (window === NOT_RECORDED) return html`<p>No wall-clock window is given, so every task is refused.</p>${details([["window", nr()]])}`;
	return html`<div><span class="big">${window.daysLeft}</span> <span class="dim">days left</span></div>
		<p class="dim">${window.start} to ${window.closes} · ${window.weeks} weeks · ${window.open ? "open" : "closed"}</p>`;
}

/** A lamp's reasons, each a sentence with the raw fact and its event folded under it. */
function reasons(lamp: Lamp): Fragment {
	if (lamp.reasons.length === 0) return undefined;
	return html`<ul class="reasons">${lamp.reasons.map(
		reason =>
			html`<li>${lampMark(reason.color)}<span>${reason.text}${details([
				["as recorded", reason.fact === undefined ? undefined : html`<span class="mono">${reason.fact}</span>`],
				["event", reason.seq === undefined ? undefined : eventLink(reason.seq)],
			])}</span></li>`,
	)}</ul>`;
}

function haltSentence(halt: HaltInForce): Html {
	return html`A halt of ${scopeWords(halt.scope)} is in force, raised by ${halt.by} ${time(halt.ts)}${halt.reason === "" ? "." : html`: “${halt.reason}”`}`;
}

function lampMark(color: LampColor): Html {
	return html`<span class="lamp lamp-${color}" aria-hidden="true"></span>`;
}

function lampWith(color: LampColor): Html {
	const lamp = LAMP_TERMS[color];
	return html`<span class="lamped">${lampMark(color)}<abbr class="lamp-word word-${color}" title="${lamp.definition}">${lamp.name}</abbr></span>`;
}

/** A plain term, with its definition on hover. */
function term(entry: Term): Html {
	return html`<abbr class="term" title="${entry.definition}">${entry.name}</abbr>`;
}

/**
 * The raw facts behind an item, folded (decision 0008 §3): event links, hashes, codes, and what
 * is not recorded. Rows with no value are left out, and with none left there is no fold.
 */
function details(rows: readonly (readonly [string, Fragment])[], summary = "Details"): Fragment {
	const given = rows.filter(([, value]) => value !== undefined);
	if (given.length === 0) return undefined;
	return html`<details class="raw"><summary>${summary}</summary><dl class="raw-facts">${given.map(([label, value]) => html`<dt>${label}</dt><dd>${value}</dd>`)}</dl></details>`;
}

function nr(): Html {
	return html`<abbr class="nr" title="Nothing in the log or the checkout records it yet: never zero, and never a guess.">${NOT_RECORDED}</abbr>`;
}

function shown<T>(value: Recorded<T>, show: (value: T) => Fragment = value => String(value)): Fragment {
	return value === NOT_RECORDED ? nr() : show(value);
}

/** A lane's title, or its id where the charter gives none. */
function titleOf(line: LaneLine): string {
	return line.title === NOT_RECORDED ? line.id : line.title;
}

/** A light's first reason of its colour as one line, as the Flow shows a lane's; nothing for an idle light. */
function firstReasonLine(lamp: Lamp): Fragment {
	if (lamp.color === "white") return undefined;
	const reason = lamp.reasons.find(candidate => candidate.color === lamp.color);
	return reason === undefined ? undefined : html`<p class="lane-row-reason">${lampMark(reason.color)} ${reason.text}</p>`;
}

function stationChip(station: Recorded<string>, state: Recorded<TaskState>, after: TaskAfter = null): Html {
	const entry = stationTerm(station as Recorded<typeof OFF_THE_LINE>, state, after) ?? NEVER_RECORDED;
	return html`<span class="chip">${term(entry)}</span>`;
}

/** A pull request as the page names it: its number, with no address (lane-0003 criterion 5). */
function pullRequestText(url: string): string {
	return PULL_REQUEST_NUMBER.test(url) ? pullRequestWords(url) : url;
}

/** An approvals issue as the page names it: its number in the approvals repository, with no address. */
function issueText(issue: number): string {
	return `approvals issue #${issue}`;
}

/**
 * The reason that lights the lamp, the first of its colour, on one line, its raw fact and event folded.
 * Blue's one reason is that something needs the approver, which the banner linking to Home says.
 */
function firstReason(lamp: Lamp): Fragment {
	if (lamp.color === "white" || lamp.color === "green" || lamp.color === "blue") return undefined;
	const reason = lamp.reasons.find(candidate => candidate.color === lamp.color);
	if (reason === undefined) return undefined;
	return html`<div class="banner reason-line">${lampMark(reason.color)}<span>${reason.text}</span>${details([
		["as recorded", reason.fact === undefined ? undefined : html`<span class="mono">${reason.fact}</span>`],
		["event", reason.seq === undefined ? undefined : eventLink(reason.seq)],
	])}</div>`;
}

function haltBanner(result: HaltResult): Html {
	if (result.kind === "refused") return html`<div class="banner banner-bad">No halt raised: ${result.message}</div>`;
	if (result.kind === "unknown") return html`<div class="banner banner-bad">Whether a halt was recorded is not known: ${result.message}. <span class="mono">bun src/factctl/factctl.ts halt status</span> says what is in force.</div>`;
	const payload = isRecord(result.event.payload) ? result.event.payload : {};
	const scope = typeof payload.scope === "string" ? payload.scope : "";
	const raised = html`Halt raised on ${scopeWords(scope)} by ${result.event.actor}, ${time(result.event.ts)}, and recorded (event ${result.event.seq}).`;
	if (result.kind === "partial") return html`<div class="banner banner-bad">${lampWith("red")} ${raised} But it did not finish: ${result.message}</div>`;
	return result.inForce
		? html`<div class="banner banner-ok">${lampWith("red")} ${raised} It is in force: see "In force now".</div>`
		: html`<div class="banner">${raised} It has since been lifted.</div>`;
}

/** Which part can't be read, and what that means for raising a halt. */
function unreadBanner(part: FaultPart, reason: string): Html {
	return part === "checkout"
		? html`<div class="banner banner-bad">The checkout can't be read (${reason}). Raising a halt needs only the approver roster, <span class="mono">APPROVERS.md</span>, and the event log, so it still works while those can be read.</div>`
		: html`<div class="banner banner-bad">The event log can't be read (${reason}). A halt is recorded in that log, so one may not be recordable until it can be written again; if a halt is refused, this page says why. Then raise it here or with <span class="mono">bun src/halt/cli.ts</span>.</div>`;
}

/** A link to an event in the Ledger, as of that event; with a task, filtered to it. */
function eventLink(seq: number, taskId?: string): Html {
	return html`<a href="${href("/ledger", seq, taskId === undefined ? {} : { task: taskId })}">event ${seq}</a>`;
}

/** The family an event type belongs to, for its colour in the ledger. */
function family(type: string): string {
	return `family-${type.split(".")[0] ?? ""}`;
}

function evidenceText(evidence: JsonValue): string {
	return typeof evidence === "string" ? evidence : JSON.stringify(evidence, null, 2);
}

function amount(value: Amount): string {
	return `${usd(value.nanoUsd)} · ${count(value.tokens)} tokens`;
}

function usd(nanoUsd: number): string {
	return `${nanoUsd < 0 ? "-" : ""}$${(Math.abs(nanoUsd) / 1_000_000_000).toFixed(2)}`;
}

function count(value: number): string {
	return value.toLocaleString("en-US");
}

/** A time in this machine's time zone. */
function time(iso: string): string {
	return localTime(iso);
}

/** A path on this console, with the replay position and any other query given. */
function href(path: string, at: number | undefined, query: Readonly<Record<string, string | number | undefined>> = {}): string {
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(query)) if (value !== undefined) params.set(name, String(value));
	if (at !== undefined) params.set("at", String(at));
	const search = params.toString();
	return `${path}${search === "" ? "" : `?${search}`}`;
}

/** The path of a lane's or a task's page, its id encoded as one segment, slashes included. */
function roomPath(room: "lane" | "task", id: string): string {
	return `/${room}/${encodeURIComponent(id)}`;
}

/** The `factctl` command that prints the room. */
function command(args: readonly string[], at: number | undefined): string {
	const quoted = args.map(arg => (/^[\w.:@/-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`));
	return [FACTCTL, ...quoted, ...(at === undefined ? [] : ["--at", String(at)])].join(" ");
}
