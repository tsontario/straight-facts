import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The pinned secret and personal-data scanner (L-0038): Betterleaks at the version
 * `scripts/install-betterleaks.sh` pins, with the factory's `.betterleaks.toml`, the only
 * place a finding can be suppressed. Inline allow comments and ignore files in the
 * scanned content are not honored.
 */

const ROOT = join(import.meta.dir, "../..");
const CONFIG = join(ROOT, ".betterleaks.toml");
/** An empty directory, given as the ignore path so no `.gitleaksignore` in the content or the working directory applies. */
const NO_IGNORES = mkdtempSync(join(tmpdir(), "sf-no-ignores-"));
const COMMON = ["--config", CONFIG, "--redact", "--no-banner", "--log-level", "warn", "--ignore-gitleaks-allow", "--gitleaks-ignore-path", NO_IGNORES];

export class ScanError extends Error {
	override readonly name = "ScanError";
}

export interface Scanner {
	/** True if the commits in `range` of the bare repository at `dir` hold no finding, by content or by path. */
	commits(dir: string, range: string): Promise<boolean>;
	/** True if `text` holds no finding. */
	text(text: string): Promise<boolean>;
}

/** The pinned Betterleaks; refuses to scan with any other version. */
export async function betterleaks(): Promise<Scanner> {
	const pinned = /^VERSION=(\S+)$/m.exec(await Bun.file(join(ROOT, "scripts/install-betterleaks.sh")).text())?.[1];
	const found = (await run(["betterleaks", "version"])).stdout.trim();
	if (!pinned || found !== pinned) throw new ScanError(`the pinned Betterleaks ${pinned ?? "(unknown)"} is not installed (found ${found || "none"}); run scripts/install-betterleaks.sh`);
	return {
		// A merge shows no diff unless asked, and its files would miss the rules that match on a path.
		commits: async (dir, range) => verdict(await run(["betterleaks", "git", dir, `--log-opts=--diff-merges=first-parent ${range}`, ...COMMON])),
		text: async text => verdict(await run(["betterleaks", "stdin", ...COMMON], text)),
	};
}

/** Betterleaks exits 0 when clean and 1 on a finding; anything else is a failed scan. */
function verdict(result: { code: number; stderr: string }): boolean {
	if (result.code === 0) return true;
	if (result.code === 1) return false;
	throw new ScanError(`Betterleaks failed (exit ${result.code}): ${result.stderr.trim().slice(0, 500)}`);
}

/** The git Betterleaks runs sees no system or user configuration, as the control plane's own doesn't. */
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: mkdtempSync(join(tmpdir(), "sf-scan-home-")) };

async function run(command: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(command, {
		stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...GIT_ENV },
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, stdout, stderr };
}
