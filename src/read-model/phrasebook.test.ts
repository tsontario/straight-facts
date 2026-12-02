import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JsonValue } from "../event-log/canonical-json";
import type { LoggedEvent } from "../event-log/event-log";
import { CODE_WORDS, codeWords, EVENT_TERMS, eventSentence, LAMP_TERMS, localTime, STATION_TERMS } from "./phrasebook";

const EVENTS_MD = join(import.meta.dir, "..", "..", "docs", "events.md");

/** The payload fields whose documented values are codes or reasons, each of which the phrasebook words. */
const CODE_FIELDS = ["code", "reason", "outcome", "result", "category", "flag", "settled"];

/**
 * Words docs/events.md quotes inside a code's row that are not values of it: another field's
 * name, a GitHub conclusion, a branch or a criterion's value in passing.
 */
const QUOTED_NOT_CODES: Readonly<Record<string, readonly string[]>> = {
	"task.closed": ["deadline_minutes", "ci", "not_checkable"],
	"gate.result": ["success"],
	"sandbox.kill_failed": ["reason"],
	"model.refused": ["count", "count_tokens"],
	"change.conflicted": ["main"],
};

/**
 * Every event type docs/events.md documents, each `### \`type\`` heading, with the values it
 * documents for its code and reason fields: in the field's table row, and in the lists of
 * values (`- \`value\`: …`) under the heading.
 */
async function documented(): Promise<Map<string, Set<string>>> {
	const text = await Bun.file(EVENTS_MD).text();
	const types = new Map<string, Set<string>>();
	for (const section of text.split(/^### /m).slice(1)) {
		const type = /^`([a-z_]+\.[a-z_]+)`/.exec(section)?.[1];
		if (type === undefined) continue;
		const codes = new Set<string>();
		for (const line of section.split("\n")) {
			const row = /^\| `([a-z_]+)` \|[^|]*\|(.*)\|\s*$/.exec(line);
			if (row !== null && CODE_FIELDS.includes(row[1] as string)) for (const match of (row[2] as string).matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)) codes.add(match[1] as string);
			const item = /^- ((?:`[a-z_]+`(?:, | or )?)+)/.exec(line);
			if (item !== null) for (const match of (item[1] as string).matchAll(/`([a-z_]+)`/g)) codes.add(match[1] as string);
		}
		for (const quoted of QUOTED_NOT_CODES[type] ?? []) codes.delete(quoted);
		types.set(type, codes);
	}
	return types;
}

const event = (type: string, payload: JsonValue, task: string | null = "t-1"): LoggedEvent => ({ seq: 7, id: "e", ts: "2026-12-01T15:43:00.000Z", type, actor: "control-plane", lane: "lane-a", task, payload, prevHash: "", hash: "" });

