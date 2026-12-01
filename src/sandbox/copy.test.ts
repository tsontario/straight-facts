import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testImage } from "../images/images";
import { copyWorkspace } from "./copy";
import { SandboxError, dockerClientEnv } from "./sandbox";

/**
 * These tests run real containers. In CI they are required (decision 0002, step 1); on a
 * machine without Docker they are skipped, never silently in CI.
 */
const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (process.env.CI && !dockerAvailable) throw new Error("Docker is required for the copy tests in CI");

/** The ids of every container labelled with the task, running or not. */
function containersOf(taskId: string): string[] {
	const listed = Bun.spawnSync(["docker", "ps", "--all", "--quiet", "--filter", `label=straight-facts.task=${taskId}`], { env: dockerClientEnv() });
	return listed.stdout.toString().split("\n").filter(Boolean);
}

/** A file's path, type and mode, and a symlink's target, for every entry under `root`. */
function listing(root: string, dir = ""): string[] {
	return readdirSync(join(root, dir))
		.sort()
		.flatMap(name => {
			const path = join(dir, name);
			const stat = lstatSync(join(root, path));
			const mode = (stat.mode & 0o7777).toString(8);
			if (stat.isSymbolicLink()) return [`${path} link -> ${readlinkSync(join(root, path))}`];
			if (stat.isDirectory()) return [`${path} dir ${mode}`, ...listing(root, path)];
			return [`${path} file ${mode} ${readFileSync(join(root, path), "utf8")}`];
		});
}

describe.skipIf(!dockerAvailable)("copyWorkspace", () => {
	let image: string;
	let dir: string;
	let counter = 0;
	const task = (): { taskId: string; laneId: string; repo: string } => {
		counter += 1;
		return { taskId: `copy-${process.pid}-${counter}`, laneId: "lane-0001", repo: "tsontario/straight-facts" };
	};

	beforeAll(async () => {
		image = await testImage("sandbox");
		dir = mkdtempSync(join(tmpdir(), "sf-copy-test-"));
	}, 600_000);

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	test("copies files, directories, modes and symlinks as they are, following no link and changing nothing", async () => {
		// A host file outside the workspace, which a symlink in it points to.
		const outside = join(dir, "outside-secret.txt");
		writeFileSync(outside, "the host's content\n");
		const from = mkdtempSync(join(dir, "from-"));
		writeFileSync(join(from, "README.md"), "a repository\n");
		mkdirSync(join(from, "src", "deep"), { recursive: true });
		writeFileSync(join(from, "src", "deep", "probe.ts"), "export const probe = 1;\n");
		writeFileSync(join(from, "run.sh"), "#!/bin/sh\necho ran\n");
		chmodSync(join(from, "run.sh"), 0o755);
		writeFileSync(join(from, "private.txt"), "only mine\n");
		chmodSync(join(from, "private.txt"), 0o600);
		symlinkSync(outside, join(from, "escape"));
		symlinkSync("src/deep", join(from, "inside"));
		const before = listing(from);
		const to = mkdtempSync(join(dir, "to-"));
		const ids = task();

		await copyWorkspace(image, { ...ids, from, to });

		expect(listing(to)).toEqual(before);
		expect(listing(to)).toEqual([
			"README.md file 644 a repository\n",
			`escape link -> ${outside}`,
			"inside link -> src/deep",
			"private.txt file 600 only mine\n",
			"run.sh file 755 #!/bin/sh\necho ran\n",
			"src dir 755",
			"src/deep dir 755",
			"src/deep/probe.ts file 644 export const probe = 1;\n",
		]);
		expect(lstatSync(join(to, "escape")).isSymbolicLink()).toBe(true);
		expect(statSync(join(to, "README.md")).uid).toBe(process.getuid?.() ?? -1);
		// The source is unchanged, and the host file it points to too.
		expect(listing(from)).toEqual(before);
		expect(readFileSync(outside, "utf8")).toBe("the host's content\n");
		expect(containersOf(ids.taskId)).toEqual([]);
	}, 120_000);

	test("fails with SandboxError, and leaves no container, when the copy can't be written", async () => {
		const from = mkdtempSync(join(dir, "from-"));
		writeFileSync(join(from, "README.md"), "a repository\n");
		// A file where the copy's directory should be: Docker can't mount it as one.
		const notDirectory = join(dir, `not-a-directory-${process.pid}`);
		writeFileSync(notDirectory, "");
		const ids = task();
		const error = await copyWorkspace(image, { ...ids, from, to: notDirectory }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SandboxError);
		expect((error as SandboxError).message).toContain(`sf-copy-to-${ids.taskId}`);
		expect(containersOf(ids.taskId)).toEqual([]);
	}, 120_000);

	test("fails with SandboxError, and leaves no container, when the workspace can't be read", async () => {
		const ids = task();
		const to = mkdtempSync(join(dir, "to-"));
		const error = await copyWorkspace(image, { ...ids, from: join(dir, `missing-${process.pid}`), to }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SandboxError);
		expect(containersOf(ids.taskId)).toEqual([]);
		expect(readdirSync(to)).toEqual([]);
	}, 120_000);

	test("stops a copy larger than its limit, killing both containers", async () => {
		const from = mkdtempSync(join(dir, "from-"));
		writeFileSync(join(from, "big.bin"), new Uint8Array(4 * 1024 * 1024));
		const ids = task();
		const error = await copyWorkspace(image, { ...ids, from, to: mkdtempSync(join(dir, "to-")) }, 1024 * 1024).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SandboxError);
		expect((error as SandboxError).message).toContain("larger than 1048576 bytes");
		expect(containersOf(ids.taskId)).toEqual([]);
	}, 120_000);

	test("refuses a spec that would add flags or mounts before starting anything", async () => {
		const ids = task();
		for (const spec of [
			{ ...ids, from: "relative", to: dir },
			{ ...ids, from: dir, to: `${dir},target=/etc` },
			{ ...ids, taskId: "Not An Id", from: dir, to: dir },
		]) {
			const error = await copyWorkspace(image, spec).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SandboxError);
		}
		expect(containersOf(ids.taskId)).toEqual([]);
	});
});
