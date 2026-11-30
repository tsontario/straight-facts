import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Only the launcher uses an agent runtime (decision 0006 §1): this test fails on any import
 * of `src/launcher/runtimes/` from outside `src/launcher/launcher.ts` and the runtimes
 * directory itself. `bun test` runs it, in CI too (.github/workflows/checks.yml).
 *
 * Limit: it reads specifiers written as string literals. A computed one, such as a variable
 * passed to `import()`, a concatenation, a template with `${}`, or `Bun.resolveSync`, can't
 * be caught by reading the text. Every module involved is protected core, which an approver
 * reviews (L-0001).
 */

/** The repository's root, by its real path: Bun gives a module's directory with links resolved. */
const ROOT = resolve(import.meta.dir, "../../..");
const RUNTIMES = join(ROOT, "src", "launcher", "runtimes");
/** The modules that may import a runtime module, besides the runtimes' own. */
const ALLOWED = new Set([join(ROOT, "src", "launcher", "launcher.ts")]);
/** The source files' extensions, which a specifier may also leave out. */
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/**
 * A module specifier: of `import` and `import type`, `export ... from`, a side-effect
 * `import`, dynamic `import()`, `require()`, `require.resolve()` and `import.meta.resolve()`,
 * and Bun's `mock.module()`. The text is read, not parsed, so a specifier in a comment or a
 * string counts too: the test errs towards failing.
 */
