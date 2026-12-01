import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedRemote, sh, type Seeded } from "../orchestrator/test-support";
import { ControlClone } from "./clone";
import { GitError } from "./git";

describe("fetching into a control clone", () => {
	let dir: string;
	let seeded: Seeded;
	let lock: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sf-clone-"));
		seeded = seedRemote(dir);
		lock = join(dir, "clone.git", "sf-fetch.lock");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Whether `work` is still pending after `ms` of real time. The lock is a file that git
	 * subprocesses and other processes see, so its wait runs on the real clock.
	 */
	const pendingAfter = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
		let settled = false;
		void work.then(
			() => (settled = true),
			() => (settled = true),
		);
		await Bun.sleep(ms);
		return !settled;
	};

	test("waits while another running process holds the fetch lock, then fetches and releases it", async () => {
		const clone = await ControlClone.open(join(dir, "clone.git"), seeded.remote);
		// This process runs, so its id holds the lock as another process's would.
		writeFileSync(lock, `${process.pid}\n`);
		const branch = clone.fetchBranch("main", "refs/sf/remote-main/t-1");
		const bundleFile = join(dir, "main.bundle");
		sh(seeded.remote, ["bundle", "create", "--quiet", bundleFile, "HEAD"]);
		const bundle = clone.fetchBundle(bundleFile, "refs/sf/incoming/t-1");
		expect(await pendingAfter(branch, 300)).toBe(true);
		expect(await pendingAfter(bundle, 0)).toBe(true);
		rmSync(lock);
		expect(await branch).toBe(seeded.main);
		expect(await bundle).toBe(seeded.main);
		expect(existsSync(lock)).toBe(false);
	});

	test("takes over a lock whose holder no longer runs", async () => {
		const clone = await ControlClone.open(join(dir, "clone.git"), seeded.remote, { lockWaitMs: 5_000 });
		const exited = Bun.spawn(["true"]);
		await exited.exited;
		writeFileSync(lock, `${exited.pid}\n`);
		const started = Date.now();
		expect(await clone.fetchBranch("main", "refs/sf/remote-main/t-1")).toBe(seeded.main);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(existsSync(lock)).toBe(false);
	});

	/** Writes the lock file, last modified `ageMs` ago. */
	const lockAged = (holder: string, ageMs: number): void => {
		writeFileSync(lock, holder);
		const then = new Date(Date.now() - ageMs);
		utimesSync(lock, then, then);
	};

	test("gives up after its wait, naming the lock, and leaves another's lock in place", async () => {
		const clone = await ControlClone.open(join(dir, "clone.git"), seeded.remote, { lockWaitMs: 200 });
		// A running holder's lock; and locks without a process id, made under 5 seconds ago,
		// whose holders may be about to write it: all held.
		for (const [holder, ageMs] of [[`${process.pid}\n`, 60_000], ["", 0], ["", 4_000], ["not a pid\n", 4_000]] as const) {
			lockAged(holder, ageMs);
			const error = await clone.fetchBranch("main", "refs/sf/remote-main/t-1").catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(GitError);
			expect((error as GitError).message).toBe(`another fetch into ${join(dir, "clone.git")} has held ${lock} for 0.2s; if no fetch is going, remove that file`);
			expect(readFileSync(lock, "utf8")).toBe(holder);
		}
	});

	test("takes over a lock left without a process id for 5 seconds, whose holder stopped before writing it", async () => {
		const clone = await ControlClone.open(join(dir, "clone.git"), seeded.remote, { lockWaitMs: 200 });
		for (const holder of ["", "not a pid\n", "0\n"]) {
			lockAged(holder, 6_000);
			expect(await clone.fetchBranch("main", "refs/sf/remote-main/t-1")).toBe(seeded.main);
			expect(existsSync(lock)).toBe(false);
		}
	});

	test("releases the lock when the fetch fails", async () => {
		const clone = await ControlClone.open(join(dir, "clone.git"), seeded.remote);
		const error = await clone.fetchBundle(join(dir, "no-such.bundle"), "refs/sf/incoming/t-1").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(GitError);
		expect(existsSync(lock)).toBe(false);
	});
});

test("is created safely by several processes opening the same new clone at once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sf-clone-race-"));
	try {
		const go = join(dir, "go");
		const clone = join(dir, "clones", "owner", "repo.git");
		// Each process waits for `go`, so all of them create the clone at about the same moment.
		const script = [
			`import { existsSync } from "node:fs";`,
			`import { ControlClone } from ${JSON.stringify(join(import.meta.dir, "clone.ts"))};`,
			`while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(1);`,
			`const opened = await ControlClone.open(${JSON.stringify(clone)}, ${JSON.stringify(dir)});`,
			`console.log((await opened.run(["rev-parse", "--is-bare-repository"])).trim());`,
		].join("\n");
		const openers = Array.from({ length: 8 }, () => Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" }));
		writeFileSync(go, "");
		const results = await Promise.all(openers.map(async proc => [await proc.exited, (await new Response(proc.stdout).text()).trim(), (await new Response(proc.stderr).text()).trim()]));
		expect(results).toEqual(openers.map(() => [0, "true", ""]));
		// Nothing is left beside the clone but the clone itself.
		expect(readdirSync(join(dir, "clones", "owner"))).toEqual(["repo.git"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("refuses a clone path that holds something other than a bare repository, leaving nothing of its own", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sf-clone-stray-"));
	try {
		const clone = join(dir, "repo.git");
		mkdirSync(clone);
		writeFileSync(join(clone, "stray"), "not a repository\n");
		const refused = await ControlClone.open(clone, dir).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(GitError);
		expect((refused as Error).message).toBe(`${clone} exists and is not a bare repository`);
		expect(readdirSync(dir)).toEqual(["repo.git"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
