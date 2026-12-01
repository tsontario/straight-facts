import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { LANES_DIR } from "../model-proxy/budgets";
import { frontMatter } from "../read-model/checkout";

/**
 * A lane charter's body as `record` and the read model read it: its `## ` sections, and the
 * numbered success criteria (L-0008 §1). A task's `serves` names criteria by these numbers
 * (decision 0005 §4), so both read them with this one parser.
 */

/** A success criterion as its charter writes it. */
export interface CharterCriterion {
	readonly number: number;
	/** Its bold lead, or its first sentence. */
	readonly title: string;
	/** The whole item as written: its first line and the lines under it, the number left out. */
	readonly text: string;
}

/** A Markdown file's `## ` sections, by heading, each trimmed. */
export function charterSections(markdown: string): ReadonlyMap<string, string> {
	const sections = new Map<string, string>();
	const parts = markdown.split(/^## +(.+)$/m);
	for (let index = 1; index + 1 < parts.length; index += 2) sections.set((parts[index] as string).trim(), (parts[index + 1] as string).trim());
	return sections;
}

/** The numbered items at the start of a line in the charter's Success criteria section. */
export function charterCriteria(markdown: string): CharterCriterion[] {
	const section = charterSections(markdown).get("Success criteria") ?? "";
	const found: CharterCriterion[] = [];
	let current: { number: number; lines: string[] } | undefined;
	const close = (): void => {
		if (current === undefined) return;
		const text = current.lines.join("\n").trim();
		const first = current.lines[0] ?? "";
		const title = /^\*\*(.+?)\*\*/.exec(first)?.[1] ?? first.split(/(?<=\.) /)[0] ?? first;
		found.push({ number: current.number, title, text });
	};
	for (const line of section.split("\n")) {
		const item = /^(\d+)\. +(.+)$/.exec(line);
		if (item) {
			close();
			current = { number: Number(item[1]), lines: [item[2] as string] };
		} else if (current !== undefined) {
			current.lines.push(line);
		}
	}
	close();
	return found;
}

/** Each lane's criterion numbers, by lane id, from the charters in `lanesDir`. */
export async function loadCriterionNumbers(lanesDir: string = LANES_DIR): Promise<ReadonlyMap<string, readonly number[]>> {
	const numbers = new Map<string, readonly number[]>();
	for (const name of (await readdir(lanesDir)).filter(file => file.endsWith(".md") && file !== "README.md").sort()) {
		const text = await Bun.file(join(lanesDir, name)).text();
		const id = frontMatter(text)?.id;
		if (typeof id === "string") numbers.set(id, charterCriteria(text).map(criterion => criterion.number));
	}
	return numbers;
}