describe("the phrasebook", () => {
	test("has a name, a definition and a sentence for every event type docs/events.md documents, and for every code and reason value it documents", async () => {
		const docs = await documented();
		// The parse found the log's documented types, and the codes of the ones that carry them.
		expect(docs.size).toBeGreaterThanOrEqual(47);
		expect(docs.get("task.refused")).toContain("base_not_on_main");
		expect(docs.get("change.refused")).toContain("pull_request_ended");
		expect(docs.get("launch.refused")).toEqual(new Set(["halted", "image_flagged", "deadline"]));
		const missingTypes = [...docs.keys()].filter(type => EVENT_TERMS[type] === undefined);
		const missingCodes = [...docs].flatMap(([type, codes]) => [...codes].filter(code => CODE_WORDS[type]?.[code] === undefined).map(code => `${type}: ${code}`));
		expect({ missingTypes, missingCodes }).toEqual({ missingTypes: [], missingCodes: [] });
		for (const [type, term] of Object.entries(EVENT_TERMS)) {
			expect([type, term.name !== "" && term.definition.endsWith(".")]).toEqual([type, true]);
			// Each type's sentence ends as a sentence, from a payload with nothing in it as from a full one; a task's id may lead it.
			const said = eventSentence(event(type, {}));
			expect([type, /^[A-Za-z@].*[.”]$/.test(said), said.includes("undefined")]).toEqual([type, true, false]);
		}
	});

	test("says what a code means, in words, and names a code it has no words for", () => {
		expect(eventSentence(event("approval.request_refused", { code: "references" }, "t-tests-0001"))).toBe(
			"t-tests-0001: its request for approval was refused: the request's text mentioned a person or another repository.",
		);
		expect(eventSentence(event("verification.verdict", { outcome: "pass", criteria: ["met", "met", "met"] }))).toBe("t-1: the verifier's verdict: passed, 3 of 3 criteria met.");
		expect(eventSentence(event("verification.verdict", { outcome: "fail", criteria: ["met", "not_met", "not_checkable"] }))).toMatch(/, 1 of 3 criteria met\.$/);
		expect(eventSentence(event("sandbox.started", { purpose: "run" }, "t-1--v1--r2"))).toBe("A command the verifier of t-1 ran: a sandbox started for a verifier's command.");
		expect(eventSentence(event("halt.raised", { scope: "lane:lane-a", reason: "beta misbehaves" }, null))).toBe("control-plane raised a halt of lane lane-a: “beta misbehaves”.");
		expect(codeWords("change.refused", "a_new_code")).toBe("a reason this console has no words for (a_new_code)");
		expect(codeWords("change.refused", "not recorded")).toBe("no reason is recorded");
		expect(eventSentence(event("brand.new", {}))).toBe("An event this console has no words for was recorded (brand.new).");
	});

	test("names every station and lamp in plain words, none by its internal name", () => {
		const names = [...Object.values(STATION_TERMS), ...Object.values(LAMP_TERMS)].map(term => term.name);
		expect(names).toEqual(["Queued", "Working", "Checks", "Verifying", "Awaiting your review", "Merged", "Closed, not done", "Idle", "Running", "Needs you", "Hit a problem", "Stopped"]);
		for (const term of [...Object.values(STATION_TERMS), ...Object.values(LAMP_TERMS)]) expect(term.definition.length).toBeGreaterThan(20);
	});

	test("gives a time in this machine's time zone, named", () => {
		const zone = process.env.TZ;
		try {
			process.env.TZ = "America/Toronto";
			expect(localTime("2026-12-01T15:43:00.000Z")).toBe("2026-12-01 10:43 EST");
			process.env.TZ = "UTC";
			expect(localTime("2026-12-01T15:43:00.000Z")).toBe("2026-12-01 15:43 UTC");
		} finally {
			if (zone === undefined) delete process.env.TZ;
			else process.env.TZ = zone;
		}
	});

	test("says what an event recorded, in the past tense: it may no longer hold", () => {
		expect(eventSentence(event("task.verified", { head: "h", verification: 1 }))).toBe("t-1 was verified, and its pull request went to you for review.");
		expect(eventSentence(event("approval.requested", { request: "r", issue: 4, action: "x" }))).toStartWith("t-1 asked you to approve: ");
		expect(eventSentence(event("task.held", { code: "halted" }))).toBe("t-1 was held: a halt covers its lane, its repository or the factory.");
		expect(eventSentence(event("image.pin_stale", { image: "sandbox", age_days: 40 }))).toBe("The sandbox image's pin was 40 days old.");
		expect(eventSentence(event("interruption.pending", { category: "image_pin_stale" }))).toStartWith("The factory asked you to decide: ");
		expect(eventSentence(event("task.closed", { outcome: "merged", reason: "merged" }))).toBe("t-1 was closed: its pull request was merged.");
		expect(eventSentence(event("change.conflicted", { reason: "conflict" }))).toStartWith("t-1: its branch couldn't be brought up to date with main: ");
	});

	test("says only what was recorded of how a session or hand run ended", () => {
		// A failed or lost session may be the third, which closes the task: no sentence says it is retried.
		for (const reason of ["failed", "lost"]) expect(eventSentence(event("task.session_ended", { reason }))).not.toContain("retried");
		// A hand run had no orchestrator.
		for (const reason of ["failed", "interrupted"]) {
			const said = eventSentence(event("task.run_ended", { reason }));
			expect([said.includes("retried"), said.includes("orchestrator")]).toEqual([false, false]);
		}
		expect(eventSentence(event("task.run_ended", { reason: "interrupted" }))).toBe("t-1: a hand run ended: the run was interrupted.");
	});

	test("says a model call's spend is not recorded when its cost is missing, never $0.00", () => {
		expect(eventSentence(event("model.call", {}))).toBe("t-1: a model call; recorded spend not recorded.");
		expect(eventSentence(event("model.call", { cost_nano_usd: 390_000_000 }))).toBe("t-1: a model call; recorded spend $0.39.");
	});

	test("calls a lamp idle only when nothing is under way, refused, held or waiting on a decision", () => {
		expect(LAMP_TERMS.white).toEqual({ name: "Idle", definition: "No work is under way here, and nothing is refused, held or asks you to decide." });
	});
});
