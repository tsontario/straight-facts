import { describeAction, parseAction } from "../approvals/requests";
import type { LoggedEvent } from "../event-log/event-log";
import type { TaskState } from "../orchestrator/state";
import { isRecord } from "../util/guards";
import { NOT_RECORDED, OFF_THE_LINE, type BudgetGauge, type CriterionStatus, type LampColor, type NeedsYouItem, type Recorded, type Station, type TaskAfter, type TaskProjection, type TaskStation } from "./types";

/**
 * The phrasebook (decision 0008 §2): the plain words both surfaces use for what the log
 * records. Every station, lamp, event type and refusal or reason code has a name a newcomer
 * can read and a one-line definition, which the console shows on hover and the Rulebook lists
 * as a glossary. `factctl`'s text and the console's pages take their words from here; the
 * internal names stay in the events, in the JSON and in decisions 0005 and 0007.
 */

/** A plain name, and the one line that says what it means. */
export interface Term {
	readonly name: string;
	readonly definition: string;
}

/** Each station of decision 0005 §4 in plain words, and a task closed without being done. */
export const STATION_TERMS: Readonly<Record<TaskStation, Term>> = {
	Orders: { name: "Queued", definition: "Recorded by the approver and waiting for a session to start work on it." },
	Cells: { name: "Working", definition: "An agent session is working on it in a sandbox." },
	Gates: { name: "Checks", definition: "Its work is submitted as a pull request, and the required checks run on it." },
	Assay: { name: "Verifying", definition: "An independent verifier is judging its work against its acceptance criteria." },
	Dock: { name: "Awaiting your review", definition: "Verified: its pull request waits for the approver to review and merge it." },
	Main: { name: "Merged", definition: "Its pull request is merged into main." },
	[OFF_THE_LINE]: { name: "Closed, not done", definition: "Closed without its work being merged; it runs no more." },
};

/** A held task waits where it was, but is shown as held: it waits on a halt or a budget, not on its turn. */
export const HELD_TERM: Term = { name: "Held", definition: "Waiting on a halt to be lifted or on budget to free up before it can go on." };

/** The required checks the orchestrator waits on (decision 0007 §4), by the names the log records. */
export const GATE_TERMS: Readonly<Record<string, Term>> = {
	checks: { name: "CI checks", definition: "The repository's required GitHub checks." },
	"secret-scan": { name: "secret scan", definition: "The scan of a task's pull request for secrets and personal data." },
	"gate-list": { name: "list of checks", definition: "Working out which checks a task's kind needs before any of them can be waited on." },
};

/** A required check as the subject of a sentence: "its CI checks", "its secret scan", or "its <name> check" for one the phrasebook doesn't know. */
export function gateWords(gate: string | undefined): string {
	if (gate === undefined || gate === NOT_RECORDED) return "a required check";
	return `its ${GATE_TERMS[gate]?.name ?? `${gate} check`}`;
}

/** A task run by hand, before the orchestrator, that submitted: nothing follows its pull request after that. */
export const HAND_RUN_TERM: Term = { name: "Run by hand", definition: "Hand runs predate the orchestrator, which follows only the tasks it runs: nothing records what happened to a hand run's pull request after it was submitted." };

/** A task whose pull request's squash commit is on main, though the log doesn't record the merge yet. */
export const MERGED_ON_MAIN_TERM: Term = { name: "Merged", definition: "Its pull request's squash commit is on main's first-parent history; the log doesn't record the merge yet." };

/** What main's history or the log says of a task that its state doesn't, as every surface names it. */
export function afterTerm(after: TaskAfter): Term | undefined {
	if (after === null) return undefined;
	return after.kind === "merged on main" ? MERGED_ON_MAIN_TERM : { name: "Run by hand: nothing recorded after submission", definition: HAND_RUN_TERM.definition };
}

/** A task's station as a newcomer reads it: merged or run by hand as `after` says, held when its state is held. */
export function stationTerm(station: Recorded<TaskStation>, state: Recorded<TaskState>, after: TaskAfter = null): Term | undefined {
	const shown = afterTerm(after);
	if (shown !== undefined) return shown;
	if (state !== NOT_RECORDED && state.state === "held") return HELD_TERM;
	return station === NOT_RECORDED ? undefined : STATION_TERMS[station];
}

/** The stations in their order along a lane, in plain words. */
export const STATION_ORDER: readonly Station[] = ["Orders", "Cells", "Gates", "Assay", "Dock", "Main"];

/** Each lamp's plain name and meaning: colour is never the only signal. */
export const LAMP_TERMS: Readonly<Record<LampColor, Term>> = {
	white: { name: "Idle", definition: "No work is under way here, nothing is refused or held, and nothing needs you." },
	green: { name: "Running", definition: "Work is under way, and nothing is wrong." },
	blue: { name: "Needs you", definition: "Something on Home's Needs you list waits on the approver." },
	amber: { name: "Hit a problem", definition: "Something was refused or failed, and the work hasn't got past it yet." },
	red: { name: "Stopped", definition: "A halt, a spent budget or a closed window stops work here." },
};

