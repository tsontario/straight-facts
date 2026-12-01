import { loadCheckout } from "./checkout";
import { readLog } from "./log";
import type { ReadModelInput } from "./projections";

/**
 * What every surface reads before it projects: the checkout, and the log up to `at`
 * through a read-only connection. Shared by `factctl` and the console, so the same log
 * and position give both the same projection (decision 0005 §1).
 */
export interface InputOptions {
	readonly logPath: string;
	readonly checkoutRoot: string;
	/** The event to replay to; the whole log when undefined. */
	readonly at?: number | undefined;
	readonly now: () => Date;
}

/**
 * The read model's input. Live, its figures are as of now; in a replay, as of the time of
 * the event replayed to. Throws `EventLogError` when there is no log, and `ReplayError`
 * for an event the log doesn't hold.
 */
export async function readInput(options: InputOptions): Promise<ReadModelInput> {
	const checkout = await loadCheckout(options.checkoutRoot);
	const log = readLog(options.logPath, options.at);
	const last = log.events.at(-1);
	const asOf = options.at !== undefined && last ? new Date(last.ts) : options.now();
	return { log, checkout, asOf };
}
