import { isRecord } from "../util/guards";
import type { JsonValue } from "../event-log/canonical-json";
import type { LoggedEvent } from "../event-log/event-log";
import type { Amount } from "../model-proxy/policy";
import type { TaskState } from "../orchestrator/state";
import {
	LAMP_WORDS,
	NOT_RECORDED,
	OFF_THE_LINE,
	type BudgetGauge,
	type DecisionSlip,
	type DeskProjection,
	type FloorProjection,
	type HaltInForce,
	type HaltProjection,
	type Lamp,
	type LampColor,
	type LaneLine,
	type LaneProjection,
	type LedgerProjection,
	type Recorded,
	type RulesProjection,
	type StationColumn,
	type Supervision,
	type TaskProjection,
	type TaskTag,
	type WindowGauge,
} from "../read-model/types";
import { html, type Fragment, type Html } from "./html";

/**
 * The console's pages (decision 0005 §4, and the design brief): each draws one projection
 * of the read model and computes no figure of its own. Pages are rendered here, on the
 * server, and carry no script. Every value from the log or the checkout goes through
 * `html`, which escapes it.
 */

export type Room = "floor" | "lane" | "task" | "desk" | "ledger" | "rules" | "stop";

/** What every page's header and footer draw: the factory's state from the Floor, and the replay position asked for. */
export interface Frame {
	/** Undefined when there is no event log yet, or the state can't be read. */
	readonly floor: FloorProjection | undefined;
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
const ROOM_TITLES: Readonly<Record<Room, string>> = { floor: "Floor", lane: "Lane", task: "Task", desk: "Desk", ledger: "Ledger", rules: "Rulebook", stop: "Stop" };
const TABS: readonly [Room, string][] = [
	["floor", "/"],
	["desk", "/desk"],
	["ledger", "/ledger"],
	["rules", "/rules"],
	["stop", "/stop"],
];
/** A pull request's number, from the URL the control plane recorded; the page shows the number, not the address. */
const PULL_REQUEST_NUMBER = /\/pull\/(\d+)$/;

export function floorPage(frame: Frame, floor: FloorProjection): Html {
	const body = html`
		<div class="room-title"><h1>Floor</h1><span class="sub">${lampWith(floor.lamp.color)}</span><span class="sub">as of ${time(floor.asOf)}</span></div>
		<section class="grid">
			<article class="card span-4"><h2>Factory budget</h2>${gauges(floor.factory.budget)}</article>
			<article class="card span-4"><h2>Factory wall-clock window</h2>${windowCard(floor.factory.window)}</article>
			<article class="card span-4"><h2>Supervision · L-0037</h2>${supervisionCard(floor.supervision)}</article>
		</section>
		${floor.halts.map(halt => html`<div class="banner banner-bad">${lampMark("red")} Halt in force on <span class="mono">${halt.scope}</span>${haltBy(halt)}</div>`)}
		${floor.waitingOnYou > 0 ? html`<a class="banner" href="${href("/desk", frame.at)}">${lampWith("blue")} ${floor.waitingOnYou} ${floor.waitingOnYou === 1 ? "decision waits" : "decisions wait"} on you at the Desk</a>` : undefined}
		${firstReason(floor.lamp)}
		${floor.lamp.reasons.length > 1 ? html`<details class="card"><summary class="dim">Every reason the factory's lamp is ${LAMP_WORDS[floor.lamp.color]} (${floor.lamp.reasons.length})</summary>${reasons(floor.lamp)}</details>` : undefined}
		<h2 class="section-title">Lanes</h2>
		<section class="lanes">${floor.lanes.map(line => laneCard(frame, line, floor.stations))}</section>
		<p class="dim">Interruptions recorded: <span class="num">${floor.interruptions.total}</span> · time: ${nr()}</p>`;
	return layout(frame, "floor", "Floor", body, command(["floor"], frame.at), true);
}

export function lanePage(frame: Frame, projection: LaneProjection): Html {
	const { lane: line, charter } = projection;
	const body = html`
		<div class="room-title"><h1>${line.id} · ${shown(line.title)}</h1><span class="sub">${lampWith(line.lamp.color)}</span></div>
		<section class="grid">
			<article class="paper sheet span-7">
				<h2>${shown(line.title)}</h2>
				<p class="faint">${line.id} · ${shown(line.status)} · priority ${shown(line.priority)} · sponsor ${shown(charter.sponsor)} · opened ${shown(charter.opened)}${charter.closed === NOT_RECORDED ? "" : html` · closed ${charter.closed}`}</p>
				<h3>Goal</h3>
				<div class="prose">${shown(charter.goal)}</div>
				<h3>Success criteria</h3>
				${
					line.criteria.length === 0
						? html`<p>${nr()}</p>`
						: html`<ol class="criteria">${line.criteria.map(criterion => html`<li><span class="n">${criterion.number}.</span><span>${criterion.title}</span><span class="stamp stamp-dashed">${criterion.progress}</span></li>`)}</ol>`
				}
				${charter.successCriteria === NOT_RECORDED ? undefined : html`<details><summary class="faint">The criteria as written</summary><div class="prose">${charter.successCriteria}</div></details>`}
				<h3>Scope</h3>
				<div class="prose">${shown(charter.scope)}</div>
			</article>
			<div class="span-5 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(line.lamp.color)}${reasons(line.lamp)}</article>
				<article class="card"><h2>Budget</h2>${gauges(line.budget)}</article>
				<article class="card"><h2>Wall-clock window</h2>${windowCard(line.window)}</article>
				<article class="card"><h2>Status</h2>${laneFacts(line)}</article>
				<article class="card"><h2>Tasks</h2>${line.tasks.length === 0 ? html`<p class="dim">None recorded.</p>` : html`<div class="tags">${line.tasks.map(tag => taskTag(frame, tag, true))}</div>`}</article>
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
					<dt>kind</dt><dd>${shown(recorded.kind)}</dd>
					<dt>repository</dt><dd>${shown(recorded.repo)}</dd>
					<dt>base</dt><dd>${shown(recorded.base, base => base.slice(0, 12))}</dd>
					<dt>model</dt><dd>${shown(recorded.model)}</dd>
					<dt>budget</dt><dd>${projection.budget === NOT_RECORDED ? nr() : html`${usd(projection.budget.total.nanoUsd)} · ${count(projection.budget.total.tokens)} tokens`}</dd>
					<dt>deadline</dt><dd>${recorded.deadlineMinutes !== NOT_RECORDED ? `${recorded.deadlineMinutes} minutes` : recorded.deadline !== NOT_RECORDED ? `by ${/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(recorded.deadline) ? time(recorded.deadline) : recorded.deadline}, as recorded` : nr()}</dd>
					<dt>recorded</dt><dd>by ${recorded.by}, ${time(recorded.ts)}, ${eventLink(recorded.seq, projection.id)}</dd>
				</dl>
				<h3>Acceptance criteria</h3>
				<ol class="criteria">${recorded.acceptance.map(criterion => html`<li><span class="n">${criterion.number}.</span><span>${criterion.text}</span><span class="stamp stamp-dashed">shown: ${criterion.shown}</span></li>`)}</ol>
				${recorded.instructions === NOT_RECORDED ? undefined : html`<details><summary class="faint">Instructions</summary><div class="prose">${recorded.instructions}</div></details>`}
			</article>`;
	const deadlineMinutes = recorded === NOT_RECORDED ? NOT_RECORDED : recorded.deadlineMinutes;
	const body = html`
		<div class="room-title"><h1>Task ${projection.id}</h1><span class="sub">${lampWith(projection.lamp.color)}</span><span class="sub">${stationChip(projection.station)}</span><span class="sub">${stateText(projection.state)}</span></div>
		<section class="grid">
			${traveler}
			<div class="span-5 stack">
				<article class="card"><h2>Lamp</h2>${lampWith(projection.lamp.color)}${reasons(projection.lamp)}</article>
				<article class="card"><h2>Spend against its budget</h2>${projection.budget === NOT_RECORDED ? nr() : gauges(projection.budget)}</article>
				<article class="card"><h2>Sessions</h2>${
					projection.sessions.length === 0
						? html`<p class="dim">None recorded.</p>`
						: projection.sessions.map(
								session => html`<div class="stack">
									<div class="gauge-line"><span>started ${time(session.started)} · ${eventLink(session.seq, projection.id)}</span><span>${session.stop === NOT_RECORDED ? html`stop ${nr()}` : html`stopped: ${shown(session.stop.reason)}, exit ${shown(session.stop.exitCode)}`}</span></div>
									<div class="gauge-line"><span>time</span><span class="num">${(session.elapsedMs / 60_000).toFixed(1)} min${deadlineMinutes === NOT_RECORDED ? "" : ` of ${deadlineMinutes}`}</span></div>
									${deadlineMinutes === NOT_RECORDED ? undefined : html`<meter class="gauge" min="0" max="${deadlineMinutes * 60_000}" value="${session.elapsedMs}"></meter>`}
									<div class="gauge-line"><span>spend</span><span class="num">${amount(session.spent)}</span></div>
								</div>`,
							)
				}</article>
				<article class="card"><h2>Pull request and end</h2>
					<div class="gauge-line"><span>pull request</span><span>${projection.pullRequest === NOT_RECORDED ? nr() : pullRequestText(projection.pullRequest)}</span></div>
					<div class="gauge-line"><span>run ended</span><span>${shown(projection.endReason)}</span></div>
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
		<h2 class="section-title">Its events</h2>
		<div class="chips">${projection.events.map(event => html`<a class="chip" href="${href("/ledger", event.seq, { task: projection.id })}"><span class="num">${event.seq}</span> <span class="${family(event.type)}">${event.type}</span></a>`)}</div>`;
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
								session => html`<li><a href="${href(roomPath("task", session.task), frame.at)}">${session.task}</a> · lane ${shown(session.lane)} · repository ${shown(session.repo)} · started ${time(session.started)}</li>`,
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
	return layout(frame, "floor", title, html`<div class="room-title"><h1>${title}</h1></div><div class="empty">${message}</div>`, command(["floor"], frame.at), false);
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
	const floor = frame.floor;
	// A state that can't be read is off normal, never idle (L-0003).
	const color: LampColor | undefined = floor?.lamp.color ?? (frame.fault === undefined ? undefined : "amber");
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
	const floor = frame.floor;
	if (floor === undefined) return frame.fault === undefined ? html`<span class="pill">no event log</span>` : html`<span class="pill pill-fault">${lampMark("amber")} state not read</span>`;
	const { log } = floor;
	return html`
		${floor.halts.length === 0 ? html`<span class="pill">No halt</span>` : html`<span class="pill pill-halted">${lampMark("red")} HALTED · ${floor.halts.map(halt => halt.scope).join(", ")}</span>`}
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
		<div><dt>progress against ${line.criteria.length} criteria</dt><dd>${nr()}</dd></div>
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