/** What a criterion's status means, as both surfaces show it. */
export const CRITERION_TERMS: Readonly<Record<"not started" | "in progress" | "built" | "lane closed" | "met", Term>> = {
	"not started": { name: "Not started", definition: "No merged pull request and no task is linked to this criterion yet." },
	"in progress": { name: "In progress", definition: "Some work is linked to this criterion: a merged pull request, or a task that serves it." },
	built: { name: "Built", definition: "Every decision step this criterion cites has a merged pull request that builds it." },
	"lane closed": { name: "Lane closed", definition: "The lane's charter is closed; no status is worked out from its work." },
	met: { name: "Met", definition: "Shown by the approver closing the lane once its criteria are met (L-0008 §4); no surface works it out on its own." },
};

/**
 * A criterion's status as both surfaces word it, with its definition: a closed lane's says the
 * charter's closed date, or, when it records none, where to look. Not recorded when the history
 * can't be read and no task serves it.
 */
export function criterionTerm(closed: Recorded<string> | null, status: Recorded<CriterionStatus>): Term {
	if (status === NOT_RECORDED) return { name: "Not known", definition: "main's history can't be read, and no task serves this criterion, so how far it has come can't be worked out." };
	if (status !== "lane closed") return CRITERION_TERMS[status];
	const term = CRITERION_TERMS["lane closed"];
	if (closed === null || closed === NOT_RECORDED) return { ...term, definition: `${term.definition} Its charter records no closed date: the pull request that closed it is in main's history.` };
	return { ...term, name: `Lane closed ${closed}` };
}

/** How a law is enforced, from its front matter (laws/README.md). */
export const ENFORCEMENT_TERMS: Readonly<Record<string, Term>> = {
	runtime: { name: "Enforced by code", definition: "Code refuses what the law forbids while the factory runs." },
	ci: { name: "Enforced by CI", definition: "A required CI check fails a pull request that breaks the law." },
	review: { name: "Enforced by review", definition: "The approver checks it when reviewing each pull request." },
	advisory: { name: "Advisory", definition: "Nothing enforces it yet: it is followed by agreement." },
};

/** Other words the surfaces use. */
export const OTHER_TERMS: readonly Term[] = [
	{ name: "Lane", definition: "A body of work with its own charter, success criteria, budget and wall-clock window." },
	{ name: "Criterion", definition: "One numbered success criterion of a lane's charter." },
	{ name: "Upkeep", definition: "A task that serves no criterion of its lane." },
	{ name: "Halt", definition: "A stop the approver raises on the factory, a lane or a repository; it holds until an approver lifts it." },
	{ name: "Recorded spend", definition: "What the model proxy recorded as spent; spend made outside it is not counted." },
	{ name: "Wall-clock window", definition: "The weeks a lane or the factory may run tasks; once it closes, every new task is refused." },
	{ name: "Verifier", definition: "An independent agent session that judges a task's work against its acceptance criteria." },
	{ name: "Check", definition: "A required CI job run on a task's pull request; a task moves on only once each passes." },
	{ name: "Supervision", definition: "Until the five laws L-0037 names are enforced, every merge needs the approver." },
	{ name: "Record intact", definition: "The event log's hash chain verifies: no event in it was changed or removed." },
	{ name: "Not recorded", definition: "Nothing in the log or the checkout records it yet: never zero, and never a guess." },
];

/** A task's state in plain words, with its reason when it has one. */
export function stateWords(state: Recorded<TaskState>): string {
	if (state === NOT_RECORDED) return "never recorded by an approver";
	switch (state.state) {
		case "queued":
			return "queued";
		case "held":
			return `held: ${codeWords("task.held", state.code)}`;
		case "working":
			return "a session is working on it";
		case "submitted":
			return "its work is submitted";
		case "gating":
			return "its checks are reporting";
		case "verifying":
			return "the verifier is judging it";
		case "done":
			return "verified; its pull request awaits your review";
		case "closed":
			return state.outcome === "merged" ? "merged" : `closed, not done: ${codeWords("task.closed", state.reason)}`;
	}
}

/** How a doer session ended, which a hand run, a verification and a close also give as their reason. */
const SESSION_ENDS: Readonly<Record<string, string>> = {
	submitted: "it submitted its work",
	no_submission: "the agent stopped without submitting, even after a reminder",
	deadline: "it ran out of time",
	budget: "it ran out of budget",
	halted: "a halt stopped it",
	failed: "it failed to start, or stopped by itself",
	lost: "the orchestrator running it crashed",
	interrupted: "the orchestrator was shut down while it ran",
	lane_window: "its lane's wall-clock window closed",
	factory_window: "the factory's wall-clock window closed",
	closed: "its pull request was merged or closed",
	image_flagged: "the latest security rescan doesn't clear the sandbox images; it waits for one that does",
};

/** How a hand run ended (docs/events.md `task.run_ended`): no orchestrator ran it. */
const RUN_ENDS: Readonly<Record<string, string>> = {
	submitted: "it submitted its work",
	no_submission: "the agent stopped without submitting",
	deadline: "it ran out of time",
	halted: "a halt stopped it",
	failed: "it failed to start, or stopped by itself",
	interrupted: "the run was interrupted",
};

const WINDOWS_AND_BUDGETS: Readonly<Record<string, string>> = {
	halted: "a halt covers its lane or repository",
	lane_window: "its lane's wall-clock window has closed, or the charter gives none",
	factory_window: "the factory's wall-clock window has closed, or none is given",
	lane_budget: "its budget doesn't fit in what remains of its lane's budget",
	factory_budget: "its budget doesn't fit in what remains of the factory's budget",
};