const SPECIFIER = /(?:\bfrom|\bimport|\b(?:import|require|resolve|module)\s*\()\s*(["'`])([^"'`\n]*)\1/g;

function isSource(name: string): boolean {
	return EXTENSIONS.some(extension => name.endsWith(extension));
}

interface Tree {
	readonly files: string[];
	readonly links: string[];
}

/**
 * The source files and symbolic links under `dir`, skipping dependencies and dot-directories
 * (git's, editors' and agents'). A link isn't followed: where it leads is checked instead.
 */
function walk(dir: string, found: Tree = { files: [], links: [] }): Tree {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isSymbolicLink()) found.links.push(path);
		else if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") walk(path, found);
		else if (entry.isFile() && isSource(entry.name)) found.files.push(path);
	}
	return found;
}

/** Whether `path` is `dir` or inside it; case-insensitively, as macOS's filesystem resolves it. */
function within(dir: string, path: string): boolean {
	const rest = relative(dir.toLowerCase(), path.toLowerCase());
	return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/**
 * `path` with its symbolic links resolved: the module's own, found as named or with a
 * source extension, or else its nearest existing directory's.
 */
function real(path: string): string {
	const module = [path, ...EXTENSIONS.map(extension => `${path}${extension}`)].find(candidate => existsSync(candidate));
	if (module !== undefined) return realpathSync(module);
	let dir = dirname(path);
	let rest = basename(path);
	while (!existsSync(dir) && dirname(dir) !== dir) {
		rest = join(basename(dir), rest);
		dir = dirname(dir);
	}
	return join(realpathSync(dir), rest);
}

/**
 * Whether a specifier in `file` names a module in the runtimes directory, or the directory.
 * A relative one is resolved from the file. Any other is resolved as Bun resolves it, through
 * `node_modules` and any alias or linked dependency; failing that, from the repository's root,
 * so an absolute path counts. Symbolic links are resolved, as Bun resolves them.
 */
function reachesRuntimes(file: string, specifier: string): boolean {
	if (specifier.startsWith(".")) return within(RUNTIMES, real(resolve(dirname(file), specifier)));
	let resolved: string | undefined;
	try {
		resolved = Bun.resolveSync(specifier, dirname(file));
	} catch {
		// Not a module Bun finds, such as a runtime module that doesn't exist yet.
	}
	return within(RUNTIMES, real(resolved !== undefined && isAbsolute(resolved) ? resolved : resolve(ROOT, specifier)));
}

/** Each import of a runtime module by a file that may not import one, as `file: specifier`. */
function violations(files: readonly string[], read: (file: string) => string): string[] {
	return files
		.filter(file => !ALLOWED.has(file) && !within(RUNTIMES, file))
		.flatMap(file => [...read(file).matchAll(SPECIFIER)].map(match => match[2] ?? "").filter(specifier => reachesRuntimes(file, specifier)).map(specifier => `${relative(ROOT, file)}: ${specifier}`));
}

/** Each symbolic link that leads into the runtimes directory, as `link -> target`. */
function linkViolations(links: readonly string[]): string[] {
	return links.filter(link => existsSync(link) && within(RUNTIMES, realpathSync(link))).map(link => `${relative(ROOT, link)} -> ${relative(ROOT, realpathSync(link))}`);
}

const at = (path: string): string => join(ROOT, ...path.split("/"));

let scratch: string | undefined;
afterEach(() => {
	if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	scratch = undefined;
});

test("no module outside the launcher imports an agent runtime", () => {
	const { files, links } = walk(ROOT);
	// The walk reaches every depth and leaves out dependencies.
	expect(files).toContain(at("src/launcher/launcher.ts"));
	expect(files).toContain(at("src/launcher/runtimes/omp/rpc.ts"));
	expect(files).toContain(at("src/approvals/tool.ts"));
	expect(files.filter(file => file.split(sep).includes("node_modules"))).toEqual([]);
	const read = (file: string): string => readFileSync(file, "utf8");
	// The launcher's own imports of a runtime are found, and allowed.
	expect(violations([at("src/launcher/run.ts")], () => read(at("src/launcher/launcher.ts")))).not.toEqual([]);
	expect(violations(files, read)).toEqual([]);
	expect(linkViolations(links)).toEqual([]);
});

test("no path alias can route an import around the check", () => {
	const tsconfig = Bun.JSONC.parse(readFileSync(at("tsconfig.json"), "utf8")) as { readonly compilerOptions?: object };
	expect(tsconfig.compilerOptions).not.toHaveProperty("paths");
	expect(tsconfig.compilerOptions).not.toHaveProperty("baseUrl");
	// An inherited configuration could bring aliases of its own.
	expect(tsconfig).not.toHaveProperty("extends");
	const manifest = JSON.parse(readFileSync(at("package.json"), "utf8")) as Readonly<Record<string, unknown>>;
	expect(manifest).not.toHaveProperty("imports");
	// A workspace or a local dependency is linked into node_modules, where a bare specifier finds it.
	expect(manifest).not.toHaveProperty("workspaces");
	const dependencies = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap(field => Object.entries((manifest[field] ?? {}) as Readonly<Record<string, string>>));
	expect(dependencies.length).toBeGreaterThan(0);
	expect(dependencies.filter(([, version]) => /^(?:link:|file:|workspace:|portal:|[./~])/.test(version))).toEqual([]);
});

test("follows symbolic links into the runtimes directory, from specifiers and in the walk", () => {
	const dir = mkdtempSync(join(tmpdir(), "sf-boundary-"));
	scratch = dir;
	symlinkSync(join(RUNTIMES, "omp"), join(dir, "linked-dir"));
	symlinkSync(join(RUNTIMES, "omp", "rpc.ts"), join(dir, "linked-file.ts"));
	symlinkSync(join(ROOT, "src", "changes"), join(dir, "elsewhere"));
	symlinkSync(join(dir, "nothing"), join(dir, "dangling"));
	mkdirSync(join(dir, "deeper"));
	// A linked dependency, as `link:`, `file:` or a workspace would make it.
	mkdirSync(join(dir, "node_modules"));
	symlinkSync(RUNTIMES, join(dir, "node_modules", "linked-dependency"));
	const file = join(dir, "deeper", "x.ts");
	writeFileSync(file, "");
	for (const source of [
		'import { omp } from "../linked-dir/omp";',
		'import "../linked-dir";',
		'import type { Declared } from "../linked-dir/declared";',
		'import { OmpRpc } from "../linked-file";',
		'import { OmpRpc } from "../linked-file.ts";',
		'import { omp } from "linked-dependency/omp/omp";',
	]) {
		expect({ source, found: violations([file], () => source).length }).toEqual({ source, found: 1 });
	}
	expect(violations([file], () => 'import { submitWorkTool } from "../elsewhere/tool";\nimport "../dangling/x";')).toEqual([]);
	const { files, links } = walk(dir);
	expect(files).toEqual([file]);
	expect(links.sort()).toEqual(["dangling", "elsewhere", "linked-dir", "linked-file.ts"].map(name => join(dir, name)));
	expect(linkViolations(links)).toEqual(["linked-dir -> src/launcher/runtimes/omp", "linked-file.ts -> src/launcher/runtimes/omp/rpc.ts"].map(found => `${relative(ROOT, dir)}/${found}`));
});

test("reads a built-in module the same from any working directory", () => {
	const cwd = process.cwd();
	try {
		process.chdir(join(RUNTIMES, "omp"));
		expect(violations([at("src/changes/x.ts")], () => 'import { join } from "node:path";\nimport { test } from "bun:test";\nimport { readFileSync } from "fs";')).toEqual([]);
	} finally {
		process.chdir(cwd);
	}
});

test("compares paths case-insensitively, as macOS's filesystem resolves them", () => {
	expect(within(RUNTIMES, join(RUNTIMES.toUpperCase(), "omp"))).toBe(true);
	expect(within(RUNTIMES.toUpperCase(), join(ROOT, "src", "launcher"))).toBe(false);
});

test("reads every source file's extension", () => {
	for (const name of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.d.ts", "a.js", "a.jsx", "a.mjs", "a.cjs"]) expect(isSource(name)).toBe(true);
	for (const name of ["a.md", "a.json", "a.ts.orig", "ts"]) expect(isSource(name)).toBe(false);
});

test("catches every form of import of a runtime module, from any depth", () => {
	const cases: [file: string, source: string][] = [
		["src/changes/x.ts", 'import { omp } from "../launcher/runtimes/omp/omp";'],
		["src/changes/x.ts", "import type { AgentRuntime } from '../launcher/runtimes/runtime';"],
		["src/changes/x.ts", 'import { type AgentSession } from "../launcher/runtimes/runtime";'],
		["src/changes/x.ts", 'import "../launcher/runtimes/omp/rpc";'],
		["src/changes/x.ts", 'import * as rpc from "../launcher/runtimes/omp/rpc";'],
		["src/changes/x.ts", 'import {\n\tomp,\n} from\n\t"../launcher/runtimes/omp/omp";'],
		["src/changes/x.ts", 'export { omp } from "../launcher/runtimes/omp/omp";'],
		["src/changes/x.ts", "export * from '../launcher/runtimes/runtime';"],
		["src/changes/x.ts", 'export type { AgentSession } from "../launcher/runtimes/runtime";'],
		["src/changes/x.ts", 'const loaded = await import("../launcher/runtimes/omp/omp");'],
		["src/changes/x.ts", "const loaded = await import(`../launcher/runtimes/omp/omp`);"],
		["src/changes/x.ts", 'const loaded = await import(\n\t"../launcher/runtimes/omp/omp"\n);'],
		["src/changes/x.ts", 'type Runtime = typeof import("../launcher/runtimes/runtime");'],
		["src/changes/x.ts", 'const loaded = require("../launcher/runtimes/omp/omp");'],
		["src/changes/x.ts", 'import loaded = require("../launcher/runtimes/omp/omp");'],
		["src/changes/x.ts", 'const path = require.resolve("../launcher/runtimes/omp/omp");'],
		["src/changes/x.ts", 'const path = import.meta.resolve("../launcher/runtimes/omp/omp");'],
		["src/changes/x.test.ts", 'mock.module("../launcher/runtimes/omp/rpc", () => ({}));'],
		["src/changes/x.ts", 'import { omp } from "../launcher/runtimes";'],
		["src/changes/x.ts", 'import { omp } from "../launcher/runtimes/";'],
		["src/a/b/c/d.ts", 'import { omp } from "../../../launcher/runtimes/omp/omp";'],
		["src/launcher/run.ts", 'import { omp } from "./runtimes/omp/omp";'],
		["src/launcher/run.ts", 'import { omp } from "./elsewhere/../runtimes/omp/omp";'],
		["src/launcher/run.ts", 'import { omp } from "./Runtimes/omp/omp";'],
		["src/launcher/run.ts", `import { omp } from "${RUNTIMES}/omp/omp";`],
		["scripts/x.mjs", 'import { omp } from "../src/launcher/runtimes/omp/omp.ts";'],
		["src/changes/x.ts", 'import { omp } from "src/launcher/runtimes/omp/omp";'],
		// The launcher's other modules and tests, and a directory beside the runtimes', may not.
		["src/launcher/launcher.test.ts", 'import { omp } from "./runtimes/omp/omp";'],
		["src/launcher/rescan.ts", 'import type { AgentSession } from "./runtimes/runtime";'],
		["src/launcher/runtimes-old/x.ts", 'import { omp } from "../runtimes/omp/omp";'],
	];
	for (const [file, source] of cases) expect({ file, source, found: violations([at(file)], () => source).length }).toEqual({ file, source, found: 1 });
});

test("lets the launcher and the runtimes import runtime modules, and ignores imports that reach none", () => {
	const cases: [file: string, source: string][] = [
		["src/launcher/launcher.ts", 'import { omp } from "./runtimes/omp/omp";\nimport { RuntimeError } from "./runtimes/runtime";'],
		["src/launcher/runtimes/omp/omp.ts", 'import type { AgentRuntime } from "../runtime";\nimport { OmpRpc } from "./rpc";'],
		["src/launcher/runtimes/claude-code/claude-code.ts", 'import { OmpRpc } from "../omp/rpc";'],
		["src/launcher/runtimes/omp/rpc.ts", 'import { HostToolError } from "../../host-tool";'],
		["src/changes/tool.ts", 'import { HostToolError, type HostTool } from "../launcher/host-tool";'],
		["src/launcher/run.ts", 'import { launchTask } from "./launcher";\nimport { x } from "./runtimes-old/x";\nimport { y } from "../launcher/runtimes.json";'],
		["src/changes/x.ts", 'import { expect } from "bun:test";\nimport { join } from "node:path";\nimport runtimes from "runtimes";\nimport "../launcher";'],
	];
	for (const [file, source] of cases) expect({ file, source, found: violations([at(file)], () => source) }).toEqual({ file, source, found: [] });
});
