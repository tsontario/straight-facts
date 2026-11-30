import { FACTORY_BOT } from "../control-plane/identity";
import { GATEWAY_HOST, NPM_ENDPOINT, endpointUrl } from "../gateway/endpoints";

/**
 * The checks a submission's commits pass before the control plane pushes them (decision
 * 0002 §5), the parts that need no git: whose commits they are, what they may touch,
 * lockfiles that name the gateway, and text that would reach people outside the factory.
 */

export interface CommitIdentity {
	readonly sha: string;
	readonly authorName: string;
	readonly authorEmail: string;
	readonly committerName: string;
	readonly committerEmail: string;
}

/** The `git log --format` that `parseCommits` reads: fields split by NUL, commits by a record separator. */
export const COMMIT_FORMAT = "%H%x00%an%x00%ae%x00%cn%x00%ce%x1e";

export function parseCommits(text: string): CommitIdentity[] {
	return text
		.split("\x1e")
		.map(record => record.replace(/^\n/, ""))
		.filter(record => record !== "")
		.map(record => {
			const [sha = "", authorName = "", authorEmail = "", committerName = "", committerEmail = ""] = record.split("\0");
			return { sha, authorName, authorEmail, committerName, committerEmail };
		});
}

/** The commits not both authored and committed by the factory bot (L-0031). */
export function foreignCommits(commits: readonly CommitIdentity[]): string[] {
	const bot = (name: string, email: string): boolean => name === FACTORY_BOT.name && email === FACTORY_BOT.email;
	return commits.filter(commit => !bot(commit.authorName, commit.authorEmail) || !bot(commit.committerName, commit.committerEmail)).map(commit => commit.sha);
}

/** The headers a factory commit has. Any other, such as `encoding`, `gpgsig` or `mergetag`, is refused. */
const COMMIT_HEADERS = new Set(["tree", "parent", "author", "committer"]);

/** The names of a raw commit object's headers (`git cat-file commit`) that a factory commit doesn't have. */
export function unexpectedHeaders(raw: string): string[] {
	const end = raw.indexOf("\n\n");
	const head = end === -1 ? raw : raw.slice(0, end);
	return head
		.split("\n")
		.filter(line => !line.startsWith(" "))
		.map(line => line.split(" ", 1)[0] ?? "")
		.filter(name => !COMMIT_HEADERS.has(name));
}

/** A raw commit object's message. */
export function commitMessage(raw: string): string {
	const end = raw.indexOf("\n\n");
	return end === -1 ? "" : raw.slice(end + 2);
}

/**
 * CI workflows and actions, which no task may change: a pull request's own workflows run
 * on it, with the permissions they ask for, before anyone reviews it.
 */
export function isWorkflowPath(path: string): boolean {
	return path.startsWith(".github/workflows/") || path.startsWith(".github/actions/");
}

/** Lockfiles that record each package's registry URL, which the control plane rewrites. */
export function isLockfile(path: string): boolean {
	return path === "bun.lock" || path.endsWith("/bun.lock");
}

/** Files a package manager reads registry URLs from. */
const PACKAGE_FILES = new Set(["bun.lock", "bunfig.toml", "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc", ".yarnrc", ".yarnrc.yml"]);

export function isPackageFile(path: string): boolean {
	return PACKAGE_FILES.has(path.slice(path.lastIndexOf("/") + 1));
}

/** Whether `text` names one of the gateway's endpoints, which exist only in a sandbox. */
export function namesGateway(text: string): boolean {
	return text.includes(`http://${GATEWAY_HOST}:`);
}

/** A JSON string's contents, on one line: any character but a quote or a backslash, or an escape. */
const STRING_BODY = String.raw`(?:[^"\\\n]|\\.)*`;
/**
 * A package entry in `bun.lock`, `["name@version", "<tarball URL>", ...`, whose tarball URL
 * is on the gateway's npm endpoint. The first group is the entry up to the URL.
 */