/** Words the scanner and the text checks refuse for. */
const TEXT_CHECKS: Readonly<Record<string, string>> = {
	references: "its text mentioned a person or another repository",
	media: "it showed images or other media",
	secret: "the scanner found a secret or personal data in it",
};

const IMAGE_FLAGS: Readonly<Record<string, string>> = {
	missing: "no security rescan report covers the image",
	old: "the image's rescan report is more than 8 days old",
	critical: "the rescan found critical problems in the image",
	unreadable: "the rescan report couldn't be read for 10 minutes",
};

/**
 * Every refusal and reason code, by the event type that records it: each says, as a clause,
 * what happened. docs/events.md documents them; a test checks each documented one is here.
 */
export const CODE_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	"task.refused": {
		no_criteria: "the task file gives no acceptance criteria",
		undeclared_kind: "its kind is not one the taxonomy declares",
		no_lane: "its lane has no open charter",
		unknown_criterion: "it says it serves a criterion its lane's charter doesn't have",
		reused_id: "another task already uses its id",
		unknown_model: "its model is not in the price policy",
		...WINDOWS_AND_BUDGETS,
		secret: "the scanner found a secret or personal data in the task file",
		base_not_on_main: "its base commit is not on main",
	},
	"task.held": {
		halted: "a halt covers its lane, its repository or the factory",
		lane_budget: "what its next session may spend doesn't fit in what remains of its lane's budget",
		factory_budget: "what its next session may spend doesn't fit in what remains of the factory's budget",
	},
	"task.session_ended": SESSION_ENDS,
	"task.run_ended": RUN_ENDS,
	"task.closed": {
		merged: "its pull request is merged",
		not_done: "it was closed without being done",
		...SESSION_ENDS,
		no_lane: "its lane has no open charter",
		undeclared_kind: "its kind is no longer declared in the taxonomy",
		deadline: "its sessions used all the minutes it was given",
		budget: "its budget has no money or tokens left",
		failed: "its third session failed or was lost",
		closed: "its pull request was closed without merging",
		criteria: "the verifier found a criterion it couldn't check",
		gates: "a required check failed again after its rework session",
		verdict: "the verifier's verdict failed again after its rework session",
		verifier_no_verdict: "the verifier stopped twice without giving a verdict",
		verifier_deadline: "the verifier ran out of time without a verdict",
		verifier_budget: "the verifier ran out of budget without a verdict",
		verifier_failed: "its third verification failed to run or was lost",
		unknown: "its close records no reason",
	},
	"gate.result": {
		passed: "passed",
		failed: "failed",
		timed_out: "didn't finish within the hour it is given",
	},
	"verification.run_refused": {
		invalid: "what it asked to run was not a command",
		busy: "another run of this verification was under way",
		halted: "a halt covers the task",
		minutes: "this verification's run minutes are spent",
		too_many: "it has made every run it may make",
		failed: "the run's sandbox couldn't be started",
	},
	"verification.verdict": {
		pass: "passed",
		fail: "failed",
		criteria: "a criterion couldn't be checked",
		met: "met",
		not_met: "not met",
		not_checkable: "couldn't be checked",
		passed: "passed",
		failed: "failed",
	},
	"verification.verdict_refused": {
		invalid: "it was not a verdict on the task's criteria and checks",
		missing: "it left out a criterion or a check",
		...TEXT_CHECKS,
		halted: "a halt covers the task",
		already: "this verification's verdict was already recorded",
	},
	"verification.ended": {
		...SESSION_ENDS,
		verdict: "the verifier gave its verdict",
		no_verdict: "the verifier stopped twice without giving a verdict",
		halted: "a halt stopped it; it starts again on the same commit once lifted",
		interrupted: "the orchestrator was shut down while it ran; it starts again on the same commit",
		image_flagged: "the latest security rescan doesn't clear the sandbox images; it starts again once one does",
	},
	"launch.refused": {
		halted: "a halt covers its lane or repository",
		image_flagged: "the latest security rescan doesn't clear the sandbox images, or couldn't be read",
		deadline: "its deadline had already passed",
	},
	"interruption.pending": {
		image_flagged: "a sandbox image is flagged by the security rescan, or the rescan report can't be read",
		image_pin_stale: "a sandbox image's pin is more than 31 days old",
		budget_hold: "a task is held because its lane's or the factory's budget can't cover its next session",
		...IMAGE_FLAGS,
	},
	"sandbox.stopped": {
		exited: "it exited",
		stopped: "the launcher stopped it",
		deadline: "its time ran out",
		halted: "a halt stopped it",
		lost: "the orchestrator that started it crashed, and the next one removed it",
	},
	"sandbox.kill_failed": {
		deadline: "stopping it at its deadline",
		stopped: "stopping it at the end of its session",
		halted: "stopping it for a halt",
	},
	"model.call": {
		zero: "the model API answered with an error, so nothing was charged",
		usage: "charged at what the call used",
		reservation: "charged the whole amount reserved for it",
	},
	"model.refused": {
		not_json_object: "the request was not a JSON object",
		field_not_allowed: "the request had a field the proxy doesn't allow",
		model_not_in_policy: "it asked for a model not in the price policy",
		beta_not_listed: "it asked for a beta feature not in the price policy",
		tools_malformed: "its list of tools was malformed",
		server_tool: "it asked for a tool the model provider would run",
		server_block: "it sent content the model provider would have to act on",
		source_not_inline: "it sent content the model provider would have to fetch",
		file_reference: "it referred to an uploaded file",
		max_tokens_invalid: "its token limit was not a positive whole number",
		stream_invalid: "its streaming flag was not true or false",
		number_out_of_range: "it held a number out of range",
		halted: "a halt covers the task's lane or repository",
		over_budget: "the task's, its lane's or the factory's budget can't cover the call",
		count_failed: "counting its tokens failed",
		count_rate_limited: "it counted tokens faster than it may",
	},
	"change.refused": {
		invalid: "its title or description was empty, too long, or had a character not allowed",
		references: "its title, description or a commit message mentioned a person or another repository",
		media: "it embedded images or other media",
		halted: "a halt covers the task",
		empty: "the sandbox had no new commits",
		too_large: "the work was too large",
		bundle: "the work couldn't be packaged from the sandbox",
		not_on_base: "the work doesn't build on the task's base commit",
		author: "a commit was not authored by the factory's bot",
		headers: "a commit had a header that is not allowed",
		codeowners: "the base commit's CODEOWNERS file couldn't be read exactly",
		workflows: "it changed a CI workflow or action",
		writes: "it changed a file its kind of task may not write",
		lockfile: "a package file still names the sandbox's gateway",
		secret: "the scanner found a secret or personal data in it",
		not_fast_forward: "the task's branch has commits the work doesn't build on",
		pull_request_ended: "its pull request was already merged or closed, and a task gets only one",
	},
	"change.conflicted": {
		conflict: "merging main into it conflicts",
		codeowners: "the base commit's CODEOWNERS file couldn't be read exactly",
		workflows: "merging main into it would change a CI workflow or action",
		writes: "merging main into it would change a file its kind of task may not write",
		media: "merging main into it would make a page show an outside image",
	},
	"approval.request_refused": {
		halted: "a halt covers the task's lane or repository",
		too_many: "the task already has 5 requests open",
		...TEXT_CHECKS,
		references: "the request's text mentioned a person or another repository",
		secret: "the scanner found a secret or personal data in the request's text",
	},
	"reserved.failed": {
		expired: "the approval's date passed before it was carried out",
		failed: "carrying it out failed",
		session_ended: "the task's session ended before it was carried out; the task can ask again",
	},
};

