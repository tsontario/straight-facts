import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Only the launcher uses an agent runtime (decision 0006 §1): this test fails on any import
 * of `src/launcher/runtimes/` from outside `src/launcher/launcher.ts` and the runtimes
 * directory itself. `bun test` runs it, in CI too (.github/workflows/checks.yml).
 */

const ROOT = resolve(import.meta.dir, "../../..");
const RUNTIMES = join(ROOT, "src", "launcher", "runtimes");
/** The modules that may import a runtime module, besides the runtimes' own. */
const ALLOWED = new Set([join(ROOT, "src", "launcher", "launcher.ts")]);
const SOURCE = /\.[cm]?[jt]sx?$/;
/**
 * A module specifier: of `import` and `import type`, `export ... from`, a side-effect
 * `import`, dynamic `import()`, `require()`, `require.resolve()` and `import.meta.resolve()`,
 * and Bun's `mock.module()`. The text is read, not parsed, so a specifier in a comment or a
 * string counts too: the test errs towards failing.
 */
const SPECIFIER = /(?:\bfrom|\bimport|\b(?:import|require|resolve|module)\s*\()\s*(["'`])([^"'`\n]*)\1/g;

/** The source files under `dir`, skipping dependencies and dot-directories (git's, editors' and agents'). */
function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name.startsWith(".") || entry.name === "node_modules" ? [] : sourceFiles(path);
		return entry.isFile() && SOURCE.test(entry.name) ? [path] : [];
	});
}

/** Whether `path` is `dir` or inside it; case-insensitively, as macOS's filesystem resolves it. */
function within(dir: string, path: string): boolean {
	const rest = relative(dir.toLowerCase(), path.toLowerCase());
	return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/**
 * Whether a specifier in `file` names a module in the runtimes directory, or the directory.
 * A relative one is resolved from the file; any other from the repository's root, so an
 * absolute path counts, and so would a path from the root if a `baseUrl` ever allowed one.
 */
function reachesRuntimes(file: string, specifier: string): boolean {
	return within(RUNTIMES, resolve(specifier.startsWith(".") ? dirname(file) : ROOT, specifier));
}

/** Each import of a runtime module by a file that may not import one, as `file: specifier`. */
function violations(files: readonly string[], read: (file: string) => string): string[] {
	return files
		.filter(file => !ALLOWED.has(file) && !within(RUNTIMES, file))
		.flatMap(file => [...read(file).matchAll(SPECIFIER)].map(match => match[2] ?? "").filter(specifier => reachesRuntimes(file, specifier)).map(specifier => `${relative(ROOT, file)}: ${specifier}`));
}

const at = (path: string): string => join(ROOT, ...path.split("/"));

test("no module outside the launcher imports an agent runtime", () => {
	const files = sourceFiles(ROOT);
	// The walk reaches every depth and leaves out dependencies.
	expect(files).toContain(at("src/launcher/launcher.ts"));
	expect(files).toContain(at("src/launcher/runtimes/omp/rpc.ts"));
	expect(files).toContain(at("src/approvals/tool.ts"));
	expect(files.filter(file => file.split(sep).includes("node_modules"))).toEqual([]);
	const read = (file: string): string => readFileSync(file, "utf8");
	// The launcher's own imports of a runtime are found, and allowed.
	expect(violations([at("src/launcher/run.ts")], () => read(at("src/launcher/launcher.ts")))).not.toEqual([]);
	expect(violations(files, read)).toEqual([]);
});

test("reads every source file's extension", () => {
	for (const name of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.d.ts", "a.js", "a.jsx", "a.mjs", "a.cjs"]) expect(SOURCE.test(name)).toBe(true);
	for (const name of ["a.md", "a.json", "a.ts.orig", "ts"]) expect(SOURCE.test(name)).toBe(false);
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