const GATEWAY_REGISTRY = `${endpointUrl(NPM_ENDPOINT)}/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const GATEWAY_TARBALL = new RegExp(String.raw`(\["${STRING_BODY}", )"${GATEWAY_REGISTRY}${STRING_BODY}"`, "g");

/**
 * A lockfile written in a sandbox records each package it installed through the gateway's
 * npm endpoint by its tarball URL there, which exists only in the sandbox. Bun records a
 * package from the public registry with an empty URL instead, and fetches such a package
 * from whichever registry it is configured with: the public one outside a sandbox, the
 * endpoint inside one. This empties each such URL, so the lockfile reads as host bun
 * writes it; the integrity hashes still pin each package. Nothing else changes, so
 * anything else that names the gateway stays for the submission to refuse. Undefined if
 * no entry names the endpoint.
 */
export function rewriteLockfile(text: string): string | undefined {
	const rewritten = text.replace(GATEWAY_TARBALL, '$1""');
	return rewritten === text ? undefined : rewritten;
}

/** GitHub's mention: an `@` and a handle, not preceded by a word character (so not an email address). */
const MENTION = /(?<!\w)@[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9_.-]+)?/g;
const ISSUE_REFERENCE = /(?<![\w-])([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+)#\d+/g;
const ISSUE_URL = /github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+)\/(?:issues|pull|discussions)\/\d+/gi;

/**
 * What in `text` would reach people outside the factory once GitHub shows it (L-0006 §1.4):
 * `@` mentions, which notify, and references to another repository's issues and pull
 * requests, which appear on them. Markdown code is not exempt: telling it from prose
 * exactly as GitHub does is more than this check should risk.
 */
export function outsideReferences(text: string, repo: string): string[] {
	const other = (name: string | undefined): boolean => name?.toLowerCase() !== repo.toLowerCase();
	return [
		...[...text.matchAll(MENTION)].map(match => match[0]),
		...[...text.matchAll(ISSUE_REFERENCE)].filter(match => other(match[1])).map(match => match[0]),
		...[...text.matchAll(ISSUE_URL)].filter(match => other(match[1])).map(match => match[0]),
	];
}

const MEDIA = /!\[|<\s*(?:img|image|picture|source|video|audio)\b/gi;

/**
 * Markup in `text` that GitHub would load from wherever it points as soon as anyone views
 * it: Markdown images and HTML media. Its address could carry anything the agent read to a
 * host it chose, with no one clicking. Markdown code is not exempt, as above.
 */
export function embeddedMedia(text: string): string[] {
	return [...text.matchAll(MEDIA)].map(match => match[0]);
}

/** File names GitHub renders as Markdown. */
const MARKDOWN = /\.(?:md|markdown|mdown|mdwn|mkd|mkdn|mkdown|mdx|livemd|ronn|workbook)$/i;

export function isMarkdownPath(path: string): boolean {
	return MARKDOWN.test(path);
}

/** A plain relative path, which GitHub serves from the repository itself. Anything else may be another host. */
const IN_REPOSITORY = /^(?![\\/]{2})[A-Za-z0-9._~/-]*$/;
/** A link reference definition, `[label]: destination`, read anywhere on a line, so in any container, with its label over lines too; a label holds no unescaped `[`, so a stray one can't swallow it. */
const DEFINITION = /\[((?:[^[\]\\]|\\.)+)\]:[^\S\n]*\n?[^\S\n]*(<[^>\n]*>|\S+)/g;
const MEDIA_OPEN = /<\s*(?:img|image|picture|source|video|audio)\b/gi;
const MEDIA_SOURCE = /(?<=^|[\s/"'])(?:src|srcset|poster)\s*=\s*("[^"]*"?|'[^']*'?|[^\s>]*)/gi;
const PARAGRAPH_END = /\n[^\S\n]*\n/g;
/** A reference label as CommonMark matches it: whitespace collapsed, case folded (so `ẞ` matches `SS`). */
const label = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase().toLowerCase();
const destination = (text: string): string => text.replace(/^<|>$/g, "");
const paragraphEnd = (text: string, from: number): number => {
	PARAGRAPH_END.lastIndex = from;
	return PARAGRAPH_END.exec(text)?.index ?? text.length;
};
/** Where the `]` closing the `[` at `open` is, within its paragraph; -1 if it isn't closed. */
function closingBracket(text: string, open: number, skipCode: boolean): number {
	const end = paragraphEnd(text, open);
	let depth = 0;
	for (let at = open; at < end; at += 1) {
		const char = text[at];
		if (char === "\\") {
			at += 1;
		} else if (char === "`" && skipCode) {
			const run = /^`+/.exec(text.slice(at))?.[0] ?? "`";
			const close = text.indexOf(run, at + run.length);
			at = close !== -1 && close < end ? close + run.length - 1 : at + run.length - 1;
		} else if (char === "[") {
			depth += 1;
		} else if (char === "]" && (depth -= 1) === 0) {
			return at;
		}
	}
	return -1;
}
/** The rest of a media tag from `from`, up to its `>` outside quotes or its paragraph's end. */
function tagText(text: string, from: number): string {
	const end = paragraphEnd(text, from);
	let quote: string | undefined;
	for (let at = from; at < end; at += 1) {
		const char = text[at];
		if (quote) {
			if (char === quote) quote = undefined;
		} else if (char === '"' || char === "'") {
			quote = char;
		} else if (char === ">") {
			return text.slice(from, at);
		}
	}
	return text.slice(from, end);
}

/**
 * The addresses of the images and other media in Markdown `text` that GitHub would fetch
 * from somewhere other than the repository when it renders the file: inline and reference
 * images, and HTML media. It reads more widely than GitHub does, never less: code is not
 * exempt, where Markdown is ambiguous both readings count, and any address that isn't a
 * plain relative path counts as outside.
 */
export function outsideImages(text: string): string[] {
	// Every definition of a label counts, though GitHub uses only the first.
	const definitions = new Map<string, string[]>();
	for (const match of text.matchAll(DEFINITION)) {
		const key = label(match[1] ?? "");
		definitions.set(key, [...(definitions.get(key) ?? []), destination(match[2] ?? "")]);
	}
	const found: string[] = [];
	for (let at = text.indexOf("!["); at !== -1; at = text.indexOf("![", at + 2)) {
		for (const skipCode of [true, false]) {
			const close = closingBracket(text, at + 1, skipCode);
			if (close === -1) continue;
			const rest = text.slice(close + 1);
			const inline = /^\(\s*(<[^>\n]*>|[^\s)]*)/.exec(rest);
			const reference = /^\[([^\]\n]*)\]/.exec(rest)?.[1];
			found.push(...(inline ? [destination(inline[1] ?? "")] : (definitions.get(label(reference || text.slice(at + 2, close))) ?? [])));
		}
	}
	for (const open of text.matchAll(MEDIA_OPEN)) {
		for (const attribute of tagText(text, open.index ?? 0).matchAll(MEDIA_SOURCE)) {
			const value = (attribute[1] ?? "").replace(/^["']|["']$/g, "");
			found.push(...value.split(",").map(candidate => candidate.trim().split(/\s+/)[0] ?? ""));
		}
	}
	return [...new Set(found)].filter(address => !IN_REPOSITORY.test(address));
}
