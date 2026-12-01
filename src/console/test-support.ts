import { existsSync } from "node:fs";
import { isRecord } from "../util/guards";

/**
 * For tests: a headless Chrome driven over the DevTools protocol, with no library, so a
 * test can submit the console's forms as a browser does, headers and all.
 */

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** A Chrome or Chromium on this machine, or undefined. */
export function findChrome(): string | undefined {
	if (existsSync(MAC_CHROME)) return MAC_CHROME;
	return Bun.which("google-chrome") ?? Bun.which("google-chrome-stable") ?? Bun.which("chromium") ?? Bun.which("chromium-browser") ?? undefined;
}

export interface Browser {
	/** Opens a page and returns a function that evaluates an expression in it. */
	open(url: string): Promise<(expression: string) => Promise<unknown>>;
	close(): Promise<void>;
}

export async function launchChrome(binary: string, profile: string): Promise<Browser> {
	const proc = Bun.spawn([binary, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	const reader = proc.stderr.getReader();
	let seen = "";
	let endpoint: string | undefined;
	while (endpoint === undefined) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`Chrome exited before it listened: ${seen}`);
		seen += new TextDecoder().decode(value);
		endpoint = /DevTools listening on (ws:\/\/\S+)/.exec(seen)?.[1];
	}
	reader.releaseLock();
	const socket = new WebSocket(endpoint);
	const opened = Promise.withResolvers<void>();
	socket.addEventListener("open", () => opened.resolve());
	socket.addEventListener("error", () => opened.reject(new Error("can't reach Chrome's DevTools")));
	await opened.promise;
	let next = 0;
	const waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
	socket.addEventListener("message", message => {
		const data = JSON.parse(String(message.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
		if (data.id === undefined) return;
		const call = waiting.get(data.id);
		waiting.delete(data.id);
		if (data.error) call?.reject(new Error(data.error.message));
		else call?.resolve(data.result ?? {});
	});
	const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
		next += 1;
		const call = Promise.withResolvers<Record<string, unknown>>();
		waiting.set(next, call);
		socket.send(JSON.stringify({ id: next, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		return call.promise;
	};
	return {
		async open(url) {
			const { targetId } = await send("Target.createTarget", { url });
			const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
			return async expression => {
				const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, String(sessionId));
				return isRecord(reply.result) ? reply.result.value : undefined;
			};
		},
		async close() {
			await send("Browser.close").catch(() => undefined);
			socket.close();
			proc.kill();
			await proc.exited;
		},
	};
}
