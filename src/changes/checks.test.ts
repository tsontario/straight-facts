import { expect, test } from "bun:test";
import { rewriteLockfile } from "./checks";

/**
 * The lockfile bun 1.4.5 wrote outside a sandbox, against the public registry, for a
 * package.json with `@isaacs/string-locale-compare` 1.1.0 and `left-pad` 1.3.0. The one it
 * wrote for the same package.json in a sandbox whose profile lists the npm registry
 * differed only in each package's tarball URL, on the gateway's endpoint.
 */
const HOST_LOCK = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": {
        "@isaacs/string-locale-compare": "1.1.0",
        "left-pad": "1.3.0",
      },
    },
  },
  "packages": {
    "@isaacs/string-locale-compare": ["@isaacs/string-locale-compare@1.1.0", "", {}, "sha512-SQ7Kzhh9+D+ZW9MA0zkYv3VXhIDNx+LzM6EJ+/65I3QY+enU6Itte7E5XX7EWrqLW2FN4n06GWzBnPoC3th2aQ=="],

    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA=="],
  }
}
`;
const SANDBOX_LOCK = HOST_LOCK.replace(
	'"@isaacs/string-locale-compare@1.1.0", ""',
	'"@isaacs/string-locale-compare@1.1.0", "http://gateway:4873/@isaacs/string-locale-compare/-/string-locale-compare-1.1.0.tgz"',
).replace('"left-pad@1.3.0", ""', '"left-pad@1.3.0", "http://gateway:4873/left-pad/-/left-pad-1.3.0.tgz"');

test("a lockfile written through the gateway becomes, byte for byte, what bun writes against the public registry", () => {
	expect(SANDBOX_LOCK).toContain("http://gateway:4873/@isaacs/string-locale-compare/-/string-locale-compare-1.1.0.tgz");
	expect(rewriteLockfile(SANDBOX_LOCK)).toBe(HOST_LOCK);
	// Nothing to do for a lockfile that doesn't name the endpoint.
	expect(rewriteLockfile(HOST_LOCK)).toBeUndefined();
});

test("changes only registry packages' tarball URLs on the npm endpoint", () => {
	const untouched = [
		// Another registry's tarball.
		`"a": ["a@1.0.0", "https://npm.example/a/-/a-1.0.0.tgz", {}, "sha512-a"],`,
		// The public registry's, as an older rewrite left it.
		`"b": ["b@1.0.0", "https://registry.npmjs.org/b/-/b-1.0.0.tgz", {}, "sha512-b"],`,
		// The gateway's GitHub endpoint, and its own name on another port.
		`"c": ["c@1.0.0", "http://gateway:4874/o/c/archive/v1.tgz", {}, "sha512-c"],`,
		`"d": ["d@1.0.0", "http://gateway:48730/d/-/d-1.0.0.tgz", {}, "sha512-d"],`,
		// Dependencies on a tarball URL and on a git repository, whose specifiers are their sources.
		`"e": ["e@http://gateway:4873/e/-/e-1.0.0.tgz", {}, "sha512-e"],`,
		`"f": ["f@github:o/f#0123456", {}, "o-f-0123456"],`,
		`"g": ["g@https://codeload.github.com/o/g/tar.gz/0123456", {}, "sha512-g"],`,
		// A package that depends on a tarball URL on the endpoint.
		`"i": ["i@1.0.0", "", { "dependencies": { "e": "http://gateway:4873/e/-/e-1.0.0.tgz" } }, "sha512-i"],`,
	];
	const rewritten = `"h": ["h@1.0.0", "http://gateway:4873/h/-/h-1.0.0.tgz", { "dependencies": { "a": "1.0.0" } }, "sha512-h"],`;
	const lock = (entries: string[]): string => `{\n  "packages": {\n${entries.map(entry => `    ${entry}\n`).join("")}  }\n}\n`;
	expect(rewriteLockfile(lock(untouched))).toBeUndefined();
	expect(rewriteLockfile(lock([...untouched, rewritten]))).toBe(lock([...untouched, `"h": ["h@1.0.0", "", { "dependencies": { "a": "1.0.0" } }, "sha512-h"],`]));
});
