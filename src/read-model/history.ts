import { existsSync } from "node:fs";
import { join } from "node:path";
import { git, gitOk } from "../changes/git";
import { isRecord } from "../util/guards";
import { NOT_RECORDED, type MainHistory, type MergedPullRequest, type Recorded } from "./types";

/**
 * The pull requests merged into `main`, as the checkout's git history records them
 * (decision 0005 §6): never GitHub. Each is squash-merged, so it is one commit on `main`'s
 * first-parent history, titled `<title> (#<number>)`, with the pull request's body as its
 * message. A body links the pull request to what it serves and builds with lines of their own:
 *
 *   Serves: lane-0003 #2
 *   Builds: decision 0005 step 3
 *
 * Before that convention, titles named what they built as `decision 0007 step 3` or
 * `decision 0002, step 6a`, and what they served as `lane-0002, criterion 1`. Those are read
 * only in the commit `lanes/carried.toml` names as `title_links_before`, and the commits
 * before it: an agent writes its task's pull request title, and only the approver's record
 * links a task's work. A line that starts `Serves:` or `Builds:` and doesn't parse is
 * ignored, and kept as malformed so a surface can say so; lines inside a fenced code block
 * (``` or ~~~) are quoted, and link nothing. A commit without `(#<number>)` is no pull request.
 */

