import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactoryBudget, loadFactoryWindow, loadLaneCharters, windowEnd } from "./budgets";

describe("the wall-clock windows in the charters and the factory budget", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-budgets-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const charter = (name: string, id: string, opened: string, weeks: string, priority = "2"): void => {
		writeFileSync(
			join(dir, name),
			`---\nid: ${id}\nstatus: open\n${priority === "" ? "" : `priority: ${priority}\n`}opened: ${opened}\nbudget:\n  money_usd: 600\n  tokens: 60000000\n${weeks === "" ? "" : `  wall_clock_weeks: ${weeks}\n`}---\n\n## Goal\n`,
		);
	};

	test("are read from a lane's opened date and its wall_clock_weeks, closing that many weeks later, at the start of the day in UTC", async () => {
		charter("0002-a.md", "lane-0002", "2026-11-29", "6");
		const lane = (await loadLaneCharters(dir)).get("lane-0002");
		expect(lane?.window).toEqual({ start: new Date("2026-11-29T00:00:00Z"), weeks: 6 });
		expect(lane && lane.window && windowEnd(lane.window)).toEqual(new Date("2027-01-10T00:00:00Z"));
	});

	test("are unknown, not an error, for a charter whose opened isn't a real date or whose weeks aren't a positive number", async () => {
		const cases: [string, string][] = [
			["YYYY-MM-DD # the day the approver accepts this charter", "4"],
			["2026-02-30", "4"],
			["2026-1-5", "4"],
			["2026-11-29", ""],
			["2026-11-29", "0"],
			["2026-11-29", "-1"],
			["2026-11-29", '"six"'],
		];
		cases.forEach(([opened, weeks], index) => charter(`000${index}-x.md`, `lane-000${index}`, opened, weeks));
		const lanes = await loadLaneCharters(dir);
		expect(cases.map((_, index) => lanes.get(`lane-000${index}`)?.window)).toEqual(cases.map(() => undefined));
		// The rest of each charter still loads.
		expect(lanes.get("lane-0000")?.budget).toEqual({ nanoUsd: 600_000_000_000, tokens: 60_000_000 });
	});

	test("are read from the factory budget's window_start and wall_clock_weeks", async () => {
		const file = (start: string, weeks: string): void => writeFileSync(join(dir, "factory-budget.yml"), `money_usd: 1500\ntokens: 150000000\nwall_clock_weeks: ${weeks}\nwindow_start: ${start}\n`);
		file("2026-11-27", "12");
		expect(await loadFactoryWindow(dir)).toEqual({ start: new Date("2026-11-27T00:00:00Z"), weeks: 12 });
		expect(await loadFactoryBudget(dir)).toEqual({ nanoUsd: 1_500_000_000_000, tokens: 150_000_000 });
		file("2026-13-01", "12");
		expect(await loadFactoryWindow(dir)).toBeUndefined();
		file("2026-11-27", "0");
		expect(await loadFactoryWindow(dir)).toBeUndefined();
	});

	test("are given, in this checkout, for the factory and for lane-0002", async () => {
		expect(await loadFactoryWindow()).toBeDefined();
		const lanes = await loadLaneCharters();
		expect(lanes.get("lane-0002")?.window).toBeDefined();
	});

	test("give each lane's priority, and a charter without a whole priority from 1 is refused", async () => {
		charter("0002-a.md", "lane-0002", "2026-11-29", "6", "3");
		expect((await loadLaneCharters(dir)).get("lane-0002")?.priority).toBe(3);
		for (const priority of ["", "0", "1.5", '"1"']) {
			charter("0002-a.md", "lane-0002", "2026-11-29", "6", priority);
			expect(((await loadLaneCharters(dir).catch((error: unknown) => error)) as Error).message).toBe(`${join(dir, "0002-a.md")}: priority must be a whole number from 1`);
		}
		expect([...(await loadLaneCharters()).values()].map(lane => lane.priority)).toEqual([1, 2, 3]);
	});
});
