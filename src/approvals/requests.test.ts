import { expect, test } from "bun:test";
import { parseReply, unexpired } from "./replies";
import { RequestError, parseRequest } from "./requests";

const base = { decision: "d", options: ["a", "b"], recommendation: "r", evidence: "e", action: { kind: "budget_raise", money_usd: 1.5, tokens: 10 } };

test("reads a request's action exactly, and refuses anything else the model sends", () => {
	expect(parseRequest(base).action).toEqual({ kind: "budget_raise", moneyUsd: 1.5, tokens: 10 });
	expect(parseRequest({ ...base, action: { kind: "network_widen", hosts: ["registry.yarnpkg.com"], methods: ["GET"] } }).action).toEqual({
		kind: "network_widen",
		hosts: ["registry.yarnpkg.com"],
		methods: ["GET"],
		readOnly: [],
	});
	const refused = [
		null,
		{ ...base, options: ["only one"] },
		{ ...base, options: ["1", "2", "3", "4", "5", "6", "7"] },
		{ ...base, decision: "" },
		{ ...base, decision: "x".repeat(501) },
		{ ...base, evidence: "a\u0000b" },
		{ ...base, action: { kind: "delete_branch" } },
		{ ...base, action: { kind: "budget_raise", money_usd: 0, tokens: 0 } },
		{ ...base, action: { kind: "budget_raise", money_usd: -1, tokens: 1 } },
		{ ...base, action: { kind: "budget_raise", money_usd: 1_000.01, tokens: 1 } },
		{ ...base, action: { kind: "budget_raise", money_usd: 1, tokens: 1.5 } },
		{ ...base, action: { kind: "network_widen", hosts: [] } },
		{ ...base, action: { kind: "network_widen", hosts: ["a b"] } },
		{ ...base, action: { kind: "network_widen", hosts: Array.from({ length: 21 }, (_, index) => `h${index}.example.com`) } },
		// Wildcards, and anything the gateway itself would refuse to load.
		{ ...base, action: { kind: "network_widen", hosts: ["*"] } },
		{ ...base, action: { kind: "network_widen", hosts: ["*.example.com"] } },
		{ ...base, action: { kind: "network_widen", hosts: ["Registry.example.com"] } },
		{ ...base, action: { kind: "network_widen", hosts: ["registry.example.com"], methods: ["TRACE"] } },
		{ ...base, action: { kind: "network_widen", read_only: ["registry.example.com"] } },
	];
	for (const args of refused) expect(() => parseRequest(args)).toThrow(RequestError);
	expect(parseRequest({ ...base, action: { kind: "budget_raise", money_usd: 1_000, tokens: 1_000_000_000 } }).action).toMatchObject({ moneyUsd: 1_000 });
});

test("reads only the first line of a reply, and only a real date within a year", () => {
	const now = new Date("2026-12-01T12:00:00Z");
	expect(parseReply("\n  /approve until 2026-12-01\nthanks", now)).toEqual({ command: "approve", until: "2026-12-01" });
	// An approval runs to the end of its day, so from noon on 1 December the last date within 366 days is a year on.
	expect(parseReply("/approve until 2027-12-01", now)).toEqual({ command: "approve", until: "2027-12-01" });
	for (const command of ["refuse", "withdraw", "lift"] as const) expect(parseReply(`/${command}`, now)).toEqual({ command });
	// 2027 is no leap year: JavaScript would read 29 February as 1 March.
	for (const body of ["/approve until 2026-11-30", "/approve until 2027-12-02", "/approve until 2027-02-29", "/approve", "/approve until tomorrow", "please /refuse", "ok\n/refuse", "/refuse now", "/Approve until 2026-12-15"]) {
		expect(parseReply(body, now)).toBeUndefined();
	}
	expect([unexpired("2026-12-01", new Date("2026-12-01T23:59:59Z")), unexpired("2026-12-01", new Date("2026-12-02T00:00:00Z"))]).toEqual([true, false]);
});
