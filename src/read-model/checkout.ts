import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseApprovers } from "../control-plane/roster";
import { loadFactoryBudget, loadFactoryWindow, loadLaneCharters, type LaneCharter, type Window } from "../model-proxy/budgets";
import type { Amount } from "../model-proxy/policy";
import { isRecord } from "../util/guards";
import { CARRIED_FILE, loadHistory, parseCarried, withCarried, type CarriedRecord, type HistoryProblem } from "./history";
import { NOT_RECORDED, type MainHistory, type Recorded } from "./types";

/**
 * The declarative files in git that the read model reads (decision 0005 §1): the roster,
 * the lane charters and the factory budget, the laws, the amendments and the decisions;
 * and `main`'s history, for the pull requests merged (`history.ts`).
 * Loading only reads files; what they mean is worked out in `projections.ts`. Replay moves
 * only the log's position: these are always as they are in the checkout.
 */

/** A Markdown file: its path in the checkout, its YAML front matter if it has one, and its text. */
export interface MarkdownFile {
	readonly file: string;
	readonly front: Readonly<Record<string, unknown>> | undefined;
	readonly text: string;
}

/** A lane charter: its file, and what the model proxy reads from it. */
export interface CharterFile extends MarkdownFile {
	readonly id: string;
	readonly charter: LaneCharter;
}

export interface Checkout {
	readonly approvers: ReadonlySet<string>;
	readonly factoryBudget: Amount;
	readonly factoryWindow: Window | undefined;
	/** Sorted by file name. */
	readonly lanes: readonly CharterFile[];
	readonly laws: readonly MarkdownFile[];
	readonly amendments: readonly MarkdownFile[];
	readonly decisions: readonly MarkdownFile[];
	/** Not recorded when the checkout is not a git checkout, or git can't read it. Its pull requests' builds include what `lanes/carried.toml` records they carried. */
	readonly history: Recorded<MainHistory>;
	/** What the history and `lanes/carried.toml` hold that can't be read or credited: git failing, a malformed entry, or a pull request or commit not on main. */
	readonly historyProblems: readonly HistoryProblem[];
}

/** The checkout this file is in. */
export const CHECKOUT_ROOT = join(import.meta.dir, "../..");

export class CheckoutError extends Error {
	override readonly name = "CheckoutError";
}

/**
 * Reads the checkout at `root`. Charters and the factory budget are read as the model proxy
 * reads them. Any file that can't be read or parsed is a `CheckoutError` naming it.
 */
export async function loadCheckout(root: string = CHECKOUT_ROOT): Promise<Checkout> {
	try {
		const lanesDir = join(root, "lanes");
		const charters = await loadLaneCharters(lanesDir);
		const lanes: CharterFile[] = [];
		for (const file of await markdownFiles(root, "lanes", name => name !== "README.md")) {
			const id = file.front?.id;
			const charter = typeof id === "string" ? charters.get(id) : undefined;
			if (typeof id === "string" && charter) lanes.push({ ...file, id, charter });
		}
		return {
			approvers: parseApprovers(await Bun.file(join(root, "APPROVERS.md")).text()),
			factoryBudget: await loadFactoryBudget(lanesDir),
			factoryWindow: await loadFactoryWindow(lanesDir),
			lanes,
			laws: await markdownFiles(root, "laws", name => /^L-\d{4}-/.test(name)),
			amendments: await markdownFiles(root, "amendments", name => /^\d{4}-/.test(name)),
			decisions: await markdownFiles(root, "docs/decisions", name => /^\d{4}-/.test(name)),
			...(await historyWithCarried(root)),
		};
	} catch (error) {
		throw new CheckoutError(`cannot read the checkout at ${root}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** main's history, with what `lanes/carried.toml` records, if the checkout has it. */
async function historyWithCarried(root: string): Promise<Pick<Checkout, "history" | "historyProblems">> {
	const file = Bun.file(join(root, CARRIED_FILE));
	const exists = await file.exists();
	const carried: CarriedRecord = exists ? parseCarried(await file.text()) : { entries: [], titleLinksBefore: undefined, problems: [] };
	const loaded = await loadHistory(root, carried.titleLinksBefore);
	const problems = [...carried.problems, ...loaded.problems];
	if (loaded.history === NOT_RECORDED) return { history: NOT_RECORDED, historyProblems: problems };
	// Without the approver's record, no title links work: the history says why.
	if (!exists) problems.push({ pullRequest: 0, problem: `${CARRIED_FILE} is missing, so it records no title_links_before, and no title links work` });
	const applied = withCarried(loaded.history, carried.entries);
	return { history: applied.history, historyProblems: [...problems, ...applied.problems] };
}

async function markdownFiles(root: string, dir: string, include: (name: string) => boolean): Promise<MarkdownFile[]> {
	const names = (await readdir(join(root, dir))).filter(name => name.endsWith(".md") && include(name)).sort();
	return Promise.all(
		names.map(async name => {
			const text = await Bun.file(join(root, dir, name)).text();
			return { file: `${dir}/${name}`, front: frontMatter(text), text };
		}),
	);
}

/** The YAML front matter between the first two `---` lines, if the file starts with one that parses to a mapping. */
export function frontMatter(text: string): Readonly<Record<string, unknown>> | undefined {
	const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!match?.[1]) return undefined;
	try {
		const parsed: unknown = Bun.YAML.parse(match[1]);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}
