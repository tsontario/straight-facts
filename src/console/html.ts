/**
 * HTML built by a tagged template that escapes every value it is given, unless the value
 * is itself built by the template. Everything the console shows from the log or the
 * checkout is untrusted text (L-0026): an event's payload, a reason, a task's
 * instructions. Escaping by default means no page can forget to.
 *
 * Recorded text is shown as recorded, escaped, addresses included: as text it names a
 * host but never links to or loads from one. Pages name no other host in what a browser
 * follows or loads (lane-0003 criterion 5): every `href` and `action` is a path on the
 * console, and the content security policy refuses any load from elsewhere.
 */

export class Html {
	readonly #text: string;

	constructor(text: string) {
		this.#text = text;
	}

	toString(): string {
		return this.#text;
	}
}

/** A value the template accepts: text and numbers are escaped, `Html` is kept, lists are joined, and nothing is left out. */
export type Fragment = Html | string | number | boolean | null | undefined | readonly Fragment[];

export function html(strings: TemplateStringsArray, ...values: readonly Fragment[]): Html {
	let text = strings[0] ?? "";
	values.forEach((value, index) => {
		text += render(value) + (strings[index + 1] ?? "");
	});
	return new Html(text);
}

/** Text escaped for an element's content or a quoted attribute. */
export function escape(text: string): string {
	return text.replace(/[&<>"']/g, character => ESCAPES[character] ?? character);
}

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function render(value: Fragment): string {
	if (value instanceof Html) return value.toString();
	if (Array.isArray(value)) return value.map(render).join("");
	if (value === null || value === undefined || value === false) return "";
	return escape(String(value));
}