/** The squash commit's title: the pull request's title, then its number. */
const SQUASH_TITLE = /^(.*\S)\s+\(#(\d+)\)$/;
const SERVES_LINE = /^Serves:\s*(\S+)\s+#(\d+)\s*$/;
/** A Markdown code fence: three or more backticks or tildes, indented at most three spaces (CommonMark), then perhaps an info string. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BUILDS_LINE = /^Builds:\s*decision\s+(\d{4})\s+step\s+(\d+[a-z]?)\s*$/i;
const LINK_LINE = /^(?:Serves|Builds):/i;
/** What an old title names as built: `decision NNNN step N`, with or without a comma. */
export const TITLE_BUILDS = /\bdecision (\d{4}),? step (\d+[a-z]?)\b/gi;
/** What an old title names as served: `lane-NNNN, criterion N`, with or without the comma. */
export const TITLE_SERVES = /\b(lane-\d{4}),? criterion (\d+)\b/gi;
/** A line break as git, GitHub or a browser may write one: a lone carriage return included. */
export const LINE_BREAK = /\r\n|\r|\n/;
/** More history than this is not read. */
const MAX_LOG_BYTES = 64 * 1024 * 1024;

/** What in `title` the read model would read as a link, were it an old title: each match as written. */
export function titleLinks(title: string): string[] {
	return [...title.matchAll(TITLE_BUILDS), ...title.matchAll(TITLE_SERVES)].map(match => match[0]);
}

/**
 * Reads one line of Markdown for code fences: given the fence open before `line`, as it
 * opened, the fence open after it, and whether the line is quoted, a fence itself or inside
 * one. A fence closes with a run of its own character at least as long, and nothing after
 * it; a line indented four spaces or more is no fence. The read model and the publisher read
 * a body's fences alike, so a line the publisher appends is never quoted.
 */
export function fenceAfter(open: string | undefined, line: string): { readonly open: string | undefined; readonly quoted: boolean } {
	const marker = FENCE.exec(line)?.[1];
	if (open === undefined) return { open: marker, quoted: marker !== undefined };
	const closes = marker !== undefined && marker[0] === open[0] && marker.length >= open.length && line.trim() === marker;
	return { open: closes ? undefined : open, quoted: true };
}

/** One commit of the first-parent history, newest first. */
export interface HistoryCommit {
	readonly commit: string;
	/** Its committer date, ISO 8601: when it reached `main`. */
	readonly date: string;
	/** The whole message: the title, then the body. */
	readonly message: string;
}

/** What the history can't take, with the pull request it names, 0 when it names none. */
export interface HistoryProblem {
	readonly pullRequest: number;
	readonly problem: string;
}

/**
 * `main`'s first-parent history in the checkout at `root`, or `HEAD`'s when there is no
 * `main` branch, its titles read as links in `titleLinksBefore` and the commits before it.
 * Not recorded when `root` is not a git checkout, or when git can't read it, which is
 * reported: only the history is lost. Reads with the control plane's git settings: no
 * hooks, no fsmonitor, no user or system configuration.
 */
export async function loadHistory(root: string, titleLinksBefore: string | undefined): Promise<{ readonly history: Recorded<MainHistory>; readonly problems: readonly HistoryProblem[] }> {
	// Without its own `.git`, git would read whatever repository holds `root`.
	if (!existsSync(join(root, ".git"))) return { history: NOT_RECORDED, problems: [] };
	let ref: string;
	let head: string;
	let commits: HistoryCommit[];
	try {
		ref = (await git(root, ["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"])).code === 0 ? "main" : "HEAD";
		head = (await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
		if (head === "") return { history: NOT_RECORDED, problems: [] };
		const output = await gitOk(root, ["log", "--first-parent", "-z", "--format=%H%x1f%cI%x1f%B", head], { maxBytes: MAX_LOG_BYTES });
		commits = output
			.split("\0")
			.filter(record => record.trim() !== "")
			.map(record => {
				const [commit = "", date = "", ...message] = record.replace(/^\n/, "").split("\x1f");
				return { commit, date: new Date(date).toISOString(), message: message.join("\x1f") };
			});
	} catch (error) {
		return { history: NOT_RECORDED, problems: [{ pullRequest: 0, problem: `main's history can't be read: ${error instanceof Error ? error.message : String(error)}` }] };
	}
	const problems: HistoryProblem[] =
		titleLinksBefore === undefined || commits.some(entry => entry.commit === titleLinksBefore)
			? []
			: [{ pullRequest: 0, problem: `${CARRIED_FILE}: title_links_before ${titleLinksBefore} is not on ${ref}'s first-parent line, so no title links work` }];
	return { history: { ref, head, commits: commits.length, pullRequests: mergedPullRequests(commits, titleLinksBefore) }, problems };
}

/**
 * The pull requests among `commits`, newest first, in the same order: each commit titled
 * `... (#<number>)`. Titles link work only in `titleLinksBefore` and the commits after it in
 * `commits`, which are older; with no such commit among them, in none.
 */
export function mergedPullRequests(commits: readonly HistoryCommit[], titleLinksBefore: string | undefined): MergedPullRequest[] {
	const found: MergedPullRequest[] = [];
	const cutoff = titleLinksBefore === undefined ? -1 : commits.findIndex(entry => entry.commit === titleLinksBefore);
	commits.forEach(({ commit, date, message }, index) => {
		const [subject = "", ...body] = message.split(LINE_BREAK);
		const squash = SQUASH_TITLE.exec(subject.trim());
		if (!squash) return;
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
		if (cutoff !== -1 && index >= cutoff) {
			for (const match of title.matchAll(TITLE_BUILDS)) build(match[1] as string, match[2] as string);
			for (const match of title.matchAll(TITLE_SERVES)) serve(match[1] as string, Number(match[2]));
		}
		/** The fence of the code block the line is in, as it opened: a body quoting the convention's example links nothing. */
		let fence: string | undefined;
		for (const raw of body) {
			const read = fenceAfter(fence, raw);
			fence = read.open;
			if (read.quoted) continue;
			const line = raw.trim();
			if (!LINK_LINE.test(line)) continue;
			const served = SERVES_LINE.exec(line);
			const built = BUILDS_LINE.exec(line);
			if (served) serve(served[1] as string, Number(served[2]));
			else if (built) build(built[1] as string, built[2] as string);
			else malformed.push(line);
		}
		found.push({ number: Number(squash[2]), title, commit, date, serves: [...serves.values()], builds: [...builds.values()], malformed });
	});
	return found;
}

/** A merged pull request that carried a closed stacked pull request's step, as `lanes/carried.toml` records it. */
export interface CarriedEntry {
	readonly pr: number;
	readonly carries: number;
	readonly builds: readonly { readonly decision: string; readonly step: string }[];
}

/** What `lanes/carried.toml` records: the carried steps, the commit titles link work up to, and what it holds that can't be taken. */
export interface CarriedRecord {
	readonly entries: readonly CarriedEntry[];
	/** The newest commit whose title links work; none when the file doesn't name one. */
	readonly titleLinksBefore: string | undefined;
	readonly problems: readonly HistoryProblem[];
}

export const CARRIED_FILE = "lanes/carried.toml";
const CARRIED_KEYS = ["pr", "carries", "builds"];
const BUILDS_ENTRY = /^decision (\d{4}) step (\d+[a-z]?)$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;

/**
 * `lanes/carried.toml`, read strictly. `title_links_before`, a full commit hash: the commit
 * on `main` from which back titles link work, as old titles did before the `Serves:` and
 * `Builds:` lines. `[[carried]]` tables of `pr`, `carries` and `builds`: the steps the closed
 * pull request `carries` built and `pr` merged in its place, written as `decision NNNN step N`,
 * from before a carrying pull request named both in its own `Builds:` lines. Anything that
 * isn't so is refused, with the problem; so is a file that doesn't parse, and any other key
 * is reported.
 */
export function parseCarried(source: string): CarriedRecord {
	let root: unknown;
	try {
		root = Bun.TOML.parse(source);
	} catch (error) {
		return { entries: [], titleLinksBefore: undefined, problems: [{ pullRequest: 0, problem: `${CARRIED_FILE} doesn't parse: ${error instanceof Error ? error.message : String(error)}` }] };
	}
	if (!isRecord(root)) return { entries: [], titleLinksBefore: undefined, problems: [{ pullRequest: 0, problem: `${CARRIED_FILE} is not a table` }] };
	const problems: HistoryProblem[] = Object.keys(root)
		.filter(key => key !== "carried" && key !== "title_links_before")
		.map(key => ({ pullRequest: 0, problem: `${CARRIED_FILE} has a key of its own, ${key}, which is ignored` }));
	const cutoff = root.title_links_before;
	const titleLinksBefore = typeof cutoff === "string" && FULL_COMMIT.test(cutoff) ? cutoff : undefined;
	if (cutoff === undefined) problems.push({ pullRequest: 0, problem: `${CARRIED_FILE} records no title_links_before, so no title links work` });
	else if (titleLinksBefore === undefined) problems.push({ pullRequest: 0, problem: `${CARRIED_FILE}: title_links_before must be a full commit hash, in lowercase, so no title links work` });
	const tables = root.carried ?? [];
	if (!Array.isArray(tables)) return { entries: [], titleLinksBefore, problems: [...problems, { pullRequest: 0, problem: `${CARRIED_FILE}: carried must be [[carried]] tables` }] };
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
	return { entries, titleLinksBefore, problems };
}

/**
 * The history with each carried step added to the merged pull request that carried it. An
 * entry naming a pull request not on main's first-parent line is reported, not credited.
 */
export function withCarried(history: MainHistory, entries: readonly CarriedEntry[]): { readonly history: MainHistory; readonly problems: readonly HistoryProblem[] } {
	const problems: HistoryProblem[] = entries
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