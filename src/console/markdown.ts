import { escape, Html } from "./html";

/**
 * A charter's Markdown, drawn as the paper it is: paragraphs, headings, bulleted and
 * numbered lists nested by indentation, bold, and inline code. Everything else is text,
 * escaped: raw HTML shows as written and runs nothing (L-0026). A link shows its text only:
 * a page names no other host where a browser follows it (lane-0003 criterion 5), and a path
 * in the checkout is no page of the console.
 */

interface Item {
	text: string;
	readonly children: List[];
}

interface List {
	readonly ordered: boolean;
	readonly indent: number;
	/** The number its first item gives, for a numbered list. */
	readonly start: number;
	readonly items: Item[];
}

type Block = { readonly kind: "paragraph"; text: string } | { readonly kind: "heading"; readonly text: string } | { readonly kind: "list"; readonly list: List };

const ITEM = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
/** Inline code, bold, and a link with its target, which may hold one level of parentheses. */
const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(((?:[^()]|\([^()]*\))*)\)/g;

export function markdown(source: string): Html {
	const blocks: Block[] = [];
	/** The lists open at the current line, outermost first. */
	let open: List[] = [];
	let paragraph: { kind: "paragraph"; text: string } | undefined;
	let blank = false;
	for (const raw of source.replaceAll("\r\n", "\n").replaceAll("\t", "    ").split("\n")) {
		if (raw.trim() === "") {
			paragraph = undefined;
			blank = true;
			continue;
		}
		const item = ITEM.exec(raw);
		const heading = HEADING.exec(raw);
		if (item) {
			paragraph = undefined;
			const indent = (item[1] as string).length;
			const marker = item[2] as string;
			const ordered = /\d/.test(marker);
			while (open.length > 0 && (open.at(-1) as List).indent > indent) open.pop();
			const top = open.at(-1);
			const entry: Item = { text: item[3] as string, children: [] };
			if (top !== undefined && top.indent === indent && top.ordered === ordered) {
				top.items.push(entry);
			} else {
				const list: List = { ordered, indent, start: ordered ? Number.parseInt(marker, 10) : 1, items: [entry] };
				const parent = top?.items.at(-1);
				if (top !== undefined && indent > top.indent && parent !== undefined) {
					parent.children.push(list);
					open.push(list);
				} else {
					if (top !== undefined && top.indent === indent) open.pop();
					blocks.push({ kind: "list", list });
					open = [list];
				}
			}
		} else if (heading) {
			paragraph = undefined;
			open = [];
			blocks.push({ kind: "heading", text: heading[1] as string });
		} else if (open.length > 0 && (/^\s/.test(raw) || !blank)) {
			// A line that continues the innermost item.
			const last = (open.at(-1) as List).items.at(-1) as Item;
			last.text += ` ${raw.trim()}`;
		} else if (paragraph !== undefined) {
			paragraph.text += ` ${raw.trim()}`;
		} else {
			open = [];
			paragraph = { kind: "paragraph", text: raw.trim() };
			blocks.push(paragraph);
		}
		blank = false;
	}
	return new Html(blocks.map(block => (block.kind === "list" ? list(block.list) : block.kind === "heading" ? `<h4>${inline(block.text)}</h4>` : `<p>${inline(block.text)}</p>`)).join(""));
}

/** One line of text, with its code, bold and links' text drawn and everything else escaped. */
export function inline(text: string): string {
	let out = "";
	let from = 0;
	for (const match of text.matchAll(INLINE)) {
		out += escape(text.slice(from, match.index));
		const [, code, bold, label] = match;
		if (code !== undefined) out += `<code>${escape(code)}</code>`;
		else if (bold !== undefined) out += `<strong>${inline(bold)}</strong>`;
		else out += `<span class="ref">${inline(label ?? "")}</span>`;
		from = match.index + match[0].length;
	}
	return out + escape(text.slice(from));
}

function list(entry: List): string {
	const items = entry.items.map(item => `<li>${inline(item.text)}${item.children.map(list).join("")}</li>`).join("");
	return entry.ordered ? `<ol${entry.start === 1 ? "" : ` start="${entry.start}"`}>${items}</ol>` : `<ul>${items}</ul>`;
}