/** A code as a clause: the phrasebook's, or, for one it doesn't know, the code itself, said to be unknown. */
export function codeWords(type: string, code: Recorded<string> | undefined): string {
	if (code === undefined || code === NOT_RECORDED) return "no reason is recorded";
	return CODE_WORDS[type]?.[code] ?? `a reason this console has no words for (${code})`;
}

/** Each event type: its plain name, what it means, and the sentence one says. */
export interface EventTerm extends Term {
	readonly sentence: (event: LoggedEvent) => string;
}

/** A verifier session's id, `<task>--v<n>`, or one of its runs', `<task>--v<n>--r<m>` (decision 0007 §4). */
export const VERIFIER_ID = /^(.+?)--v(\d+)(?:--r(\d+))?$/;

/** The task a task, verifier session or run id belongs to. */
export function taskOf(id: string): string {
	return VERIFIER_ID.exec(id)?.[1] ?? id;
}

/** Who an event is about: its task, the task's verifier or a verifier's run, or the factory. */
function who(event: LoggedEvent): string {
	if (event.task === null) return "The factory";
	const verifier = VERIFIER_ID.exec(event.task);
	if (verifier === null) return event.task;
	return verifier[3] === undefined ? `${verifier[1]}'s verifier` : `A command the verifier of ${verifier[1]} ran`;
}

function payloadOf(event: LoggedEvent): Readonly<Record<string, unknown>> {
	return isRecord(event.payload) ? event.payload : {};
}

function str(event: LoggedEvent, key: string): string | undefined {
	const value = payloadOf(event)[key];
	return typeof value === "string" && value !== "" ? value : undefined;
}

