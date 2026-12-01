import { existsSync } from "node:fs";
import { join } from "node:path";
import { git, gitOk } from "../changes/git";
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
