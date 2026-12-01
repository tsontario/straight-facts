import { isRecord } from "../util/guards";
import type { JsonValue } from "../event-log/canonical-json";
import type { LoggedEvent } from "../event-log/event-log";
import type { Amount } from "../model-proxy/policy";
import type { TaskState } from "../orchestrator/state";
import {
	LAMP_WORDS,
	criterionStatusWords,
	laneClosedWords,
	NOT_RECORDED,
	OFF_THE_LINE,
	type BudgetGauge,
	type CriterionProgress,
	type DecisionProgress,
	type DecisionSlip,
	type DeskProjection,
	type FlowProjection,
	type HaltInForce,
	type HaltProjection,
	type Lamp,
	type LampColor,
	type LaneLine,
	type LaneProjection,
	type LedgerProjection,
	type LogPosition,
	type Recorded,
	type RulesProjection,
	type SessionView,
	type StationColumn,
	type Supervision,
	type TaskProjection,
	type TaskTag,
	type VerificationView,
	type VisionProjection,
	type WindowGauge,
} from "../read-model/types";
import { html, type Fragment, type Html } from "./html";
import { markdown } from "./markdown";

/**
 * The console's pages (decision 0005 §4, and the design brief): each draws one projection
 * of the read model and computes no figure of its own. Pages are rendered here, on the
 * server, and carry no script. Every value from the log or the checkout goes through
 * `html`, which escapes it, or `markdown`, which escapes all but its own few tags.
 */

