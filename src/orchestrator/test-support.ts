import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** For tests: task files, and git repositories to check tasks against. */

/** A task file's text: a valid docs task on `model`, with `fields` replacing or adding top-level keys, `[budget]` last. */
export function taskToml(model: string, fields: Readonly<Record<string, unknown>> = {}, budget: { readonly money_usd: number; readonly tokens: number } = { money_usd: 2, tokens: 2_000_000 }): string {
	const all: Record<string, unknown> = {
		id: "t-docs-0001",
		lane: "lane-0002",
		kind: "docs",
		base: "main",
		model,
		deadline_minutes: 10,
		acceptance: ["docs/hand-run.md exists and says how to run a task by hand"],
		instructions: "Write docs/hand-run.md.\n",
		...fields,
	};
	const lines = Object.entries(all)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
	return `${lines.join("\n")}\n[budget]\nmoney_usd = ${budget.money_usd}\ntokens = ${budget.tokens}\n`;
}

/** Plain git, for building the tests' own repositories. */
export function sh(dir: string, args: string[]): string {
	const identity = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone", GIT_COMMITTER_EMAIL: "someone@example.com" };
	const result = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...identity } });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

export interface Seeded {
	readonly remote: string;
	/** main's one commit. */
	readonly main: string;
	/** A commit only on the branch `side`. */
	readonly side: string;
}

/** A bare repository whose `main` has one commit, and a commit pushed only to `side`. */
export function seedRemote(root: string): Seeded {
	const seed = join(root, "seed");
	mkdirSync(seed, { recursive: true });
	sh(seed, ["init", "--quiet", "--initial-branch=main"]);
	writeFileSync(join(seed, "README.md"), "a repository\n");
	sh(seed, ["add", "--all"]);
	sh(seed, ["commit", "--quiet", "-m", "first"]);
	const main = sh(seed, ["rev-parse", "HEAD"]);
	const remote = join(root, "remote.git");
	sh(root, ["clone", "--quiet", "--bare", seed, remote]);
	sh(seed, ["commit", "--quiet", "--allow-empty", "-m", "not on main"]);
	const side = sh(seed, ["rev-parse", "HEAD"]);
	sh(seed, ["push", "--quiet", remote, "HEAD:refs/heads/side"]);
	return { remote, main, side };
}
