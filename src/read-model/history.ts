import { existsSync } from "node:fs";
import { join } from "node:path";
import { git, gitOk } from "../changes/git";
import { isRecord } from "../util/guards";
import { NOT_RECORDED, type MainHistory, type MergedPullRequest, type Recorded } from "./types";

/**
 * The pull requests merged into `main`, as the checkout's git history records them
 * (decision 0005 §4): never GitHub. Each is squash-merged, so it is one commit on `main`'s
 * first-parent history, titled `<title> (#<number>)`, with the pull request's body as its
 * message. A body links the pull request to what it serves and builds with lines of their own:
 *
 *   Serves: lane-0003 #2
 *   Builds: decision 0005 step 3
 *
 * Before that convention, titles named what they built as `decision 0007 step 3` or
 * `decision 0002, step 6a`, and what they served as `lane-0002, criterion 1`; those are read
 * too. A line that starts `Serves:` or `Builds:` and doesn't parse is ignored, and kept as
 * malformed so a surface can say so. A commit without `(#<number>)` is no pull request.
 */

/** The squash commit's title: the pull request's title, then its number. */
const SQUASH_TITLE = /^(.*\S)\s+\(#(\d+)\)$/;
const SERVES_LINE = /^Serves:\s*(\S+)\s+#(\d+)\s*$/;
const BUILDS_LINE = /^Builds:\s*decision\s+(\d{4})\s+step\s+(\d+[a-z]?)\s*$/i;
const LINK_LINE = /^(?:Serves|Builds):/i;
const TITLE_BUILDS = /\bdecision (\d{4}),? step (\d+[a-z]?)\b/gi;
const TITLE_SERVES = /\b(lane-\d{4}),? criterion (\d+)\b/gi;
/** More history than this is not read. */
const MAX_LOG_BYTES = 64 * 1024 * 1024;

/** One commit of the first-parent history, newest first. */
export interface HistoryCommit {
	readonly commit: string;
	/** Its committer date, ISO 8601: when it reached `main`. */
	readonly date: string;
	/** The whole message: the title, then the body. */
	readonly message: string;
}

/**
 * `main`'s first-parent history in the checkout at `root`, or `HEAD`'s when there is no
 * `main` branch. Not recorded when `root` is not a git checkout. Reads with the control
 * plane's git settings: no hooks, no fsmonitor, no user or system configuration.
 */
export async function loadHistory(root: string): Promise<Recorded<MainHistory>> {
	// Without its own `.git`, git would read whatever repository holds `root`.
	if (!existsSync(join(root, ".git"))) return NOT_RECORDED;
	const ref = (await git(root, ["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"])).code === 0 ? "main" : "HEAD";
	const head = (await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
	if (head === "") return NOT_RECORDED;
	const output = await gitOk(root, ["log", "--first-parent", "-z", "--format=%H%x1f%cI%x1f%B", head], { maxBytes: MAX_LOG_BYTES });
	const commits: HistoryCommit[] = output
		.split("\0")
		.filter(record => record.trim() !== "")
		.map(record => {
			const [commit = "", date = "", ...message] = record.replace(/^\n/, "").split("\x1f");
			return { commit, date: new Date(date).toISOString(), message: message.join("\x1f") };
		});
	return { ref, head, commits: commits.length, pullRequests: mergedPullRequests(commits) };
}

/** The pull requests among `commits`, in the same order: each commit titled `... (#<number>)`. */
export function mergedPullRequests(commits: readonly HistoryCommit[]): MergedPullRequest[] {
	const found: MergedPullRequest[] = [];
	for (const { commit, date, message } of commits) {
		const [subject = "", ...body] = message.replaceAll("\r\n", "\n").split("\n");
		const squash = SQUASH_TITLE.exec(subject.trim());
		if (!squash) continue;
		const title = squash[1] as string;
		const serves = new Map<string, { readonly lane: string; readonly criterion: number }>();
		const builds = new Map<string, { readonly decision: string; readonly step: string }>();
		const malformed: string[] = [];
		const serve = (lane: string, criterion: number): void => {
			serves.set(`${lane} #${criterion}`, { lane, criterion });
		};
		const build = (decision: string, step: string): void => {
			builds.set(`${decision} ${step.toLowerCase()}`, { decision, step: step.toLowerCase() });
		};
		for (const match of title.matchAll(TITLE_BUILDS)) build(match[1] as string, match[2] as string);
		for (const match of title.matchAll(TITLE_SERVES)) serve(match[1] as string, Number(match[2]));
		for (const raw of body) {
			const line = raw.trim();
			if (!LINK_LINE.test(line)) continue;
			const served = SERVES_LINE.exec(line);
			const built = BUILDS_LINE.exec(line);
			if (served) serve(served[1] as string, Number(served[2]));
			else if (built) build(built[1] as string, built[2] as string);
			else malformed.push(line);
		}
		found.push({ number: Number(squash[2]), title, commit, date, serves: [...serves.values()], builds: [...builds.values()], malformed });
	}
	return found;
}


/** A merged pull request that carried a closed stacked pull request's step, as `lanes/carried.toml` records it. */
export interface CarriedEntry {
	readonly pr: number;
	readonly carries: number;
	readonly builds: readonly { readonly decision: string; readonly step: string }[];
}

/** A record the history can't take, with the pull request it names, 0 when it names none. */
export interface CarriedProblem {
	readonly pullRequest: number;
	readonly problem: string;
}

export const CARRIED_FILE = "lanes/carried.toml";
const CARRIED_KEYS = ["pr", "carries", "builds"];
const BUILDS_ENTRY = /^decision (\d{4}) step (\d+[a-z]?)$/;

/**
 * `lanes/carried.toml`, read strictly: `[[carried]]` tables of `pr`, `carries` and `builds`,
 * the steps the closed pull request `carries` built and `pr` merged in its place, written as
 * `decision NNNN step N`. It records history from before a carrying pull request named both
 * in its own `Builds:` lines. An entry that isn't so is refused, with the problem; so is a
 * file that doesn't parse, and any key but `carried` is reported.
 */
export function parseCarried(source: string): { readonly entries: readonly CarriedEntry[]; readonly problems: readonly CarriedProblem[] } {
	let root: unknown;
	try {
		root = Bun.TOML.parse(source);
	} catch (error) {
		return { entries: [], problems: [{ pullRequest: 0, problem: `${CARRIED_FILE} doesn't parse: ${error instanceof Error ? error.message : String(error)}` }] };
	}
	if (!isRecord(root)) return { entries: [], problems: [{ pullRequest: 0, problem: `${CARRIED_FILE} is not a table` }] };
	const problems: CarriedProblem[] = Object.keys(root)
		.filter(key => key !== "carried")
		.map(key => ({ pullRequest: 0, problem: `${CARRIED_FILE} has a key of its own, ${key}, which is ignored` }));
	const tables = root.carried ?? [];
	if (!Array.isArray(tables)) return { entries: [], problems: [...problems, { pullRequest: 0, problem: `${CARRIED_FILE}: carried must be [[carried]] tables` }] };
	const entries: CarriedEntry[] = [];
	tables.forEach((table, index) => {
		const pr = isRecord(table) && isPullNumber(table.pr) ? table.pr : 0;
		const refuse = (problem: string): void => void problems.push({ pullRequest: pr, problem: `${CARRIED_FILE} entry ${index + 1} is refused: ${problem}` });
		if (!isRecord(table)) return refuse("not a table");
		const unknown = Object.keys(table).filter(key => !CARRIED_KEYS.includes(key));
		if (unknown.length > 0) return refuse(`unknown key ${unknown.join(", ")}`);
		if (!isPullNumber(table.pr) || !isPullNumber(table.carries)) return refuse("pr and carries must be pull request numbers");
		const builds = Array.isArray(table.builds) ? table.builds.map(entry => (typeof entry === "string" ? BUILDS_ENTRY.exec(entry) : null)) : [];
		if (builds.length === 0 || builds.some(match => match === null)) return refuse('builds must list steps written "decision NNNN step N"');
		entries.push({ pr: table.pr, carries: table.carries, builds: builds.map(match => ({ decision: match?.[1] as string, step: (match?.[2] as string).toLowerCase() })) });
	});
	return { entries, problems };
}

/**
 * The history with each carried step added to the merged pull request that carried it. An
 * entry naming a pull request not on main's first-parent line is reported, not credited.
 */
export function withCarried(history: MainHistory, entries: readonly CarriedEntry[]): { readonly history: MainHistory; readonly problems: readonly CarriedProblem[] } {
	const problems: CarriedProblem[] = entries
		.filter(entry => !history.pullRequests.some(pr => pr.number === entry.pr))
		.map(entry => ({ pullRequest: entry.pr, problem: `${CARRIED_FILE}: #${entry.pr} is not a pull request merged on ${history.ref}, so the steps it carries for #${entry.carries} are not credited` }));
	const pullRequests = history.pullRequests.map(pr => {
		const carried = entries.filter(entry => entry.pr === pr.number).flatMap(entry => entry.builds.map(build => ({ ...build, carries: entry.carries })));
		return carried.length === 0 ? pr : { ...pr, builds: [...pr.builds, ...carried] };
	});
	return { history: { ...history, pullRequests }, problems };
}

function isPullNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}