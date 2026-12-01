import { expect, test } from "bun:test";
import { join } from "node:path";
import { CodeownersError, protectedCore } from "./codeowners";

test("the factory's own CODEOWNERS protects what it lists, and nothing else", async () => {
	const isProtected = protectedCore(await Bun.file(join(import.meta.dir, "../../.github/CODEOWNERS")).text());
	const covered = ["CONSTITUTION.md", "laws/L-0001-protected-core.md", ".github/workflows/checks.yml", "src/launcher/launcher.ts", "src/orchestrator/record.ts", "images/sandbox/omp/overlay.yml"];
	const open = ["README.md", "docs/decisions/0002-containment-runtime.md", "src/tasks2/x.ts", "lawsuit.md", "CONSTITUTION.md.bak"];
	expect(covered.filter(path => !isProtected(path))).toEqual([]);
	expect(open.filter(isProtected)).toEqual([]);
});

test("a directory pattern covers what is under it; a file pattern, the file and anything under that name", () => {
	const isProtected = protectedCore("# comment\n\n/src/core/   @a\n/APPROVERS.md @a @b # trailing comment\n/tools @a\n");
	expect(["src/core/a.ts", "src/core/deep/b.ts", "APPROVERS.md", "tools", "tools/x.sh"].filter(isProtected)).toHaveLength(5);
	expect(["src/core", "src/corex/a.ts", "APPROVERS.md.old", "toolsx"].filter(isProtected)).toEqual([]);
});

test("refuses patterns it can't read exactly, rather than guessing", () => {
	for (const text of ["*.md @a", "src/ @a", "/src/**/x @a", "/src/../x @a", "/src/ ", "", "# only a comment\n"]) {
		expect(() => protectedCore(text)).toThrow(CodeownersError);
	}
});