function num(event: LoggedEvent, key: string): number | undefined {
	const value = payloadOf(event)[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A pull request as a sentence names it: its number, not its address (lane-0003 criterion 5). */
export function pullRequestWords(url: string | undefined): string {
	const number = url === undefined ? undefined : /\/pull\/(\d+)$/.exec(url)?.[1];
	return number === undefined ? "its pull request" : `pull request #${number}`;
}

/** Words as the start of a sentence: their first letter in capitals. */
export function sentenceCase(words: string): string {
	return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** The approvals issue an event names, or "an approvals issue" when it names none. */
function issueOf(event: LoggedEvent): string {
	const issue = num(event, "issue");
	return issue === undefined ? "an approvals issue" : `approvals issue #${issue}`;
}

/** The halt scope an event names, in plain words. */
function scopeOf(event: LoggedEvent): string {
	const scope = str(event, "scope");
	return scope === undefined ? "a scope it doesn't name" : scopeWords(scope);
}

/** A halt scope in plain words. */
export function scopeWords(scope: string): string {
	if (scope === "factory") return "the whole factory";
	if (scope.startsWith("lane:")) return `lane ${scope.slice(5)}`;
	if (scope.startsWith("repo:")) return `repository ${scope.slice(5)}`;
	return scope;
}

function code(event: LoggedEvent, key = "code"): string {
	return codeWords(event.type, str(event, key));
}

/** "session 2", or "a session" when the event gives no number. */
function numbered(event: LoggedEvent, key: string, noun: string): string {
	const value = num(event, key);
	return value === undefined ? `a ${noun}` : `${noun} ${value}`;
}

function purposeWords(purpose: string | undefined): string {
	return purpose === undefined ? "" : (({ work: " to do the work", rework: " to rework it", conflict: " to resolve a conflict with main", retry: " to retry", verification: " for the verifier", run: " for a verifier's command" }) as Record<string, string>)[purpose] ?? "";
}

function actionWords(event: LoggedEvent): string {
	try {
		return describeAction(parseAction(payloadOf(event).action));
	} catch {
		return "a reserved action";
	}
}

/** Every event type docs/events.md lists, in its order. */
export const EVENT_TERMS: Readonly<Record<string, EventTerm>> = {
	"task.refused": { name: "Task refused", definition: "A task file was checked and refused, so the task was never recorded.", sentence: e => `${who(e)} was refused, so never recorded: ${code(e)}.` },
	"task.recorded": { name: "Task recorded", definition: "The approver recorded a task for the orchestrator to run.", sentence: e => `${e.actor} recorded the task ${e.task ?? ""}.` },
	"task.session_started": {
		name: "Session started",
		definition: "The orchestrator started an agent session on a task.",
		sentence: e => `${who(e)}: ${numbered(e, "session", "session")} started${purposeWords(str(e, "purpose"))}.`,
	},
	"task.session_ended": { name: "Session ended", definition: "An agent session on a task ended.", sentence: e => `${who(e)}: ${numbered(e, "session", "session")} ended: ${code(e, "reason")}.` },
	"task.held": { name: "Task held", definition: "The orchestrator holds a task until a halt is lifted or budget frees up.", sentence: e => `${who(e)} was held: ${code(e)}.` },
	"task.closed": {
		name: "Task closed",
		definition: "The orchestrator closed a task for good.",
		sentence: e => (str(e, "outcome") === "merged" ? `${who(e)} was closed: its pull request was merged.` : `${who(e)} was closed without being done: ${code(e, "reason")}.`),
	},
	"task.run_ended": { name: "Hand run ended", definition: "A task run by hand, before the orchestrator, ended.", sentence: e => `${who(e)}: a hand run ended: ${code(e, "reason")}.` },
	"gate.result": { name: "Check result", definition: "A required check on a task's pull request finished.", sentence: e => `${who(e)}: ${gateWords(str(e, "gate"))} ${code(e, "result")}.` },
	"verification.started": { name: "Verification started", definition: "An independent verifier started judging a task's work.", sentence: e => `${who(e)}: ${numbered(e, "verification", "verification")} started.` },
	"verification.run": {
		name: "Verifier ran a command",
		definition: "The verifier ran a command in a sandbox of its own, such as the tests.",
		sentence: e => {
			const exit = payloadOf(e).exit_code;
			const how = payloadOf(e).timed_out === true ? "it timed out" : exit === 0 ? "it succeeded" : typeof exit === "number" ? `it failed with exit code ${exit}` : "it was stopped";
			return `${who(e)}: the verifier ran a command${num(e, "run") === undefined ? "" : ` (run ${num(e, "run")})`}; ${how}.`;
		},
	},
	"verification.run_refused": { name: "Verifier's command refused", definition: "A command the verifier asked to run was refused.", sentence: e => `${who(e)}: a command the verifier asked to run was refused: ${code(e)}.` },
	"verification.verdict": {
		name: "Verdict",
		definition: "The verifier's verdict on a task's work, posted on its pull request.",
		sentence: e => {
			const criteria = payloadOf(e).criteria;
			const met = Array.isArray(criteria) ? `, ${criteria.filter(value => value === "met").length} of ${criteria.length} criteria met` : "";
			return `${who(e)}: the verifier's verdict: ${code(e, "outcome")}${met}.`;
		},
	},
	"verification.verdict_refused": { name: "Verdict refused", definition: "A verdict the verifier gave was refused, and not posted.", sentence: e => `${who(e)}: a verdict the verifier gave was refused: ${code(e)}.` },
	"verification.ended": { name: "Verification ended", definition: "A verifier session ended.", sentence: e => `${who(e)}: ${numbered(e, "verification", "verification")} ended: ${code(e, "reason")}.` },
	"task.verified": { name: "Task verified", definition: "A task's work passed its checks and its verdict; its pull request awaits the approver.", sentence: e => `${who(e)} was verified, and its pull request went to you for review.` },
	"launch.refused": { name: "Launch refused", definition: "A session's sandbox was not launched.", sentence: e => `${who(e)}: a session was not launched: ${code(e)}.` },
	"image.pin_stale": {
		name: "Image pin out of date",
		definition: "A sandbox image's pin is more than 31 days old; tasks still start.",
		sentence: e => `The ${str(e, "image") ?? "sandbox"} image's pin was ${num(e, "age_days") ?? "more than 31"} days old.`,
	},
	"interruption.pending": { name: "Decision asked for", definition: "The factory asks the approver to decide something.", sentence: e => `The factory asked you to decide: ${code(e, "category")}.` },
	"images.cleared": { name: "Images cleared", definition: "A security rescan cleared the sandbox images, so sessions may start.", sentence: () => "A security rescan cleared the sandbox images." },
	"sandbox.started": { name: "Sandbox started", definition: "A sandbox started for a session.", sentence: e => `${who(e)}: a sandbox started${purposeWords(str(e, "purpose"))}.` },
	"sandbox.stopped": { name: "Sandbox stopped", definition: "A session's sandbox stopped.", sentence: e => `${who(e)}: its sandbox stopped: ${code(e, "reason")}.` },
	"sandbox.kill_failed": { name: "Sandbox didn't stop", definition: "A sandbox did not stop after three tries; it stays a problem while the task is open.", sentence: e => `${who(e)}: its sandbox didn't stop after three tries, ${code(e, "reason")}.` },
	"model.reserved": { name: "Model call reserved", definition: "The model proxy set aside budget for a model call.", sentence: e => `${who(e)}: budget was set aside for a model call.` },
	"model.call": {
		name: "Model call",
		definition: "A model call went through the model proxy, and its spend was recorded.",
		sentence: e => {
			const cost = num(e, "cost_nano_usd");
			return `${who(e)}: a model call; recorded spend ${cost === undefined ? "not recorded" : `$${(cost / 1_000_000_000).toFixed(2)}`}.`;
		},
	},
	"model.refused": { name: "Model call refused", definition: "The model proxy refused a model call.", sentence: e => `${who(e)}: a model call was refused: ${code(e)}.` },
	"change.refused": { name: "Submission refused", definition: "The control plane refused to publish a task's work.", sentence: e => `${who(e)}: its work was not submitted: ${code(e)}.` },
	"change.pushed": { name: "Work pushed", definition: "A task's work was pushed to its branch.", sentence: e => `${who(e)}: its work was pushed to its branch.` },
	"change.submitted": { name: "Work submitted", definition: "A task's work was submitted as a pull request.", sentence: e => `${who(e)}: its work was submitted as ${pullRequestWords(str(e, "pull_request"))}.` },
	"change.delivered": { name: "Main delivered", definition: "main was delivered into a running session, at the agent's request.", sentence: e => `${who(e)}: main was delivered into its session.` },
	"change.synced": { name: "Branch caught up", definition: "A task's branch was brought up to date with main.", sentence: e => `${who(e)}: its branch was brought up to date with main.` },
	"change.conflicted": { name: "Conflict with main", definition: "A task's branch can't be brought up to date with main cleanly.", sentence: e => `${who(e)}: its branch couldn't be brought up to date with main: ${code(e, "reason")}.` },
	"change.merged": { name: "Pull request merged", definition: "A task's pull request was merged.", sentence: e => `${who(e)}: ${pullRequestWords(str(e, "pull_request"))} was merged.` },
	"change.closed": { name: "Pull request closed", definition: "A task's pull request was closed without merging.", sentence: e => `${who(e)}: ${pullRequestWords(str(e, "pull_request"))} was closed without merging.` },
	"change.commented": { name: "Closing comment", definition: "The factory said on a closed task's pull request that it is no longer kept up to date.", sentence: e => `${who(e)}: the factory commented on ${pullRequestWords(str(e, "pull_request"))} that the task is closed.` },
	"approval.request_refused": { name: "Approval request refused", definition: "An agent's request for approval was refused before reaching the approver.", sentence: e => `${who(e)}: its request for approval was refused: ${code(e)}.` },
	"approval.requested": {
		name: "Approval requested",
		definition: "An agent asks the approver to approve a reserved action, on an approvals issue.",
		sentence: e => `${who(e)} asked you to approve: ${actionWords(e)}${num(e, "issue") === undefined ? "" : ` (approvals issue #${num(e, "issue")})`}.`,
	},
	"approval.granted": { name: "Approval granted", definition: "The approver approved a request.", sentence: e => `${e.actor} approved ${who(e)}'s request${str(e, "until") === undefined ? "" : ` until ${str(e, "until")}`}.` },
	"approval.refused": { name: "Approval refused", definition: "The approver refused a request.", sentence: e => `${e.actor} refused ${who(e)}'s request.` },
	"approval.withdrawn": { name: "Refusal withdrawn", definition: "An approver withdrew an earlier refusal.", sentence: e => `${e.actor} withdrew a refusal of ${who(e)}'s request.` },
	"approval.blocked": { name: "Approval blocked", definition: "An approval was stopped by another approver's standing refusal.", sentence: e => `An approval of ${who(e)}'s request was blocked by another approver's refusal.` },
	"reserved.taken": { name: "Approved action carried out", definition: "The factory carried out an approved request.", sentence: e => `${who(e)}: its approved request was carried out.` },
	"reserved.failed": { name: "Approved action not carried out", definition: "An approved request will not be carried out.", sentence: e => `${who(e)}: its approved request was not carried out: ${code(e)}.` },
	"approvals.closed": { name: "Approvals issue closed", definition: "The approvals channel closed an issue it had opened.", sentence: e => `${sentenceCase(issueOf(e))} was closed.` },
	"interruption.delivered": { name: "Decision delivered", definition: "The approvals channel opened an issue asking the approver to decide.", sentence: e => `You were asked to decide on ${issueOf(e)}.` },
	"halt.reported": { name: "Halt reported", definition: "The approvals channel opened an issue for a halt in force, where it can be lifted.", sentence: e => `The halt of ${scopeOf(e)} was reported on ${issueOf(e)}.` },
	"halt.raised": {
		name: "Halt raised",
		definition: "Someone on the approver roster stopped the factory, a lane or a repository.",
		sentence: e => `${e.actor} raised a halt of ${scopeOf(e)}${str(e, "reason") === undefined ? "" : `: “${str(e, "reason")}”`}.`,
	},
	"halt.lifted": { name: "Halt lifted", definition: "An approver lifted a halt.", sentence: e => `${e.actor} lifted the halt of ${scopeOf(e)}.` },
};

/** What an event says, as a sentence. A type the phrasebook doesn't know says so, with its name. */
export function eventSentence(event: LoggedEvent): string {
	return EVENT_TERMS[event.type]?.sentence(event) ?? `An event this console has no words for was recorded (${event.type}).`;
}

/** An event type's plain name and definition; a type it doesn't know is named as the log names it. */
export function eventTerm(type: string): Term {
	return EVENT_TERMS[type] ?? { name: type, definition: "An event type this console has no words for." };
}

/**
 * The event types Home's Recently lists (decision 0008 §1): a task's lifecycle; its work submitted, its pull
 * request merged, closed or in conflict with main; check results; verdicts; approvals; interruptions; halts.
 * Never model calls, sandboxes, reserved actions, pushes or the commands a verifier runs.
 */
export const NOTABLE_TYPES: readonly string[] = [
	"task.refused",
	"task.recorded",
	"task.session_started",
	"task.session_ended",
	"task.held",
	"task.closed",
	"task.run_ended",
	"task.verified",
	"change.submitted",
	"change.merged",
	"change.closed",
	"change.conflicted",
	"gate.result",
	"verification.verdict",
	"approval.request_refused",
	"approval.requested",
	"approval.granted",
	"approval.refused",
	"approval.withdrawn",
	"approval.blocked",
	"approvals.closed",
	"interruption.pending",
	"images.cleared",
	"halt.reported",
	"halt.raised",
	"halt.lifted",
];

/** Home's headline: how many things need the approver. */
export function headline(count: number): string {
	return count === 0 ? "Nothing needs you" : `${count} ${count === 1 ? "thing needs" : "things need"} you`;
}

/** How long something has been where it is, in the largest two units that say it: "4 minutes", "2 hours 5 minutes", "3 days 1 hour". */
export function elapsedWords(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	const unit = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
	if (minutes < 1) return "less than a minute";
	if (minutes < 60) return unit(minutes, "minute");
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 === 0 ? unit(hours, "hour") : `${unit(hours, "hour")} ${unit(minutes % 60, "minute")}`;
	const days = Math.floor(hours / 24);
	return hours % 24 === 0 ? unit(days, "day") : `${unit(days, "day")} ${unit(hours % 24, "hour")}`;
}

/** What the note under Waiting to start says: the log records no orchestrator starting or stopping, so Home says nothing of whether one runs. */
export const QUEUED_NOTE = "Queued tasks start when the orchestrator runs (bun src/orchestrator/cli.ts start).";

/** What a log or checkout that can't be read means for the approver: it needs them, and nothing else can be shown. */
export function unreadableWords(part: "log" | "checkout"): string {
	return part === "log" ? "The event log can't be read, so nothing the factory recorded can be shown." : "The checkout can't be read, so no charter, law or decision can be shown.";
}

/** Whose budget or window a scope's is: the factory's, or a lane's by its title. */
function whose(scope: string, title: Recorded<string>): string {
	if (scope === "factory") return "The factory's";
	return `The ${title === NOT_RECORDED ? scopeWords(scope) : `${title} lane`}'s`;
}

/** Which part of a spent budget is spent: its money, its tokens, or both. */
function spentWords(budget: BudgetGauge): string {
	const money = budget.remaining.nanoUsd <= 0;
	const tokens = budget.remaining.tokens <= 0;
	return money && tokens ? "money and token budget are" : money ? "money budget is" : "token budget is";
}

/**
 * One thing that needs the approver, as the sentence that leads its item on Home and in `factctl home`.
 * What it shows besides, the title, the criteria met and the spend, each surface draws from the item.
 */
export function needsYouSentence(item: NeedsYouItem): string {
	switch (item.kind) {
		case "review":
			return `${sentenceCase(item.pullRequest === NOT_RECORDED ? `the pull request of ${item.task}` : pullRequestWords(item.pullRequest))} is verified and awaits your review.`;
		case "approval":
			return `${item.task} asks you to approve: ${item.action}.`;
		case "interruption":
			return item.category === "budget_hold"
				? `${whose(item.reference === NOT_RECORDED ? "factory" : item.reference, NOT_RECORDED)} budget can't cover the next session of ${item.held.length === 1 ? "a task, which is" : `${item.held.length} tasks, which are`} held until an approver decides.`
				: `You are asked to decide: ${codeWords("interruption.pending", item.category)}.`;
		case "halt":
			return `A halt of ${scopeWords(item.scope)} is in force, since ${localTime(item.ts)}. It is lifted on the approval channel: reply /lift on its approvals issue.`;
		case "held":
			return `${item.task} is held: ${codeWords("task.held", item.code)}. Only an approver can raise the budget.`;
		case "lane_built":
			return `${item.title === NOT_RECORDED ? item.lane : item.title}: all ${item.criteria} criteria built. Close the lane once you've checked they're met.`;
		case "budget_spent":
			return `${whose(item.scope, item.title)} ${spentWords(item.budget)} spent.`;
		case "window":
			return item.window === NOT_RECORDED
				? `${whose(item.scope, item.title)} wall-clock window is not given, so every task for it is refused.`
				: `${whose(item.scope, item.title)} wall-clock window closed on ${item.window.closes}, so every task for it is refused.`;
		case "chain_broken":
			return `The event log's record is broken at event ${item.seq}: its hash chain doesn't verify, so an event in it was changed or removed.`;
	}
}

/**
 * An off-normal event as a task's lamp says it (decision 0008 §2): what happened, and what gets
 * the task past it, so the sentence says whether it still matters. The subject is the task.
 */
export const PROBLEM_WORDS: Readonly<Record<string, (event: LoggedEvent) => string>> = {
	"launch.refused": e => `A session was not launched: ${code(e)}. This clears once a session starts.`,
	"image.pin_stale": e => `The ${str(e, "image") ?? "sandbox"} image's pin is out of date. This clears once a session starts.`,
	"change.refused": e => `Its work was not submitted: ${code(e)}. This clears once it submits work, asks for approval or gets a verdict.`,
	"model.refused": e => `A model call was refused: ${code(e)}. This clears once it submits work, asks for approval or gets a verdict.`,
	"approval.request_refused": e => `Its request for approval was refused before it reached you: ${code(e)}. This clears once it submits work, asks again or gets a verdict.`,
	"verification.run_refused": e => `A command its verifier asked to run was refused: ${code(e)}. This clears once the verifier gives a verdict.`,
	"verification.verdict_refused": e => `A verdict its verifier gave was refused: ${code(e)}. This clears once the verifier gives one that is accepted.`,
	"change.conflicted": e => `Its branch can't be brought up to date with main: ${code(e, "reason")}. This clears once its branch catches up with main or it submits work again.`,
	"sandbox.kill_failed": e => `Its sandbox didn't stop after three tries, ${code(e, "reason")}. This stays while the task is open.`,
};

/**
 * A task in one sentence, the lead of its page and its `factctl` text: where it is, and for a
 * verified task how many of its criteria the verdict found met.
 */
export function taskLead(task: TaskProjection): string {
	const { state, recorded } = task;
	if (recorded === NOT_RECORDED || state === NOT_RECORDED) return "No approver recorded this task, so it never ran.";
	const pullRequest = task.pullRequest === NOT_RECORDED ? "its pull request" : pullRequestWords(task.pullRequest);
	if (task.after?.kind === "merged on main") return `Merged: the squash commit of pull request #${task.after.number} is on main.`;
	if (task.after?.kind === "run by hand") return `Run by hand: its work was submitted as ${pullRequest}, and nothing records what happened after.`;
	switch (state.state) {
		case "done": {
			const met = recorded.acceptance.filter(criterion => criterion.verdict !== NOT_RECORDED && criterion.verdict.value === "met").length;
			return `Verified: ${met} of ${recorded.acceptance.length} criteria met. ${sentenceCase(pullRequest)} awaits your review.`;
		}
		case "submitted":
			return `Its work is submitted as ${pullRequest}.`;
		case "gating":
			return `Its work is submitted as ${pullRequest}, and its checks are reporting.`;
		case "closed":
			return state.outcome === "merged" ? `Merged: ${pullRequest} is in main.` : `${sentenceCase(stateWords(state))}.`;
		default:
			return `${sentenceCase(stateWords(state))}.`;
	}
}

/** A time as the approver reads it: the date and minute in this machine's time zone, named. Projections keep ISO times in UTC. */
export function localTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const format = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });
	const part = Object.fromEntries(format.formatToParts(date).map(entry => [entry.type, entry.value]));
	return `${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute} ${part.timeZoneName}`;
}

/** The glossary the Rulebook lists: every plain term, by what it names. */
export function glossary(): readonly { readonly title: string; readonly terms: readonly (Term & { readonly internal?: string })[] }[] {
	return [
		// Stations and lamps are shown by their plain names only (decision 0008 §2): their internal names stay in the JSON and decisions 0005 and 0007.
		{ title: "Where a task is", terms: [...STATION_ORDER.map(station => STATION_TERMS[station]), HELD_TERM, STATION_TERMS[OFF_THE_LINE]] },
		{ title: "Lamps", terms: (["white", "green", "amber", "blue", "red"] as const).map(color => LAMP_TERMS[color]) },
		{ title: "How far a criterion has come", terms: Object.entries(CRITERION_TERMS).map(([internal, term]) => ({ ...term, internal })) },
		{ title: "How a law is enforced", terms: Object.entries(ENFORCEMENT_TERMS).map(([internal, term]) => ({ ...term, internal })) },
		{ title: "Required checks", terms: Object.entries(GATE_TERMS).map(([internal, term]) => ({ ...term, internal })) },
		{ title: "Other words", terms: [...OTHER_TERMS, HAND_RUN_TERM] },
		{ title: "What the log records", terms: Object.entries(EVENT_TERMS).map(([internal, term]) => ({ name: term.name, definition: term.definition, internal })) },
	];
}
