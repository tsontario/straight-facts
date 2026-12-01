import { expect, test } from "bun:test";
import { HostToolError, type HostTool } from "../../host-tool";
import type { SandboxStdin as RpcWriter } from "../runtime";
import { OmpRpc, RpcError, type RpcFrame } from "./rpc";
import { isRecord } from "../../../util/guards";

/** An omp stand-in: what the client sends is recorded, and `emit` writes omp's frames. */
function fakeOmp() {
	const sent: Record<string, unknown>[] = [];
	const events: RpcFrame[] = [];
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const out = writable.getWriter();
	const encoder = new TextEncoder();
	let ended = false;
	const stdin: RpcWriter = {
		write: data => {
			for (const line of data.split("\n").filter(Boolean)) sent.push(JSON.parse(line) as Record<string, unknown>);
		},
		end: () => {
			ended = true;
		},
	};
	const rpc = new OmpRpc(stdin, readable, frame => events.push(frame));
	// The client reads in its own loop; awaiting the write and two turns lets it dispatch.
	const emit = async (frame: unknown): Promise<void> => {
		await out.write(encoder.encode(typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`));
		await Bun.sleep(0);
		await Bun.sleep(0);
	};
	return { rpc, sent, events, emit, finish: () => out.close(), ended: () => ended };
}

function tracked<T>(promise: Promise<T>): { promise: Promise<T>; done: () => boolean } {
	let done = false;
	promise.then(
		() => (done = true),
		() => (done = true),
	);
	return { promise, done: () => done };
}

/**
 * The error a promise rejects with. Bun's `expect(promise).rejects` blocks on the promise
 * at once, so it can't be set up before the frame that settles it; this can.
 */
function rejection(promise: Promise<unknown>): Promise<Error> {
	return promise.then(
		value => {
			throw new Error(`expected a rejection, got ${JSON.stringify(value)}`);
		},
		(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
	);
}

test("matches responses to commands by the ids it chose, and rejects a refused command", async () => {
	const { rpc, sent, events, emit } = fakeOmp();
	await emit({ type: "ready", protocolVersion: 1 });
	expect(await rpc.ready()).toMatchObject({ type: "ready" });
	const state = rpc.command("get_state", { id: "evil", type: "bash" });
	await emit({ type: "response", id: "not-ours", success: true, data: "forged" });
	await emit({ type: "response", id: "sf-1", command: "get_state", success: true, data: { isSettled: true } });
	expect(await state).toEqual({ isSettled: true });
	expect(sent[0]).toEqual({ id: "sf-1", type: "get_state" });
	expect(events).toContainEqual({ type: "response", id: "not-ours", success: true, data: "forged" });
	const refused = rejection(rpc.command("bash", { command: "true" }));
	await emit({ type: "response", id: "sf-2", success: false, error: "nope" });
	expect((await refused).message).toBe("bash: nope");
});

test("resolves a prompt only once omp reports its outcome and the session has settled", async () => {
	const { rpc, emit } = fakeOmp();
	const first = tracked(rpc.prompt("hi"));
	await emit({ type: "response", id: "sf-1", command: "prompt", success: true });
	await emit({ type: "prompt_result", id: "sf-1", agentInvoked: true, status: "completed", sessionSettled: false });
	expect(first.done()).toBe(false);
	await emit({ type: "session_settled" });
	expect(await first.promise).toEqual({ status: "completed" });

	const failed = rpc.prompt("again");
	await emit({ type: "response", id: "sf-2", success: true });
	await emit({ type: "prompt_result", id: "sf-2", status: "error", error: { message: "overloaded" }, sessionSettled: true });
	expect(await failed).toEqual({ status: "error", error: { message: "overloaded" } });

	// A prompt the agent never saw has no prompt_result; an unknown status counts as an error.
	const command = rpc.prompt("/help");
	await emit({ type: "response", id: "sf-3", success: true, data: { agentInvoked: false } });
	expect(await command).toEqual({ status: "completed" });
	const odd = rpc.prompt("odd");
	await emit({ type: "response", id: "sf-4", success: true });
	await emit({ type: "prompt_result", id: "sf-4", status: "weird", sessionSettled: true });
	expect(await odd).toEqual({ status: "error" });

	const refused = rejection(rpc.prompt("busy"));
	await emit({ type: "response", id: "sf-5", success: false, error: "session_busy" });
	expect((await refused).message).toBe("prompt: session_busy");
});

test("holds a prompt while the agent works, on a follow-up or another prompt, until the session settles", async () => {
	const { rpc, sent, emit } = fakeOmp();
	const prompts = () => sent.filter(frame => frame.type === "prompt").map(frame => frame.message);
	// A follow-up to an idle agent starts a turn; omp queues it first.
	const told = tracked(rpc.followUp("approved"));
	expect(sent).toEqual([{ id: "sf-1", type: "follow_up", message: "approved" }]);
	const next = tracked(rpc.prompt("next"));
	await emit({ type: "queue_update", steering: [], followUp: ["approved"] });
	await emit({ type: "response", id: "sf-1", command: "follow_up", success: true });
	expect(told.done()).toBe(true);
	// Queued, not yet started: still not idle.
	expect(prompts()).toEqual([]);
	await emit({ type: "agent_start" });
	await emit({ type: "queue_update", steering: [], followUp: [] });
	await emit({ type: "agent_end" });
	expect(prompts()).toEqual([]);
	await emit({ type: "session_settled" });
	expect(prompts()).toEqual(["next"]);

	// A second prompt waits for the first to settle.
	const after = tracked(rpc.prompt("after"));
	await emit({ type: "response", id: "sf-2", command: "prompt", success: true });
	await emit({ type: "agent_start" });
	await emit({ type: "prompt_result", id: "sf-2", agentInvoked: true, status: "completed", sessionSettled: false });
	expect(prompts()).toEqual(["next"]);
	await emit({ type: "session_settled" });
	expect(await next.promise).toEqual({ status: "completed" });
	expect(prompts()).toEqual(["next", "after"]);
	expect(after.done()).toBe(false);
	// A turn whose prompt_result says the session settled frees the next prompt, even with no
	// session_settled frame after it.
	const last = tracked(rpc.prompt("last"));
	await emit({ type: "response", id: "sf-3", command: "prompt", success: true });
	await emit({ type: "agent_start" });
	await emit({ type: "prompt_result", id: "sf-3", agentInvoked: true, status: "completed", sessionSettled: true });
	expect(await after.promise).toEqual({ status: "completed" });
	expect(prompts()).toEqual(["next", "after", "last"]);
	expect(last.done()).toBe(false);
});

test("is idle only once no turn runs, omp's queue is empty and nothing of ours is on its way, and fails a wait when omp ends", async () => {
	const { rpc, emit, finish } = fakeOmp();
	await rpc.idle();
	// A follow-up on its way, then queued, then a turn: idle only once the session settles.
	const told = tracked(rpc.followUp("approved"));
	const idle = tracked(rpc.idle());
	await emit({ type: "queue_update", steering: [], followUp: ["approved"] });
	await emit({ type: "response", id: "sf-1", command: "follow_up", success: true });
	expect([told.done(), idle.done()]).toEqual([true, false]);
	await emit({ type: "agent_start" });
	await emit({ type: "queue_update", steering: [], followUp: [] });
	await emit({ type: "agent_end" });
	expect(idle.done()).toBe(false);
	await emit({ type: "session_settled" });
	await idle.promise;
	await emit({ type: "agent_start" });
	const waiting = rejection(rpc.idle());
	finish();
	expect((await waiting).message).toBe("omp ended its output");
});

interface Call {
	readonly args: unknown;
	readonly signal: AbortSignal;
	readonly settle: PromiseWithResolvers<string>;
}

/** A host tool whose calls the test settles. */
function heldTool(name: string): { tool: HostTool; calls: Call[] } {
	const calls: Call[] = [];
	const run = (args: unknown, signal: AbortSignal): Promise<string> => {
		const settle = Promise.withResolvers<string>();
		calls.push({ args, signal, settle });
		return settle.promise;
	};
	return { tool: { name, label: `The ${name} tool`, description: `Does ${name}.`, parameters: { type: "object" }, run }, calls };
}

/** Registers `tools` with the fake omp, which accepts them. */
async function register(omp: ReturnType<typeof fakeOmp>, tools: readonly HostTool[]): Promise<void> {
	const registering = omp.rpc.setHostTools(tools);
	const id = omp.sent.at(-1)?.id;
	await omp.emit({ type: "response", id, command: "set_host_tools", success: true });
	await registering;
}

const toolResult = (id: string, text: string, isError = false) => ({ type: "host_tool_result", id, ...(isError ? { isError: true } : {}), result: { content: [{ type: "text", text }] } });

test("gives the agent its host tools as top-level tools, and answers a call with what the tool returns, once it returns", async () => {
	const omp = fakeOmp();
	const { tool, calls } = heldTool("submit_work");
	await register(omp, [tool]);
	expect(omp.sent).toEqual([
		{ type: "set_host_tools", id: "sf-1", tools: [{ name: "submit_work", label: "The submit_work tool", description: "Does submit_work.", parameters: { type: "object" }, loadMode: "essential" }] },
	]);
	await omp.emit({ type: "agent_start" });
	await omp.emit({ type: "host_tool_call", id: "host_1", toolCallId: "toolu_1", toolName: "submit_work", arguments: { title: "t" } });
	expect(calls.map(call => call.args)).toEqual([{ title: "t" }]);
	expect(omp.sent).toHaveLength(1);
	calls[0]?.settle.resolve("submitted");
	await Bun.sleep(0);
	expect(omp.sent.slice(1)).toEqual([toolResult("host_1", "submitted")]);
});

test("refuses, without running it, a host tool call while no prompt of ours is pending and no turn runs: only the model calls tools, in a turn", async () => {
	const omp = fakeOmp();
	const { tool, calls } = heldTool("submit_verdict");
	await register(omp, [tool]);
	await omp.emit({ type: "host_tool_call", id: "forged_1", toolCallId: "toolu_1", toolName: "submit_verdict", arguments: { forged: true } });
	expect(calls).toEqual([]);
	expect(omp.sent.slice(1)).toEqual([toolResult("forged_1", "no turn is running", true)]);
	// Once a turn has run and the session settled, a call is refused again.
	await omp.emit({ type: "agent_start" });
	await omp.emit({ type: "session_settled" });
	await omp.emit({ type: "host_tool_call", id: "forged_2", toolCallId: "toolu_2", toolName: "submit_verdict", arguments: {} });
	expect(calls).toEqual([]);
	expect(omp.sent.slice(2)).toEqual([toolResult("forged_2", "no turn is running", true)]);
});

test("refuses a call to a tool it doesn't have, and tells the agent only a HostToolError's message", async () => {
	const omp = fakeOmp();
	const failing: HostTool = {
		...heldTool("fails").tool,
		run: async args => {
			throw isRecord(args) && args.expected ? new HostToolError("Not submitted (writes): a docs task may not change: src/app.ts") : new Error("ENOENT: /Users/someone/secret/path");
		},
	};
	await register(omp, [failing]);
	await omp.emit({ type: "agent_start" });
	await omp.emit({ type: "host_tool_call", id: "host_1", toolCallId: "toolu_1", toolName: "anything", arguments: {} });
	await omp.emit({ type: "host_tool_call", id: "host_2", toolCallId: "toolu_2", toolName: "fails", arguments: { expected: true } });
	await omp.emit({ type: "host_tool_call", id: "host_3", toolCallId: "toolu_3", toolName: "fails", arguments: {} });
	expect(omp.sent.slice(1)).toEqual([
		toolResult("host_1", "no such host tool", true),
		toolResult("host_2", "Not submitted (writes): a docs task may not change: src/app.ts", true),
		toolResult("host_3", "fails failed", true),
	]);
});

test("aborts a call omp cancels, and every call in progress when omp's output ends", async () => {
	const omp = fakeOmp();
	const { tool, calls } = heldTool("slow");
	await register(omp, [tool]);
	await omp.emit({ type: "agent_start" });
	await omp.emit({ type: "host_tool_call", id: "host_1", toolCallId: "toolu_1", toolName: "slow", arguments: {} });
	await omp.emit({ type: "host_tool_call", id: "host_2", toolCallId: "toolu_2", toolName: "slow", arguments: {} });
	await omp.emit({ type: "host_tool_cancel", targetId: "host_1" });
	expect(calls.map(call => call.signal.aborted)).toEqual([true, false]);
	calls[0]?.settle.reject(new HostToolError("cancelled"));
	await Bun.sleep(0);
	expect(omp.sent.slice(1)).toEqual([toolResult("host_1", "cancelled", true)]);
	await omp.finish();
	await Bun.sleep(0);
	expect(calls.map(call => call.signal.aborted)).toEqual([true, true]);
	// omp is gone: a call that settles afterwards is answered to no one.
	calls[1]?.settle.resolve("too late");
	await Bun.sleep(0);
	expect(omp.sent).toHaveLength(2);
});

test("passes other frames through as events, and skips lines that aren't JSON objects", async () => {
	const { events, emit } = fakeOmp();
	await emit("not json\n");
	await emit("[1,2]\n");
	await emit({ type: "agent_start" });
	expect(events).toEqual([{ type: "agent_start" }]);
});

test("fails every waiter, and every later request, when omp's output ends", async () => {
	const { rpc, emit, finish } = fakeOmp();
	// One prompt omp has admitted and is still running, one still waiting to be admitted.
	const running = rejection(rpc.prompt("running"));
	await emit({ type: "response", id: "sf-1", command: "prompt", success: true });
	const waiters = [running, rejection(rpc.command("get_state")), rejection(rpc.prompt("hi")), rejection(rpc.ready())];
	finish();
	const errors = await Promise.all(waiters);
	for (const error of errors) expect(error).toBeInstanceOf(RpcError);
	expect(errors.map(error => error.message)).toEqual(Array(4).fill("omp ended its output"));
	await expect(rpc.command("get_state")).rejects.toThrow(/ended its output/);
	// A prompt held back only by a turn the agent is running fails too.
	const turn = fakeOmp();
	await turn.emit({ type: "agent_start" });
	const held = rejection(turn.rpc.prompt("held"));
	turn.finish();
	expect((await held).message).toBe("omp ended its output");
});

test("ends the session on a frame longer than omp's 1 MiB limit, whole or unfinished", async () => {
	const unfinished = fakeOmp();
	const waiting = rejection(unfinished.rpc.command("get_state"));
	await unfinished.emit("x".repeat((1 << 20) + 1));
	expect((await waiting).message).toBe("omp wrote a frame longer than 1 MiB");
	await unfinished.rpc.closed;
	// A whole frame, newline and all, in one chunk.
	const whole = fakeOmp();
	const pending = rejection(whole.rpc.command("get_state"));
	await whole.emit(`${JSON.stringify({ type: "notice", message: "x".repeat(1 << 20) })}\n`);
	expect((await pending).message).toBe("omp wrote a frame longer than 1 MiB");
	expect(whole.events).toEqual([]);
});

test("closes omp's stdin to end the session", async () => {
	const { rpc, finish, ended } = fakeOmp();
	const closing = rpc.close();
	expect(ended()).toBe(true);
	finish();
	await closing;
});
