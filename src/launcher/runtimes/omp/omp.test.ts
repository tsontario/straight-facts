import { expect, test } from "bun:test";
import { RuntimeError, type SandboxStdin } from "../runtime";
import { omp } from "./omp";

/** A sandbox's streams, with what the session writes recorded and `emit` writing omp's frames. */
function fakeSandbox() {
	const sent: unknown[] = [];
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const out = writable.getWriter();
	let ended = false;
	const stdin: SandboxStdin = {
		write: data => {
			for (const line of data.split("\n").filter(Boolean)) sent.push(JSON.parse(line));
		},
		end: () => {
			ended = true;
		},
	};
	const emit = async (frame: unknown): Promise<void> => {
		await out.write(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
		await Bun.sleep(0);
		await Bun.sleep(0);
	};
	return { streams: { stdin, stdout: readable }, sent, emit, finish: () => out.close(), ended: () => ended };
}

test("runs omp's session script in the sandbox, with the model as omp names it", () => {
	expect(omp.name).toBe("omp");
	expect(omp.command("claude-test-1")).toEqual(["sf-session", "--model", "anthropic/claude-test-1"]);
});

test("drives the session over the sandbox's stdin and stdout, and gives the agent the host tools through set_host_tools", async () => {
	const sandbox = fakeSandbox();
	const session = omp.start(sandbox.streams);
	await sandbox.emit({ type: "ready", protocolVersion: 1 });
	expect(await session.ready()).toMatchObject({ type: "ready" });
	const tool = { name: "submit_work", label: "Submit work", description: "d", parameters: { type: "object" }, run: async () => "ok" };
	const registering = session.setHostTools([tool]);
	expect(sandbox.sent).toEqual([{ id: "sf-1", type: "set_host_tools", tools: [{ name: "submit_work", label: "Submit work", description: "d", parameters: { type: "object" }, loadMode: "essential" }] }]);
	await sandbox.emit({ type: "response", id: "sf-1", command: "set_host_tools", success: true });
	await registering;
	const closing = session.close();
	expect(sandbox.ended()).toBe(true);
	await sandbox.finish();
	await closing;
});

test("fails a session whose output ends before omp is ready with a RuntimeError, which the launcher reads as omp exiting by itself", async () => {
	const sandbox = fakeSandbox();
	const session = omp.start(sandbox.streams);
	await sandbox.finish();
	const error = await session.ready().catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(RuntimeError);
	expect((error as Error).message).toBe("omp ended its output");
});
