/**
 * What happens to open Role requests when their device is merged or deleted
 * (spec Edge Cases, "A request on a device that is merged or deleted"), or
 * gets the asked role from its owner's own-role shortcut.
 * registry.server.ts calls these inside its own transactions, so this module
 * never imports it.
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import type { Role } from "#/lib/roles";
import { roleRequests } from "./db/schema.server";
import type { Tx } from "./db.server";

const SYSTEM = "system";

/**
 * Set the open requests of these devices, or only those asking for `role`,
 * to cancelled, decided by "system" with `note`. Returns how many.
 */
export async function cancelOpenRequests(
	tx: Tx,
	deviceIds: readonly string[],
	note: string,
	role?: Role,
): Promise<number> {
	if (deviceIds.length === 0) return 0;
	const rows = await tx
		.update(roleRequests)
		.set({
			status: "cancelled",
			decidedAt: sql`now()`,
			decidedBy: SYSTEM,
			note,
		})
		.where(
			and(
				inArray(roleRequests.deviceId, [...deviceIds]),
				eq(roleRequests.status, "open"),
				role === undefined ? undefined : eq(roleRequests.role, role),
			),
		)
		.returning({ id: roleRequests.id });
	return rows.length;
}

/**
 * Before `sourceId` is merged into `targetId` and deleted: the target keeps
 * its open request; else the source's moves to the target. The source's is
 * cancelled when the target has one. The source's past requests move too, so
 * the survivor keeps the history (merge.keeps-history).
 */
export async function moveOpenRequest(
	tx: Tx,
	sourceId: string,
	targetId: string,
): Promise<void> {
	const [targetOpen] = await tx
		.select({ id: roleRequests.id })
		.from(roleRequests)
		.where(
			and(eq(roleRequests.deviceId, targetId), eq(roleRequests.status, "open")),
		)
		.for("update");
	if (targetOpen)
		await cancelOpenRequests(
			tx,
			[sourceId],
			"the device was merged into one with its own open request",
		);
	await tx
		.update(roleRequests)
		.set({ deviceId: targetId })
		.where(eq(roleRequests.deviceId, sourceId));
}
