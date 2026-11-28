/**
 * The protected core (L-0001 §3), read from a repository's `.github/CODEOWNERS`, its one
 * declaration. The taxonomy's `@protected-core` token stands for these paths (L-0009).
 *
 * Only anchored paths are accepted (`/file` and `/dir/`), as the factory's own file uses;
 * any other pattern is refused rather than guessed at. As on GitHub, a pattern without a
 * trailing slash also covers everything under a directory of that name.
 */

const ANCHORED = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/;

export class CodeownersError extends Error {
	override readonly name = "CodeownersError";
}

/** Whether a repository-relative path is in the protected core that `text` declares. */
export function protectedCore(text: string): (path: string) => boolean {
	const patterns: { readonly path: string; readonly directory: boolean }[] = [];
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.replace(/#.*$/, "").trim();
		if (line === "") continue;
		const [pattern = "", ...owners] = line.split(/\s+/);
		if (!ANCHORED.test(pattern) || pattern.split("/").some(part => part === "." || part === "..")) {
			throw new CodeownersError(`CODEOWNERS line ${index + 1}: only anchored paths such as /dir/ or /file are supported, not ${JSON.stringify(pattern)}`);
		}
		if (owners.length === 0) throw new CodeownersError(`CODEOWNERS line ${index + 1}: ${pattern} names no owner`);
		patterns.push({ path: pattern.replace(/^\/|\/$/g, ""), directory: pattern.endsWith("/") });
	}
	if (patterns.length === 0) throw new CodeownersError("CODEOWNERS declares no protected paths");
	return path => patterns.some(pattern => path.startsWith(`${pattern.path}/`) || (!pattern.directory && path === pattern.path));
}
