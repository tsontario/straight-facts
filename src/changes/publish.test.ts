import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClone } from "./clone";
import { FACTORY_REMOTE, PublishError, factoryPublisher } from "./publish";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sf-publish-test-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("publishes only to the factory's own repository, the one the submission was checked against", async () => {
	const other = await ControlClone.open(join(root, "other.git"), "https://github.com/someone/else.git");
	const error = await factoryPublisher()
		.push(other, "a".repeat(40), "sf/t-1")
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(PublishError);
	expect((error as Error).message).toBe(`the factory publishes only to ${FACTORY_REMOTE}, not https://github.com/someone/else.git`);
});
