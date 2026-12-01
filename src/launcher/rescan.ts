import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAY_MS, IMAGE_NAMES, PIN_MAX_AGE_DAYS, SOURCE_REPO, type ImageName } from "../images/images";
import { isRecord } from "../util/guards";

/**
 * The launcher's image gate (decision 0002 §6). Before each task it reads the scheduled
 * rescan's latest report, not the run's pass or fail status, for both images the task
 * would run. A report that is missing or more than 8 days old flags both images as
 * critical, and one that can't be looked for at all refuses the task too: the scheduled
 * workflow can be disabled, and an old clean report proves nothing.
 */

/** A report older than this flags every image. */
const REPORT_MAX_AGE_DAYS = 8;
/** Each GitHub call of the fetch is killed after this; a call killed so leaves the report unreadable. */
const FETCH_TIMEOUT_MS = 60_000;
const ROOT = join(import.meta.dir, "../..");

export type ImageFlag = "missing" | "old" | "critical";

/** What the gate reads from a rescan report (`RescanReport` in src/images/images.ts). */
export interface ScanSummary {
	readonly scannedAt: string;
	readonly images: readonly { readonly image: ImageName; readonly reference: string; readonly pinnedAt: string; readonly critical: readonly string[] }[];
}

export interface ImageAssessment {
	/** Images the latest report does not clear: the task does not start. `scannedAt` is that report's time, if there is one. */
	readonly flagged: readonly {
		readonly image: ImageName;
		readonly reference: string;
		readonly flag: ImageFlag;
		readonly critical: readonly string[];
		readonly scannedAt: string | undefined;
	}[];
	/** Images whose pin is more than 31 days old: recorded, and the task still starts. */
	readonly stale: readonly { readonly image: ImageName; readonly reference: string; readonly ageDays: number }[];
}

/** Judges the images a task would run, by reference, against the latest report. */
export function assessImages(report: ScanSummary | undefined, references: Readonly<Record<ImageName, string>>, now: Date): ImageAssessment {
	const old = report !== undefined && now.getTime() - Date.parse(report.scannedAt) > REPORT_MAX_AGE_DAYS * DAY_MS;
	const flagged: ImageAssessment["flagged"][number][] = [];
	const stale: ImageAssessment["stale"][number][] = [];
	for (const image of IMAGE_NAMES) {
		const reference = references[image];
		const entry = report?.images.find(candidate => candidate.image === image && candidate.reference === reference);
		const scannedAt = report?.scannedAt;
		if (!entry) flagged.push({ image, reference, flag: "missing", critical: [], scannedAt });
		else if (old) flagged.push({ image, reference, flag: "old", critical: [], scannedAt });
		else if (entry.critical.length > 0) flagged.push({ image, reference, flag: "critical", critical: entry.critical, scannedAt });
		// The pin keeps ageing after the scan, so its age is taken now.
		const age = entry ? now.getTime() - Date.parse(entry.pinnedAt) : 0;
		if (entry && age > PIN_MAX_AGE_DAYS * DAY_MS) stale.push({ image, reference, ageDays: Math.floor(age / DAY_MS) });
	}
	return { flagged, stale };
}

/** The parts of a rescan report the gate reads, if `value` is one; anything else counts as no report. */
export function parseRescanReport(value: unknown): ScanSummary | undefined {
	if (!isRecord(value) || typeof value.scannedAt !== "string" || Number.isNaN(Date.parse(value.scannedAt)) || !Array.isArray(value.images)) return undefined;
	const images: ScanSummary["images"][number][] = [];
	for (const entry of value.images) {
		const image = isRecord(entry) ? IMAGE_NAMES.find(name => name === entry.image) : undefined;
		if (!isRecord(entry) || image === undefined) return undefined;
		const { reference, pinnedAt, critical } = entry;
		if (typeof reference !== "string" || typeof pinnedAt !== "string" || Number.isNaN(Date.parse(pinnedAt))) return undefined;
		if (!Array.isArray(critical) || !critical.every(id => typeof id === "string")) return undefined;
		images.push({ image, reference, pinnedAt, critical });
	}
	return { scannedAt: value.scannedAt, images };
}

/** The rescan's report couldn't be looked for: GitHub couldn't be reached, or refused the App's token. */
export class RescanUnreadable extends Error {
	override readonly name = "RescanUnreadable";
}

/** Runs a command, as `fetchRescanReport` runs `gh`: its exit code and output. */
export type CommandRunner = (command: readonly string[]) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

/**
 * The report from the latest completed rescan of main, read as the factory's GitHub App
 * (artifacts can't be downloaded anonymously), with `run` running its `gh` commands.
 *
 * Undefined, which the gate treats as a missing report, when there is no such run, when
 * the run left no `rescan-report` artifact (it could not finish its scans, or the
 * artifact has expired), or when the report it left can't be parsed. Throws
 * `RescanUnreadable` when GitHub doesn't answer: listing the runs or the run's artifacts
 * fails, or downloading the artifact does.
 */
export async function fetchRescanReport(run: CommandRunner = exec): Promise<ScanSummary | undefined> {
	/** Runs a `gh` command whose failure means the report can't be looked for. */
	const github = async (args: readonly string[], what: string): Promise<string> => {
		const result = await run(["scripts/as-factory.sh", "gh", ...args]).catch((error: unknown) => {
			throw new RescanUnreadable(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		if (result.code !== 0) throw new RescanUnreadable(`${what} failed (exit ${result.code})`);
		return result.stdout;
	};
	const json = (text: string, what: string): unknown => {
		try {
			return JSON.parse(text);
		} catch {
			throw new RescanUnreadable(`${what} answered something that isn't JSON`);
		}
	};
	const listing = "listing the rescan's runs";
	const listed = json(await github(["api", `repos/${SOURCE_REPO}/actions/workflows/rescan.yml/runs?branch=main&status=completed&per_page=1`], listing), listing);
	const latest = isRecord(listed) && Array.isArray(listed.workflow_runs) ? listed.workflow_runs[0] : undefined;
	if (!isRecord(latest) || typeof latest.id !== "number" || latest.path !== ".github/workflows/rescan.yml" || latest.head_branch !== "main") return undefined;
	const artifacts = "listing the run's artifacts";
	const found = json(await github(["api", `repos/${SOURCE_REPO}/actions/runs/${latest.id}/artifacts?name=rescan-report`], artifacts), artifacts);
	const report = isRecord(found) && Array.isArray(found.artifacts) ? found.artifacts.find(artifact => isRecord(artifact) && artifact.name === "rescan-report" && artifact.expired !== true) : undefined;
	if (report === undefined) return undefined;
	const dir = await mkdtemp(join(tmpdir(), "sf-rescan-"));
	try {
		await github(["run", "download", String(latest.id), "--repo", SOURCE_REPO, "--name", "rescan-report", "--dir", dir], "downloading the rescan's report");
		const text = await Bun.file(join(dir, "rescan-report.json"))
			.text()
			.catch(() => undefined);
		if (text === undefined) return undefined;
		try {
			return parseRescanReport(JSON.parse(text));
		} catch {
			return undefined;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function exec(command: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn([...command], { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: FETCH_TIMEOUT_MS });
	const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	// A killed command's own children can hold its pipes open, so its output is not waited
	// for long after it exits.
	const [stdout, stderr] = await Promise.race([output, Bun.sleep(1_000).then(() => ["", ""] as const)]);
	return { code, stdout, stderr };
}