export type Room = "vision" | "flow" | "lane" | "task" | "desk" | "ledger" | "rules" | "stop";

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
const ROOM_TITLES: Readonly<Record<Room, string>> = { vision: "Vision", flow: "Flow", lane: "Lane", task: "Task", desk: "Desk", ledger: "Ledger", rules: "Rulebook", stop: "Stop" };
const TABS: readonly [Room, string][] = [
	["vision", "/"],
	["flow", "/flow"],
	["desk", "/desk"],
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
/** A verdict's value for a criterion or a gate, as its stamp says it. */
const VERDICT_WORDS: Readonly<Record<string, string>> = { met: "met", not_met: "not met", not_checkable: "not checkable", passed: "passed", failed: "failed" };

/** The home: each lane by what its charter asks, each criterion with the work linked to it. */
export function visionPage(frame: Frame, vision: VisionProjection): Html {
	const history = vision.history;
	const open = vision.lanes.filter(line => line.status !== "closed");
	const closed = vision.lanes.filter(line => line.status === "closed");
	const body = html`
		<div class="room-title"><h1>Vision</h1><span class="sub">each lane by what its charter asks</span><span class="sub">as of ${time(vision.asOf)}</span></div>
		<p class="lede">A criterion is <strong>in progress</strong> once work is linked to it: a merged pull request whose <code>Serves:</code> line names it, or that builds a decision step it cites, or a task whose record serves it. A criterion cites steps in a sentence such as <code>Built by [decision 0007](…) steps 1 and 2.</code>, or a whole decision by linking it. It is <strong>built</strong> once every step it cites is merged. Neither surface says <strong>met</strong>: the approver attests that (L-0008 §4).</p>
		<p class="dim history">${history === NOT_RECORDED ? html`main's history: ${nr()}. The checkout is not a git checkout, or git can't read it, so no merged pull request is known.` : html`Read from the checkout's <span class="mono">${history.ref}</span> at <span class="mono">${history.head.slice(0, 12)}</span>: ${history.commits} commits, ${history.pullRequests} merged pull requests. Never from GitHub.`}</p>
		${checkoutNow(vision.log)}
		<section class="vision">${open.map(line => visionLane(frame, line, true))}</section>
		${closed.length === 0 ? undefined : html`<h2 class="section-title">Closed lanes</h2><section class="vision">${closed.map(line => html`<details class="closed-lane"><summary>${lampWith(line.lamp.color)} <span class="mono">${line.id}</span> ${shown(line.title)} <span class="dim">· closed · ${progressText(line)}</span></summary>${visionLane(frame, line, false)}</details>`)}</section>`}
		<h2 class="section-title">Merged, linked to no criterion</h2>
		${
			vision.unlinked.length === 0
				? html`<p class="dim">${history === NOT_RECORDED ? nr() : "None."}</p>`
				: html`<details class="card"><summary class="dim">${vision.unlinked.length} merged pull requests name no lane criterion, and build no step of a decision one names. Upkeep, or work from before the convention.</summary><ul class="pr-list panel-list">${vision.unlinked.map(pr => html`<li><span class="pr-n">#${pr.number}</span><span class="pr-title">${pr.title}</span><span class="pr-date">${pr.date.slice(0, 10)}</span></li>`)}</ul></details>`
		}
		${
			vision.problems.length === 0
				? undefined
				: html`<h2 class="section-title">Links that don't resolve</h2><article class="card"><ul class="reasons">${vision.problems.map(problem => html`<li>${lampMark("amber")}<span>${problem.pullRequest === 0 ? undefined : html`<span class="mono">#${problem.pullRequest}</span> `}${problem.problem}</span></li>`)}</ul></article>`
		}`;
	return layout(frame, "vision", "Vision", body, command(["vision"], frame.at), true);
}

export function flowPage(frame: Frame, flow: FlowProjection): Html {
	const body = html`
		<div class="room-title"><h1>Flow</h1><span class="sub">${lampWith(flow.lamp.color)}</span><span class="sub">as of ${time(flow.asOf)}</span></div>
		<section class="grid">
			<article class="card span-4"><h2>Factory budget</h2>${gauges(flow.factory.budget)}</article>
			<article class="card span-4"><h2>Factory wall-clock window</h2>${windowCard(flow.factory.window)}</article>
			<article class="card span-4"><h2>Supervision · L-0037</h2>${supervisionCard(flow.supervision)}</article>
		</section>
		${flow.halts.map(halt => html`<div class="banner banner-bad">${lampMark("red")} Halt in force on <span class="mono">${halt.scope}</span>${haltBy(halt)}</div>`)}
		${flow.waitingOnYou > 0 ? html`<a class="banner" href="${href("/desk", frame.at)}">${lampWith("blue")} ${flow.waitingOnYou} ${flow.waitingOnYou === 1 ? "decision waits" : "decisions wait"} on you at the Desk</a>` : undefined}
		${firstReason(flow.lamp)}
		${flow.lamp.reasons.length > 1 ? html`<details class="card"><summary class="dim">Every reason the factory's lamp is ${LAMP_WORDS[flow.lamp.color]} (${flow.lamp.reasons.length})</summary>${reasons(flow.lamp)}</details>` : undefined}
		<h2 class="section-title">Lanes</h2>
		<section class="lanes">${flow.lanes.map(line => laneCard(frame, line, flow.stations))}</section>
		<p class="dim">Interruptions recorded: <span class="num">${flow.interruptions.total}</span> · time: ${nr()}</p>`;
	return layout(frame, "flow", "Flow", body, command(["flow"], frame.at), true);
}

export function lanePage(frame: Frame, projection: LaneProjection): Html {
	const { lane: line, charter } = projection;
	const body = html`
		<div class="room-title"><h1>${line.id} · ${shown(line.title)}</h1><span class="sub">${lampWith(line.lamp.color)}</span><span class="sub">${progressText(line)}</span></div>
		${checkoutNow(projection.log)}
		<section class="grid">
			<article class="paper sheet span-8">
				<h2>${shown(line.title)}</h2>
				<p class="faint">${line.id} · ${shown(line.status)} · priority ${shown(line.priority)} · sponsor ${shown(charter.sponsor)} · opened ${shown(charter.opened)}${charter.closed === NOT_RECORDED ? "" : html` · closed ${charter.closed}`}</p>
				<h3>Goal</h3>
				${charter.goal === NOT_RECORDED ? html`<p>${nr()}</p>` : html`<div class="md">${markdown(charter.goal)}</div>`}
				<h3>Success criteria</h3>
				${line.criteria.length === 0 ? html`<p>${nr()}</p>` : html`<ol class="vcriteria">${line.criteria.map(criterion => criterionBlock(frame, line, criterion, true))}</ol>`}
				<h3>Scope</h3>
				${charter.scope === NOT_RECORDED ? html`<p>${nr()}</p>` : html`<div class="md">${markdown(charter.scope)}</div>`}
			</article>
			<div class="span-4 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(line.lamp.color)}${reasons(line.lamp)}</article>
				<article class="card"><h2>Budget</h2>${gauges(line.budget)}</article>
				<article class="card"><h2>Wall-clock window</h2>${windowCard(line.window)}</article>
				<article class="card"><h2>Status</h2>${laneFacts(line)}</article>
				<article class="card"><h2>Tasks</h2>${line.tasks.length === 0 ? html`<p class="dim">None recorded.</p>` : html`<div class="tags">${line.tasks.map(tag => taskTag(frame, tag, true))}</div>`}
					${line.upkeep.length === 0 ? undefined : html`<p class="dim upkeep">Upkeep, serving no criterion: ${line.upkeep.join(", ")}</p>`}
					${line.servesNotRecorded.length === 0 ? undefined : html`<p class="dim upkeep">Serves ${nr()}, recorded before <code>serves</code>: ${line.servesNotRecorded.join(", ")}</p>`}</article>
			</div>
		</section>`;
	return layout(frame, "lane", line.id, body, command(["lane", line.id], frame.at), false);
}

export function taskPage(frame: Frame, projection: TaskProjection): Html {
	const recorded = projection.recorded;
	const traveler =
		recorded === NOT_RECORDED
			? html`<article class="paper traveler span-7"><h2>${projection.id}</h2><p class="faint">No approver recorded this task: what was asked of it is ${nr()}.</p></article>`
			: html`<article class="paper traveler span-7">
				<h2>${recorded.title === "" ? projection.id : recorded.title}</h2>
				<dl class="fields">
					<dt>task</dt><dd>${projection.id}</dd>
					<dt>lane</dt><dd>${projection.lane === NOT_RECORDED ? nr() : html`<a href="${href(roomPath("lane", projection.lane), frame.at)}">${projection.lane}</a>`}</dd>
					<dt>serves</dt><dd>${recorded.serves === NOT_RECORDED ? nr() : recorded.serves.length === 0 ? "no criterion: upkeep" : recorded.serves.map(number => `#${number}`).join(", ")}</dd>
					<dt>kind</dt><dd>${shown(recorded.kind)}</dd>
					<dt>repository</dt><dd>${shown(recorded.repo)}</dd>
					<dt>base</dt><dd>${shown(recorded.base, base => base.slice(0, 12))}</dd>
					<dt>model</dt><dd>${shown(recorded.model)}</dd>
					<dt>budget</dt><dd>${projection.budget === NOT_RECORDED ? nr() : html`${usd(projection.budget.total.nanoUsd)} · ${count(projection.budget.total.tokens)} tokens`}</dd>
					<dt>deadline</dt><dd>${recorded.deadlineMinutes !== NOT_RECORDED ? `${recorded.deadlineMinutes} minutes` : recorded.deadline !== NOT_RECORDED ? `by ${/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(recorded.deadline) ? time(recorded.deadline) : recorded.deadline}, as recorded` : nr()}</dd>
					<dt>recorded</dt><dd>by ${recorded.by}, ${time(recorded.ts)}, ${eventLink(recorded.seq, projection.id)}</dd>
				</dl>
				<h3>Acceptance criteria</h3>
				<ol class="criteria">${recorded.acceptance.map(
					criterion => html`<li><span class="n">${criterion.number}.</span><span>${criterion.text}${
						criterion.verdict === NOT_RECORDED
							? undefined
							: html`<span class="verdict-note">verification ${criterion.verdict.verification} · ${eventLink(criterion.verdict.seq, projection.id)} · ${criterion.verdict.comment ? "its comment is on the pull request" : html`comment ${nr()}`}</span>`
					}</span>${criterion.verdict === NOT_RECORDED ? html`<span class="stamp stamp-dashed">verdict: ${NOT_RECORDED}</span>` : verdictStamp(criterion.verdict.value)}</li>`,
				)}</ol>
				${recorded.instructions === NOT_RECORDED ? undefined : html`<details><summary class="faint">Instructions</summary><div class="prose">${recorded.instructions}</div></details>`}
			</article>`;
	const body = html`
		<div class="room-title"><h1>Task ${projection.id}</h1><span class="sub">${lampWith(projection.lamp.color)}</span><span class="sub">${stationChip(projection.station)}</span><span class="sub">${stateText(projection.state)}</span></div>
		<section class="grid">
			${traveler}
			<div class="span-5 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(projection.lamp.color)}${reasons(projection.lamp)}</article>
				<article class="card"><h2>Spend against its budget</h2>${projection.budget === NOT_RECORDED ? nr() : gauges(projection.budget)}<p class="dim small">Its doer sessions' spend. A verification has its own cap, below.</p></article>
				<article class="card"><h2>Pull request and close</h2>
					<div class="gauge-line"><span>pull request</span><span>${projection.pullRequest === NOT_RECORDED ? nr() : pullRequestText(projection.pullRequest)}</span></div>
					<div class="gauge-line"><span>verified</span><span>${projection.verified === NOT_RECORDED ? nr() : html`head ${shown(projection.verified.head, head => head.slice(0, 12))} by verification ${shown(projection.verified.verification)} · ${eventLink(projection.verified.seq, projection.id)}`}</span></div>
					<div class="gauge-line"><span>closed</span><span>${projection.closed === NOT_RECORDED ? nr() : html`${shown(projection.closed.outcome)}${projection.closed.reason === NOT_RECORDED ? "" : `: ${projection.closed.reason}`} · ${eventLink(projection.closed.seq, projection.id)}`}</span></div>
					${projection.endReason === NOT_RECORDED ? undefined : html`<div class="gauge-line"><span>hand run ended</span><span>${projection.endReason}</span></div>`}
				</article>
			</div>
		</section>
		<h2 class="section-title">Stations passed</h2>
		${
			projection.stamps.length === 0
				? html`<p class="dim">${nr()}</p>`
				: html`<ol class="stamps">${projection.stamps.map(
						stamp => html`<li><span class="station-name">${stamp.station}</span><span class="dim">${stateText(stamp.state)}</span><span class="num">${time(stamp.ts)}</span>${eventLink(stamp.seq, projection.id)}</li>`,
					)}</ol>`
		}
		<section class="grid lower">
			<div class="span-6 stack">
				<h2 class="section-title">Cells · sessions</h2>
				${projection.sessions.length === 0 ? html`<p class="dim">None recorded.</p>` : projection.sessions.map(session => sessionCard(projection.id, session))}
			</div>
			<div class="span-6 stack">
				<h2 class="section-title">Gates</h2>
				${
					projection.gates.length === 0
						? html`<p class="dim">No gate result recorded.</p>`
						: html`<article class="card"><table class="mini"><thead><tr><th scope="col">gate</th><th scope="col">head</th><th scope="col">result</th><th scope="col">event</th></tr></thead><tbody>${projection.gates.map(
								gate => html`<tr><td class="mono">${shown(gate.gate)}</td><td class="mono">${shown(gate.head, head => head.slice(0, 12))}</td><td>${gate.result === NOT_RECORDED ? nr() : html`<span class="result result-${gate.result}">${gate.result.replaceAll("_", " ")}</span>`}</td><td>${eventLink(gate.seq, projection.id)}</td></tr>`,
							)}</tbody></table></article>`
				}
				<h2 class="section-title">Assay · verifications</h2>
				${projection.verifications.length === 0 ? html`<p class="dim">No verification recorded.</p>` : projection.verifications.map(verification => verificationCard(projection.id, verification))}
			</div>
		</section>
		<h2 class="section-title">Its events</h2>
		<div class="chips">${projection.events.map(event => html`<a class="chip" href="${href("/ledger", event.seq, { task: event.task })}"><span class="num">${event.seq}</span> <span class="${family(event.type)}">${event.type}</span>${event.task === projection.id ? undefined : html` <span class="dim">${event.task.slice(projection.id.length)}</span>`}</a>`)}</div>`;
	return layout(frame, "task", projection.id, body, command(["task", projection.id], frame.at), false);
}

export function deskPage(frame: Frame, projection: DeskProjection): Html {
	const counts = projection.interruptions;
	const body = html`
		<div class="room-title"><h1>Desk</h1><span class="sub">${projection.waitingOnYou.length} waiting on you</span></div>
		<h2 class="section-title">Waiting on you</h2>
		${projection.waitingOnYou.length === 0 ? html`<div class="empty">Nothing waits on you.</div>` : html`<div class="stack">${projection.waitingOnYou.map(slip => slipCard(frame, slip))}</div>`}
		<h2 class="section-title">Waiting quietly</h2>
		${
			projection.waitingQuietly.length === 0
				? html`<p class="dim">Nothing.</p>`
				: html`<ul class="quiet-list">${projection.waitingQuietly.map(
						item => html`<li><span class="mono">${item.request}</span> for <a href="${href(roomPath("task", item.task), frame.at)}">${item.task}</a>: granted by ${item.approver} until ${item.until}, not yet carried out · ${issueText(item.issue)}</li>`,
					)}</ul>`
		}
		<h2 class="section-title">Interruptions</h2>
		<article class="card"><div class="gauge-line"><span>recorded</span><span class="big">${counts.total}</span></div>
			<div class="gauge-line dim"><span>approval requests ${counts.approvalRequests} · other interruptions ${counts.pending} · halt reports ${counts.haltReports}</span><span>time: ${counts.time === NOT_RECORDED ? nr() : counts.time}</span></div>
		</article>`;
	return layout(frame, "desk", "Desk", body, command(["desk"], frame.at), true);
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
			<label>type<input name="type" value="${filter.type ?? ""}" placeholder="halt.raised"></label>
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
				: html`<table class="ledger"><thead><tr><th scope="col">seq</th><th scope="col">time</th><th scope="col">type</th><th scope="col">actor</th><th scope="col">lane</th><th scope="col">task</th><th scope="col">payload</th></tr></thead>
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
				<span class="law-id">${law.id}</span>${law.supervising ? html`<span class="ribbon" title="one of the five laws L-0037 waits on">L-0037 waits on</span>` : undefined}
				<h3>${shown(law.title)}</h3>
				<div>${law.enforcement === NOT_RECORDED ? nr() : law.enforcement.map(value => html`<span class="badge badge-${value}">${value}</span>`)} <span class="faint">${shown(law.status)}</span></div>
			</article>`,
		)}</section>
		<h2 class="section-title">Amendments</h2>
		<article class="paper"><ul class="docs-list">${projection.amendments.map(
			amendment => html`<li><span class="doc-id">${shown(amendment.id)}</span><span>${shown(amendment.title)}</span>
				<span class="doc-status">${statusBadge(amendment.status)} ${shown(amendment.kind)} · proposed ${shown(amendment.proposed)} · approved ${shown(amendment.approved)}</span></li>`,
		)}</ul></article>
		<h2 class="section-title">Decisions</h2>
		<article class="paper"><ul class="docs-list">${projection.decisions.map(
			decision => html`<li><span class="doc-id">${decision.number}</span><span>${shown(decision.title)}</span><span class="doc-status">${shown(decision.status)}</span></li>`,
		)}</ul></article>`;
	return layout(frame, "rules", "Rulebook", body, command(["rules"], undefined), false);
}

/** The Stop page, from the halt's projection; or, when the log or checkout can't be read, which of them and why, with the scope typed in. */
export function stopPage(frame: Frame, projection: HaltProjection | { readonly part: FaultPart; readonly unread: string }, token: string, result: HaltResult | undefined): Html {
	const known = "inForce" in projection ? projection : undefined;
	const body = html`
		<div class="room-title"><h1>Stop</h1><span class="sub">${known === undefined ? "what is in force can't be read" : known.inForce.length === 0 ? "no halt in force" : html`${lampWith("red")} halted: ${known.inForce.map(halt => halt.scope).join(", ")}`}</span></div>
		${result === undefined ? undefined : haltBanner(result)}
		${known === undefined && "unread" in projection ? unreadBanner(projection.part, projection.unread) : undefined}
		<article class="paper sheet stop">
			<h2>Raise a halt</h2>
			<p class="faint">A halt is recorded in the event log as halt.raised, written to the halt file every gateway reads, and every container in its scope is killed. It is the same halt as <span class="mono">factctl halt</span>.</p>
			<form method="post" action="/stop">
				<input type="hidden" name="token" value="${token}">
				<label>scope${
					known === undefined
						? html`<input name="scope" required autocomplete="off" placeholder="factory, lane:<id> or repo:<owner>/<name>">`
						: html`<select name="scope">${known.scopes.map(scope => html`<option value="${scope}">${scope}</option>`)}</select>`
				}</label>
				<label>reason<textarea name="reason" maxlength="500" placeholder="what you saw"></textarea></label>
				<label>--by, your handle on the approver roster<input name="by" required autocomplete="off" placeholder="@handle"></label>
				<button class="raise" type="submit">${lampMark("red")} Raise halt</button>
			</form>
			<h3>In force now</h3>
			${known === undefined ? html`<p>${nr()}</p>` : known.inForce.length === 0 ? html`<p class="faint">No halt is in force.</p>` : html`<ul>${known.inForce.map(halt => html`<li><span class="mono">${halt.scope}</span>${haltBy(halt)}</li>`)}</ul>`}
			<h3>What it will stop</h3>
			${
				known === undefined
					? html`<p>${nr()}</p>`
					: known.sessions.length === 0
						? html`<p class="faint">No session is running: none has a start without a recorded stop.</p>`
						: html`<p class="faint">Sessions with no stop recorded. A factory halt stops all of them; a lane or repository halt, those in its scope.</p><ul>${known.sessions.map(
								session => html`<li><a href="${href(roomPath("task", session.task), frame.at)}">${session.task}</a>${session.session === session.task ? undefined : html` · <span class="mono">${session.session}</span>`} · lane ${shown(session.lane)} · repository ${shown(session.repo)} · started ${time(session.started)}</li>`,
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
	return layout(frame, "vision", title, html`<div class="room-title"><h1>${title}</h1></div><div class="empty">${message}</div>`, command(["vision"], frame.at), false);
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
	// A state that can't be read is off normal, never idle (L-0003).
	const color: LampColor | undefined = flow?.lamp.color ?? (frame.fault === undefined ? undefined : "amber");
	const live = refresh && frame.at === undefined;
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${color === undefined ? "○ no event log" : `${SHAPES[color]} ${frame.fault === undefined ? LAMP_WORDS[color] : "state not read"}`} · ${title} · straight-facts</title>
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
	if (flow === undefined) return frame.fault === undefined ? html`<span class="pill">no event log</span>` : html`<span class="pill pill-fault">${lampMark("amber")} state not read</span>`;
	const { log } = flow;
	return html`
		${flow.halts.length === 0 ? html`<span class="pill">No halt</span>` : html`<span class="pill pill-halted">${lampMark("red")} HALTED · ${flow.halts.map(halt => halt.scope).join(", ")}</span>`}
		<span class="${log.at < log.head ? "replay" : ""}">${log.at < log.head ? html`replay · event ${log.at} of ${log.head} · <a href="/">live</a>` : `event ${log.at}`}</span>
		${log.chain.ok ? html`<span class="chain-ok">chain verified ✓</span>` : html`<span class="chain-broken">chain broken at ${log.chain.seq}</span>`}`;
}

function laneCard(frame: Frame, line: LaneLine, stations: readonly StationColumn[]): Html {
	const laneLink = html`<a class="lane-id" href="${href(roomPath("lane", line.id), frame.at)}">${line.id}</a>`;
	const money = html`<meter class="gauge mini" min="0" max="${line.budget.total.nanoUsd}" value="${line.budget.spent.nanoUsd}" title="recorded spend"></meter><span class="num" title="recorded spend: what the model proxy recorded">${usd(line.budget.spent.nanoUsd)} / ${usd(line.budget.total.nanoUsd)} recorded</span>`;
	if (line.quiet) {
		return html`<article class="lane-folded">${lampWith(line.lamp.color)} ${laneLink} <span>${shown(line.title)}</span> <span>quiet</span><span class="push">${money}</span></article>`;
	}
	const off = line.tasks.filter(tag => tag.station === OFF_THE_LINE || tag.station === NOT_RECORDED);
	return html`<article class="card lane">
		<header class="lane-head">${lampWith(line.lamp.color)} ${laneLink} <span class="lane-title">${shown(line.title)}</span> <span class="chip">priority ${shown(line.priority)}</span> <span class="chip">${shown(line.status)}</span>
			<span class="push">${money}<span>${line.window === NOT_RECORDED ? html`window ${nr()}` : `${line.window.daysLeft} days left`}</span></span></header>
		${laneStations(frame, line, stations)}
		${off.length > 0 ? html`<div class="offline"><span>on no station</span><div class="tags">${off.map(tag => taskTag(frame, tag, true))}</div></div>` : undefined}
		${laneFacts(line)}
		${reasons(line.lamp)}
	</article>`;
}

/** Tags that fit under one station on the rail; more and the stations' tags are laid out under the rail, in a grid. */
const TAGS_UNDER_A_STATION = 2;

function laneStations(frame: Frame, line: LaneLine, stations: readonly StationColumn[]): Html {
	const at = (column: StationColumn): readonly TaskTag[] => line.tasks.filter(tag => tag.station === column.station);
	const crowded = stations.some(column => at(column).length > TAGS_UNDER_A_STATION);
	const rail = html`<ol class="rail">${stations.map(column => {
		const tags = at(column);
		return html`<li class="station${column.recorded === "no" ? " hollow" : column.recorded === "partly" ? " partly" : ""}">
			<span class="node"></span><span class="station-name">${column.station}</span>
			${crowded && tags.length > 0 ? html`<span class="chip">${tags.length} ${tags.length === 1 ? "task" : "tasks"}</span>` : undefined}
			${column.recorded === "no" && tags.length === 0 ? nr() : column.recorded === "partly" ? html`<span class="dim">partly recorded</span>` : undefined}
			${!crowded && tags.length > 0 ? html`<div class="tags">${tags.map(tag => taskTag(frame, tag, false))}</div>` : undefined}
		</li>`;
	})}</ol>`;
	if (!crowded) return rail;
	return html`${rail}${stations.map(column => {
		const tags = at(column);
		return tags.length === 0 ? undefined : html`<section class="station-group"><h3 class="station-name">${column.station} · ${tags.length}</h3><div class="tag-grid">${tags.map(tag => taskTag(frame, tag, false))}</div></section>`;
	})}`;
}

function laneFacts(line: LaneLine): Html {
	return html`<dl class="facts">
		<div><dt>progress</dt><dd>${progressText(line)}</dd></div>
		<div><dt>breaker</dt><dd>${shown(line.breaker)}</dd></div>
		<div><dt>recent defects</dt><dd>${shown(line.recentDefects)}</dd></div>
		<div><dt>open decisions</dt><dd class="num">${line.openDecisions}</dd></div>
		<div><dt>tokens</dt><dd class="num">${count(line.budget.spent.tokens)} of ${count(line.budget.total.tokens)}</dd></div>
	</dl>`;
}

function taskTag(frame: Frame, tag: TaskTag, withStation: boolean): Html {
	return html`<a class="tag paper" href="${href(roomPath("task", tag.id), frame.at)}">
		<span class="tag-head"><span class="tag-id">${tag.id}</span>${lampWith(tag.lamp.color)}</span>
		<span class="tag-title">${tag.title === NOT_RECORDED ? "title not recorded" : tag.title}</span>
		${withStation ? html`<span class="tag-title">${stationText(tag.station)} · ${stateText(tag.state)}</span>` : undefined}
	</a>`;
}

/** A lane on the Vision: its charter's criteria, each with its status and the work linked to it. */
function visionLane(frame: Frame, line: LaneLine, withHead: boolean): Html {
	return html`<article class="paper charter-card">
		${
			withHead
				? html`<header class="charter-head">
			<span class="charter-lamp">${lampWith(line.lamp.color)}</span>
			<a class="charter-id" href="${href(roomPath("lane", line.id), frame.at)}">${line.id}</a>
			<h2><a href="${href(roomPath("lane", line.id), frame.at)}">${shown(line.title)}</a></h2>
			<span class="charter-meta">priority ${shown(line.priority)} · ${shown(line.status)} · ${line.window === NOT_RECORDED ? html`window ${nr()}` : `${line.window.daysLeft} days left`} · ${usd(line.budget.spent.nanoUsd)} of ${usd(line.budget.total.nanoUsd)} recorded</span>
		</header>`
				: undefined
		}
		${progressStrip(line)}
		${line.criteria.length === 0 ? html`<p class="faint">The charter numbers no success criteria: ${nr()}.</p>` : html`<ol class="vcriteria">${line.criteria.map(criterion => criterionBlock(frame, line, criterion, false))}</ol>`}
		${line.upkeep.length === 0 ? undefined : html`<p class="faint upkeep">Upkeep, serving no criterion: ${line.upkeep.map(id => html`<a class="mono" href="${href(roomPath("task", id), frame.at)}">${id}</a> `)}</p>`}
		${line.servesNotRecorded.length === 0 ? undefined : html`<p class="faint upkeep">Serves ${nr()}, recorded before <code>serves</code>: ${line.servesNotRecorded.map(id => html`<a class="mono" href="${href(roomPath("task", id), frame.at)}">${id}</a> `)}</p>`}
	</article>`;
}

/** In a replay, what replay doesn't move (decision 0005 §1): the checkout's files and main's history are as they are now. */
function checkoutNow(log: LogPosition): Html | undefined {
	return log.at < log.head ? html`<p class="dim replay-note">Replay: charters, decisions and main's history are as in the checkout now, not as of event ${log.at}.</p>` : undefined;
}

/** The lane's criteria counted by status, as a strip of stamps; met is never counted. */
function progressStrip(line: LaneLine): Html {
	const { progress } = line;
	const part = (count: number, word: string, kind: string): Fragment => (count === 0 ? undefined : html`<span class="tally ${kind}"><span class="tally-n">${count}</span> ${word}</span>`);
	return html`<div class="progress-strip">
		${part(progress.built, "built", "status-built")}${part(progress.inProgress, "in progress", "status-progress")}${part(progress.notStarted, "not started", "status-none")}${part(progress.notRecorded, NOT_RECORDED, "status-none")}${line.closed === null ? undefined : part(progress.laneClosed, laneClosedWords(line.closed), "status-none")}
		<span class="tally status-met">met: ${progress.met} <span class="faint">· the approver attests it</span></span>
	</div>`;
}

function progressText(line: LaneLine): string {
	const { progress } = line;
	const parts = [
		[progress.built, "built"],
		[progress.inProgress, "in progress"],
		[progress.notStarted, "not started"],
		[progress.notRecorded, NOT_RECORDED],
		[progress.laneClosed, line.closed === null ? "" : laneClosedWords(line.closed)],
	] as const;
	const counted = parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
	return `${line.criteria.length} criteria: ${counted.length === 0 ? "none" : counted.join(", ")}; met: ${progress.met}`;
}

/** One criterion: its number, title and stamps, and the evidence under it. On the Lane page, its whole text as well. */
function criterionBlock(frame: Frame, line: LaneLine, criterion: CriterionProgress, whole: boolean): Html {
	const status = criterion.status;
	const stamp = criterionStatusWords(line.closed, status);
	const shownPrs = criterion.pullRequests.slice(0, PULL_REQUESTS_SHOWN);
	const morePrs = criterion.pullRequests.slice(PULL_REQUESTS_SHOWN);
	const prItem = (pr: CriterionProgress["pullRequests"][number]): Html =>
		html`<li><span class="pr-n">#${pr.number}</span><span class="pr-title">${pr.title}</span><span class="pr-date">${pr.date.slice(0, 10)}</span><span class="pr-via">${pr.via.join(", ")}</span></li>`;
	const empty = criterion.decisions.length === 0 && criterion.pullRequests.length === 0 && criterion.tasks.length === 0;
	return html`<li class="vcriterion ${status === NOT_RECORDED ? "status-none" : (STATUS_CLASS[status] ?? "")}">
		<div class="vc-head">
			<span class="vc-n">${criterion.number}</span>
			<span class="vc-title">${whole ? html`<span class="md">${markdown(criterion.text)}</span>` : criterion.title}</span>
			<span class="vc-stamps"><span class="stamp ${status === NOT_RECORDED ? "stamp-dashed" : (STATUS_CLASS[status] ?? "")}">${stamp}</span><span class="stamp stamp-dashed" title="No charter records a criterion as met: the approver attests it (L-0008 §4)">met: ${criterion.met}</span></span>
		</div>
		${
			empty
				? html`<p class="evidence-none">No work linked: no merged pull request serves it, and no task's record names it.</p>`
				: html`<div class="evidence-list">
			${criterion.decisions.map(decisionLine)}
			${criterion.pullRequests.length === 0 ? undefined : html`<div class="ev"><span class="ev-label">merged</span><ul class="pr-list">${shownPrs.map(prItem)}</ul>${morePrs.length === 0 ? undefined : html`<details class="more"><summary>and ${morePrs.length} more</summary><ul class="pr-list">${morePrs.map(prItem)}</ul></details>`}</div>`}
			${criterion.tasks.length === 0 ? undefined : html`<div class="ev"><span class="ev-label">tasks</span><div class="works">${criterion.tasks.map(tag => workChip(frame, tag))}</div></div>`}
		</div>`
		}
	</li>`;
}

/** A decision a criterion names, with a pip for each step of its build order: filled once a merged pull request builds it. */
function decisionLine(decision: DecisionProgress): Html {
	const steps = decision.steps;
	return html`<div class="ev"><span class="ev-label">decision ${decision.decision}</span><div class="decision">
		<span class="decision-title">${shown(decision.title)}${decision.cited === "every step" ? undefined : html` · cites ${decision.cited.length === 1 ? "step" : "steps"} ${decision.cited.join(", ")}`}</span>
		${
			steps === NOT_RECORDED
				? html`<span class="faint">build order ${nr()}</span>`
				: html`<ol class="steps">${steps.map(
						step => html`<li class="step${step.built ? " built" : ""}" title="${step.title}"><span class="pip" aria-hidden="true"></span><span class="step-n">step ${step.step}</span><span class="step-by">${step.title === NOT_RECORDED ? "not in its build order" : step.built ? step.builtBy.map(by => `#${by.number}${by.step === String(step.step) ? "" : ` (${by.step})`}${by.carries === undefined ? "" : `, carrying #${by.carries}`}`).join(" ") : "not built"}</span></li>`,
					)}</ol>`
		}
	</div></div>`;
}

/** A task linked to a criterion, as one line on paper: its lamp, id, station and state, and its verdicts. */
function workChip(frame: Frame, tag: TaskTag): Html {
	return html`<a class="work" href="${href(roomPath("task", tag.id), frame.at)}">
		${lampWith(tag.lamp.color)}<span class="work-id">${tag.id}</span><span class="work-at">${stationText(tag.station)} · ${stateText(tag.state)}</span>
		${tag.verdicts.map(verdict => html`<span class="verdict-chip verdict-${verdict.outcome === NOT_RECORDED ? "none" : verdict.outcome}">verdict ${verdict.verification}: ${verdict.outcome}</span>`)}
		${tag.pullRequest === NOT_RECORDED ? undefined : html`<span class="work-pr">${pullRequestText(tag.pullRequest)}</span>`}
	</a>`;
}

function verdictStamp(value: string): Html {
	return html`<span class="stamp verdict-${value}">${VERDICT_WORDS[value] ?? value}</span>`;
}

/** A doer session: its number and purpose, its minutes and spend, its sandbox and how it ended. */
function sessionCard(taskId: string, session: SessionView): Html {
	const allowed = session.minutes;
	return html`<article class="card session">
		<div class="session-head"><span class="session-n">${session.number === NOT_RECORDED ? "session" : `session ${session.number}`}</span><span class="chip">${session.purpose === NOT_RECORDED ? html`purpose ${nr()}` : session.purpose}</span><span class="dim">started ${time(session.started)} · ${eventLink(session.seq, taskId)}</span></div>
		<div class="gauge-line"><span>time in its sandbox</span><span class="num">${(session.elapsedMs / 60_000).toFixed(1)} min${allowed === NOT_RECORDED ? "" : ` of ${allowed} allowed`}</span></div>
		${allowed === NOT_RECORDED ? undefined : html`<meter class="gauge" min="0" max="${allowed * 60_000}" value="${session.elapsedMs}"></meter>`}
		<div class="gauge-line"><span>spend</span><span class="num">${amount(session.spent)}</span></div>
		<div class="gauge-line"><span>sandbox</span><span>${session.sandbox === NOT_RECORDED ? html`start ${nr()}` : html`${shown(session.model)} · ${session.stop === NOT_RECORDED ? html`stop ${nr()}` : html`stopped: ${shown(session.stop.reason)}, exit ${shown(session.stop.exitCode)}`}`}</span></div>
		<div class="gauge-line"><span>ended</span><span>${session.ended === NOT_RECORDED ? nr() : html`${shown(session.ended.reason)}${session.ended.minutes === NOT_RECORDED ? "" : `, ${session.ended.minutes.toFixed(1)} min used`} · ${eventLink(session.ended.seq, taskId)}`}</span></div>
	</article>`;
}

/** A verification: its verifier session, cap and spend, runs, refusals, verdict and end. */
function verificationCard(taskId: string, verification: VerificationView): Html {
	const verdict = verification.verdict;
	const session = verification.session === NOT_RECORDED ? taskId : verification.session;
	return html`<article class="card verification">
		<div class="session-head"><span class="session-n">verification ${verification.number}</span><span class="mono dim">${shown(verification.session)}</span><span class="dim">${time(verification.ts)} · ${eventLink(verification.seq, taskId)}</span></div>
		<div class="gauge-line"><span>head judged</span><span class="mono">${shown(verification.head, head => head.slice(0, 12))}</span></div>
		<div class="gauge-line"><span>model</span><span class="mono">${shown(verification.model)}</span></div>
		${verification.budget === NOT_RECORDED ? html`<div class="gauge-line"><span>cap</span><span>${nr()}</span></div>` : html`<div class="gauge-line"><span>spend against its cap</span><span class="num">${usd(verification.budget.spent.nanoUsd)} of ${usd(verification.budget.total.nanoUsd)}</span></div><meter class="gauge" min="0" max="${verification.budget.total.nanoUsd}" value="${verification.budget.spent.nanoUsd}"></meter>`}
		<div class="gauge-line"><span>runs</span><span>${
			verification.runs.length === 0
				? "none recorded"
				: verification.runs.map(
						run =>
							html`<a class="chip" href="${href("/ledger", run.seq, { task: taskId })}">run ${shown(run.run)}: ${run.timedOut ? "timed out" : run.exitCode === null ? "killed" : html`exit ${shown(run.exitCode)}`}${run.wallMs === NOT_RECORDED ? "" : ` · ${(run.wallMs / 1000).toFixed(0)} s`}</a> `,
					)
		}</span></div>
		${verification.refusals.length === 0 ? undefined : html`<ul class="reasons">${verification.refusals.map(refusal => html`<li>${lampMark("amber")}<span>${refusal.type}: ${refusal.code}</span><span class="num">event ${refusal.seq}</span></li>`)}</ul>`}
		<div class="gauge-line"><span>verdict</span><span>${
			verdict === NOT_RECORDED
				? nr()
				: html`<span class="verdict-chip verdict-${verdict.outcome === NOT_RECORDED ? "none" : verdict.outcome}">${verdict.outcome}</span> ${verdict.criteria.map((value, index) => html`<span class="crit-pip verdict-${value}" title="criterion ${index + 1}: ${VERDICT_WORDS[value] ?? value}">${index + 1}</span>`)} · ${eventLink(verdict.seq, taskId)}`
		}</span></div>
		${verdict === NOT_RECORDED || verdict.gates.length === 0 ? undefined : html`<div class="gauge-line"><span>manual gates</span><span>${verdict.gates.map(gate => html`<span class="chip">${gate.gate}: ${gate.value}</span> `)}</span></div>`}
		<div class="gauge-line"><span>ended</span><span>${verification.ended === NOT_RECORDED ? nr() : html`${shown(verification.ended.reason)}${verification.ended.minutes === NOT_RECORDED ? "" : `, ${verification.ended.minutes.toFixed(1)} min`} · ${eventLink(verification.ended.seq, taskId)}`}</span></div>
		<p class="dim small">Its sandbox events and model calls are under <span class="mono">${session}</span>, and its runs' under <span class="mono">${session}--r&lt;m&gt;</span>.</p>
	</article>`;
}

function slipCard(frame: Frame, slip: DecisionSlip): Html {
	if (slip.kind === "approval") {
		return html`<article class="paper slip">
			<h3>Approve: ${slip.action}?</h3>
			<p class="faint">Asked for <a href="${href(roomPath("task", slip.task), frame.at)}">${slip.task}</a> in ${slip.lane}, ${time(slip.ts)}.</p>
			<div class="label">decision</div><div>${shown(slip.decision)}</div>
			<div class="label">options</div><div>${shown(slip.options)}</div>
			<div class="label">recommendation</div><div>${shown(slip.recommendation)}</div>
			<div class="label">evidence</div><div>${shown(slip.evidence)} <span class="faint">(the request's own text is on its issue, not in the log)</span></div>
			<div class="label">reply on the issue</div>${slip.replies.map(reply => html`<code class="reply">${reply}</code>`)}
			<div class="slip-foot"><span>${issueText(slip.issue)}</span><span>expires: ${nr()}</span>${slip.cites.length > 0 ? html`<span>cites ${slip.cites.join(", ")}</span>` : undefined}<span>${eventLink(slip.seq, slip.task)}</span></div>
		</article>`;
	}
	return html`<article class="paper slip">
		<h3>${shown(slip.decision)}</h3>
		<p class="faint">${shown(slip.category, category => category.replaceAll("_", " "))}, raised ${time(slip.ts)}.</p>
		<div class="label">options</div>${slip.options === NOT_RECORDED ? nr() : html`<ol>${slip.options.map(option => html`<li>${option}</li>`)}</ol>`}
		<div class="label">recommendation</div><div>${shown(slip.recommendation)}</div>
		<div class="label">evidence</div>${slip.evidence === NOT_RECORDED ? nr() : html`<pre class="evidence">${evidenceText(slip.evidence)}</pre>`}
		<div class="label">reply</div><div>${nr()} <span class="faint">(nothing reads a reply to an interruption yet)</span></div>
		<div class="slip-foot"><span>${slip.issue === NOT_RECORDED ? html`issue ${nr()}` : issueText(slip.issue)}</span><span>expires: ${nr()}</span><span>event ${slip.seq}</span></div>
	</article>`;
}

function ledgerRow(frame: Frame, event: LoggedEvent): Html {
	return html`<tr>
		<td class="num">${event.seq}</td>
		<td>${time(event.ts)}</td>
		<td><span class="type ${family(event.type)}">${event.type}</span></td>
		<td>${event.actor}</td>
		<td>${event.lane === null ? "–" : html`<a href="${href("/ledger", frame.at, { lane: event.lane })}">${event.lane}</a>`}</td>
		<td>${event.task === null ? "–" : html`<a href="${href(roomPath("task", event.task), frame.at)}">${event.task}</a>`}</td>
		<td class="payload" title="${JSON.stringify(event.payload)}">${JSON.stringify(event.payload)}</td>
	</tr>`;
}

function chainBanner(projection: LedgerProjection): Html {
	const { log } = projection;
	return log.chain.ok
		? html`<div class="banner banner-ok"><span class="chain-ok">✓</span> The hash chain verifies: ${log.chain.count} events, each chained to the one before.${log.at < log.head ? ` Showing the log as of event ${log.at} of ${log.head}.` : ""}</div>`
		: html`<div class="banner banner-bad">${lampMark("red")} The hash chain is broken at event ${log.chain.seq}: ${log.chain.reason}.</div>`;
}

function supervisionCard(supervision: Supervision): Html {
	return html`<div class="stack">
		<div>${supervision.inForce ? html`<strong>In force:</strong> every merge needs an approver.` : html`<strong>Lifted (L-0037 §2):</strong> merges still need an approver under L-0039.`}</div>
		<div class="chips">${supervision.laws.map(law => html`<span class="chip">${law.id} ${law.enforcement === NOT_RECORDED ? nr() : law.enforcement.map(value => html`<span class="badge panel-badge badge-${value}">${value}</span>`)}</span>`)}</div>
	</div>`;
}

function gauges(budget: BudgetGauge): Html {
	return html`<div class="gauge-line"><span>recorded spend</span><span class="num">${usd(budget.spent.nanoUsd)} of ${usd(budget.total.nanoUsd)}</span></div>
		<meter class="gauge" min="0" max="${budget.total.nanoUsd}" value="${budget.spent.nanoUsd}"></meter>
		<div class="gauge-line dim"><span></span><span class="num">${usd(budget.remaining.nanoUsd)} left</span></div>
		<div class="gauge-line"><span>recorded tokens</span><span class="num">${count(budget.spent.tokens)} of ${count(budget.total.tokens)}</span></div>
		<meter class="gauge" min="0" max="${budget.total.tokens}" value="${budget.spent.tokens}"></meter>
		<div class="gauge-line dim"><span></span><span class="num">${count(budget.remaining.tokens)} left</span></div>`;
}

function windowCard(window: Recorded<WindowGauge>): Html {
	if (window === NOT_RECORDED) return html`<p>${nr()}</p><p class="dim">The charter gives no valid start date.</p>`;
	return html`<div><span class="big">${window.daysLeft}</span> <span class="dim">days left</span></div>
		<p class="dim">${window.start} to ${window.closes} · ${window.weeks} weeks · ${window.open ? "open" : "not open"}</p>`;
}

function reasons(lamp: Lamp): Fragment {
	if (lamp.reasons.length === 0) return undefined;
	return html`<ul class="reasons">${lamp.reasons.map(reason => html`<li>${lampMark(reason.color)}<span>${reason.text}</span>${reason.seq === undefined ? undefined : html`<span class="num">event ${reason.seq}</span>`}</li>`)}</ul>`;
}

function haltBy(halt: HaltInForce): Html {
	return html`, raised by ${halt.by} ${time(halt.ts)} (event ${halt.seq})${halt.reason === "" ? "" : html`: “${halt.reason}”`}`;
}

function lampMark(color: LampColor): Html {
	return html`<span class="lamp lamp-${color}" aria-hidden="true"></span>`;
}

function lampWith(color: LampColor): Html {
	return html`<span class="lamped">${lampMark(color)}<span class="lamp-word word-${color}">${LAMP_WORDS[color]}</span></span>`;
}

function nr(): Html {
	return html`<span class="nr">${NOT_RECORDED}</span>`;
}

function shown<T>(value: Recorded<T>, show: (value: T) => Fragment = value => String(value)): Fragment {
	return value === NOT_RECORDED ? nr() : show(value);
}

function stationChip(station: Recorded<string>): Html {
	return html`<span class="chip">${station === NOT_RECORDED ? "station not recorded" : station}</span>`;
}

function stationText(station: Recorded<string>): string {
	return station === NOT_RECORDED ? "station not recorded" : station;
}

function stateText(state: Recorded<TaskState>): string {
	if (state === NOT_RECORDED) return "state not recorded";
	if (state.state === "held") return `held: ${state.code}`;
	if (state.state === "closed") return state.outcome === "merged" ? "closed: merged" : `closed, not done: ${state.reason}`;
	return state.state;
}

function statusBadge(status: Recorded<string>): Fragment {
	return status === NOT_RECORDED ? nr() : html`<span class="badge badge-${status}">${status}</span>`;
}

/** A pull request as the page names it: its number, with no address (lane-0003 criterion 5). */
function pullRequestText(url: string): Fragment {
	const number = PULL_REQUEST_NUMBER.exec(url)?.[1];
	return number === undefined ? url : `pull request #${number}`;
}

/** An approvals issue as the page names it: its number in the approvals repository, with no address. */
function issueText(issue: number): string {
	return `approvals issue #${issue}`;
}

/** The reason that lights the lamp, the first of its colour, on one line with its event. */
function firstReason(lamp: Lamp): Fragment {
	if (lamp.color === "white" || lamp.color === "green") return undefined;
	const reason = lamp.reasons.find(candidate => candidate.color === lamp.color);
	if (reason === undefined) return undefined;
	return html`<div class="banner reason-line">${lampMark(reason.color)}<span>${reason.text}</span>${reason.seq === undefined ? undefined : html`<a class="num" href="${href("/ledger", reason.seq)}">event ${reason.seq}</a>`}</div>`;
}

function haltBanner(result: HaltResult): Html {
	if (result.kind === "refused") return html`<div class="banner banner-bad">No halt raised: ${result.message}</div>`;
	if (result.kind === "unknown") return html`<div class="banner banner-bad">Whether a halt was recorded is not known: ${result.message}. <span class="mono">bun src/factctl/factctl.ts halt status</span> says what is in force.</div>`;
	const payload = isRecord(result.event.payload) ? result.event.payload : {};
	const scope = typeof payload.scope === "string" ? payload.scope : "";
	const raised = html`Halt raised on <span class="mono">${scope}</span> by ${result.event.actor}, ${time(result.event.ts)} (event ${result.event.seq}): recorded as halt.raised.`;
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

function eventLink(seq: number, taskId: string): Html {
	return html`<a href="${href("/ledger", seq, { task: taskId })}">event ${seq}</a>`;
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

/** `2026-12-01 10:16 UTC` from an ISO time. */
function time(iso: string): string {
	return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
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
