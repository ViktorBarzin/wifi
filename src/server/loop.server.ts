/**
 * A background loop for the Nitro plugin: wait `firstDelayMs`, then run
 * `pass` every `tickMs` until stopped. A pass that throws is logged and the
 * loop goes on; passes never overlap, and `stop()` lets the current pass
 * finish. One replica with the Recreate strategy runs each loop once, so
 * there is no lock (research R14).
 */
import { getLogger } from "@viktorbarzin/log";

export interface LoopOptions {
	/** For the log line of a failed pass. */
	name: string;
	firstDelayMs: number;
	tickMs: number;
	pass(): Promise<unknown>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

export function startLoop(opts: LoopOptions): { stop(): Promise<void> } {
	const log = getLogger(`wifi.${opts.name}`);
	const controller = new AbortController();
	const { signal } = controller;
	const loop = (async () => {
		await sleep(opts.firstDelayMs, signal);
		while (!signal.aborted) {
			try {
				await opts.pass();
			} catch (err) {
				log.exception(`${opts.name} pass failed`, err);
			}
			await sleep(opts.tickMs, signal);
		}
	})();
	return {
		async stop() {
			controller.abort();
			await loop;
		},
	};
}
