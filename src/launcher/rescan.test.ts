import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RescanUnreadable, assessImages, fetchRescanReport, parseRescanReport, type CommandRunner, type ScanSummary } from "./rescan";

const DAY = 86_400_000;
const references = { sandbox: "ghcr.io/x/sandbox@sha256:aa", gateway: "ghcr.io/x/gateway@sha256:bb" };
const scannedAt = "2026-11-20T00:00:00Z";
const entry = (image: "sandbox" | "gateway", overrides: Partial<ScanSummary["images"][number]> = {}) => ({
	image,
	reference: references[image],
	pinnedAt: "2026-11-01T00:00:00Z",
	critical: [],
	...overrides,
});
const report = (images: ScanSummary["images"], at = scannedAt): ScanSummary => ({ scannedAt: at, images });
const at = (base: string, ms: number) => new Date(Date.parse(base) + ms);

test("clears only images the latest report covers by reference, within 8 days, with no critical finding", () => {
	const clean = report([entry("sandbox"), entry("gateway")]);
	expect(assessImages(clean, references, at(scannedAt, DAY))).toEqual({ flagged: [], stale: [] });
	// No report, a report without an image, or one about another digest of it.
	expect(assessImages(undefined, references, at(scannedAt, DAY)).flagged.map(image => [image.image, image.flag])).toEqual([
		["sandbox", "missing"],
		["gateway", "missing"],
	]);
	const otherDigest = report([entry("sandbox"), entry("gateway", { reference: "ghcr.io/x/gateway@sha256:cc" })]);
	expect(assessImages(otherDigest, references, at(scannedAt, DAY)).flagged.map(image => [image.image, image.flag])).toEqual([["gateway", "missing"]]);
	// Exactly 8 days old still counts; a millisecond more flags both images.
	expect(assessImages(clean, references, at(scannedAt, 8 * DAY)).flagged).toEqual([]);
	expect(assessImages(clean, references, at(scannedAt, 8 * DAY + 1)).flagged.map(image => image.flag)).toEqual(["old", "old"]);
	const critical = report([entry("sandbox"), entry("gateway", { critical: ["CVE-1"] })]);
	expect(assessImages(critical, references, at(scannedAt, DAY)).flagged).toEqual([{ image: "gateway", reference: references.gateway, flag: "critical", critical: ["CVE-1"], scannedAt }]);
	expect(assessImages(undefined, references, at(scannedAt, DAY)).flagged.map(image => image.scannedAt)).toEqual([undefined, undefined]);
});

test("counts a pin's age as of now, not as of the scan, and flags it after 31 days", () => {
	const pinnedAt = "2026-11-01T00:00:00Z";
	const scanned = report([entry("sandbox", { pinnedAt }), entry("gateway", { pinnedAt: "2026-11-19T00:00:00Z" })], "2026-11-30T00:00:00Z");
	expect(assessImages(scanned, references, at(pinnedAt, 31 * DAY)).stale).toEqual([]);
	expect(assessImages(scanned, references, at(pinnedAt, 31 * DAY + 1)).stale).toEqual([{ image: "sandbox", reference: references.sandbox, ageDays: 31 }]);
	// A stale pin is recorded, not refused.
	expect(assessImages(scanned, references, at(pinnedAt, 33 * DAY)).flagged).toEqual([]);
});

test("reads only a well-formed report; anything else counts as no report", () => {
	const valid = {
		scannedAt,
		trivy: "aquasec/trivy:0.76.2@sha256:00",
		ok: true,
		images: [{ image: "sandbox", reference: references.sandbox, commit: "c", pinnedAt: "2026-11-01T00:00:00Z", ageDays: 19, stale: false, findings: [], critical: ["CVE-9"] }],
	};
	expect(parseRescanReport(valid)).toEqual({ scannedAt, images: [{ image: "sandbox", reference: references.sandbox, pinnedAt: "2026-11-01T00:00:00Z", critical: ["CVE-9"] }] });
	const broken = [
		null,
		{ ...valid, scannedAt: "yesterday" },
		{ ...valid, images: "none" },
		{ ...valid, images: [{ ...valid.images[0], image: "builder" }] },
		{ ...valid, images: [{ ...valid.images[0], reference: 1 }] },
		{ ...valid, images: [{ ...valid.images[0], pinnedAt: "" }] },
		{ ...valid, images: [{ ...valid.images[0], critical: "CVE-9" }] },
		{ ...valid, images: [{ ...valid.images[0], critical: [9] }] },
	];
	expect(broken.map(parseRescanReport)).toEqual(broken.map(() => undefined));
});

describe("fetching the rescan's latest report", () => {
	const runs = JSON.stringify({ workflow_runs: [{ id: 7, path: ".github/workflows/rescan.yml", head_branch: "main" }] });
	const artifacts = JSON.stringify({ artifacts: [{ name: "rescan-report", expired: false }] });
	const report = { scannedAt, images: [entry("sandbox"), entry("gateway")] };
	type Step = { readonly code: number; readonly stdout?: string; readonly file?: string };
	/** A runner answering the listing of runs, then of artifacts, then the download, in that order; the download writes `file`. */
	const runner = (...steps: Step[]): CommandRunner => {
		const queue = [...steps];
		return async command => {
			const step = queue.shift() ?? { code: 1 };
			const at = command.indexOf("--dir");
			if (at !== -1 && step.file !== undefined) writeFileSync(join(command[at + 1] ?? "", "rescan-report.json"), step.file);
			return { code: step.code, stdout: step.stdout ?? "", stderr: "" };
		};
	};
	const outcome = (fetched: Promise<ScanSummary | undefined>): Promise<unknown> =>
		fetched.then(
			value => (value === undefined ? "missing" : "report"),
			(error: unknown) => (error instanceof RescanUnreadable ? "unreadable" : error),
		);

	test("is the report when GitHub answers each step", async () => {
		expect(await fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: artifacts }, { code: 0, file: JSON.stringify(report) }))).toEqual(report);
	});

	test("can't be looked for when listing the runs, listing the artifacts or downloading fails", async () => {
		// `gh api` prints GitHub's error body, which is JSON, as it exits non-zero.
		const refused = { code: 1, stdout: JSON.stringify({ message: "Bad credentials" }) };
		expect(await outcome(fetchRescanReport(runner(refused)))).toBe("unreadable");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: "<html>" })))).toBe("unreadable");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, refused)))).toBe("unreadable");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: artifacts }, { code: 1 })))).toBe("unreadable");
	});

	test("is missing when there is no run, the run left no report, or the report doesn't parse", async () => {
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: JSON.stringify({ workflow_runs: [] }) })))).toBe("missing");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: JSON.stringify({ artifacts: [] }) })))).toBe("missing");
		const expired = JSON.stringify({ artifacts: [{ name: "rescan-report", expired: true }] });
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: expired })))).toBe("missing");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: artifacts }, { code: 0, file: "not json" })))).toBe("missing");
		expect(await outcome(fetchRescanReport(runner({ code: 0, stdout: runs }, { code: 0, stdout: artifacts }, { code: 0, file: JSON.stringify({ scannedAt }) })))).toBe("missing");
	});
});
