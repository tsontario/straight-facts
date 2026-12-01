import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
