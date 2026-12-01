import { EventLogReader, type LoggedEvent, type VerifyResult } from "../event-log/event-log";

/**
 * The log as the read model sees it: its events up to `at`, read through a read-only
 * connection (decision 0005 §1), and the result of verifying its whole chain, all as the
 * log stood at one moment.
 */
export interface LogSnapshot {
	/** Events 1 to `at`, in order. */
	readonly events: readonly LoggedEvent[];
	readonly at: number;
	/** The newest event the log held. */
	readonly head: number;
	readonly chain: VerifyResult;
}

export class ReplayError extends Error {
	override readonly name = "ReplayError";
}

/**
 * Reads the log at `path` up to event `at`, or all of it. A log whose chain is broken is
 * still read, and `chain` says where it breaks; reading stops before an event whose
 * payload can't be parsed, which is also where `chain` breaks, since verifying parses
 * every payload.
 */
export function readLog(path: string, at?: number): LogSnapshot {
	if (at !== undefined && !(Number.isSafeInteger(at) && at >= 0)) throw new ReplayError(`not an event number: ${at}`);
	const reader = EventLogReader.openReadOnly(path);
	try {
		return reader.snapshot(log => {
			const chain = log.verify();
			const events: LoggedEvent[] = [];
			let head = 0;
			try {
				for (const event of log.read()) {
					head = event.seq;
					if (at === undefined || event.seq <= at) events.push(event);
				}
			} catch (error) {
				if (chain.ok || !(error instanceof SyntaxError)) throw error;
			}
			if (at !== undefined && at > head) throw new ReplayError(`the log holds ${head} events, so there is no event ${at}`);
			return { events, at: at ?? head, head, chain };
		});
	} finally {
		reader.close();
	}
}
