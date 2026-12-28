/**
 * Temporary roles fall back at their end date (role.end-date,
 * outcome.role-ends-on-time; research R14). A loop the Nitro plugin starts
 * runs a pass every 60 s: each device whose `role_ends_at` has passed gets
 * its `role_fallback` through registry.applyRole, the one role writer, which
 * clears both columns and bumps every site, so the routers and the tailnet
 * push follow. The pass reads the database, so an end date that passed
 * while the app was down applies at the first pass after it starts.
 */
import { and, asc, eq, isNotNull, lte } from "drizzle-orm";

import { knownDevices } from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import { startLoop } from "./loop.server";
import { wifiMetrics } from "./metrics.server";
import { type Actor, applyRole } from "./registry.server";

type Conn = Db | Tx;

const EXPIRY: Actor = {
	by: "role-expiry",
	admin: true,
	personId: null,
	source: null,
};

const due = (now: Date) =>
	and(isNotNull(knownDevices.roleEndsAt), lte(knownDevices.roleEndsAt, now));

/** One pass: every device whose end date is at or before `now` falls back, one transaction each. Returns how many. */
export async function runRoleExpiry(
	db: Conn,
	now: Date = new Date(),
): Promise<number> {
	const candidates = await db
		.select({ id: knownDevices.id })
		.from(knownDevices)
		.where(due(now))
		.orderBy(asc(knownDevices.roleEndsAt));
	let expired = 0;
	for (const { id } of candidates) {
		const changed = await db.transaction(async (tx) => {
			// Re-check under the lock: a hand change since the read cleared it.
			const [device] = await tx
				.select()
				.from(knownDevices)
				.where(and(eq(knownDevices.id, id), due(now)))
				.for("update", { skipLocked: true });
			if (!device) return null;
			return applyRole(tx, device, device.roleFallback, EXPIRY);
		});
		if (changed === null) continue;
		expired++;
		wifiMetrics().roleExpiries.inc();
		if (changed) wifiMetrics().roleChanges.inc();
	}
	return expired;
}

/** The 60 s loop; the first pass after `firstDelayMs`. */
export function startRoleExpiry(opts: {
	db: () => Conn;
	tickMs?: number;
	firstDelayMs?: number;
}): { stop(): Promise<void> } {
	return startLoop({
		name: "role-expiry",
		firstDelayMs: opts.firstDelayMs ?? 5_000,
		tickMs: opts.tickMs ?? 60_000,
		pass: () => runRoleExpiry(opts.db()),
	});
}
