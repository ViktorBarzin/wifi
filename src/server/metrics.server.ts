/**
 * The app's own Prometheus metrics, prefix `wifi_`, on the process registry
 * that /metrics serves. One set per process (processSingleton): the Nitro
 * boot plugin and the routes are two module graphs.
 */
import { getRegistry } from "@viktorbarzin/metrics";
import { processSingleton } from "@viktorbarzin/runtime";
import { eq, isNotNull } from "drizzle-orm";
import client from "prom-client";
import { sites, syncState } from "./db/schema.server";
import { pool } from "./db.server";

async function lastRouterPoll(): Promise<Date | null> {
	const [row] = await pool
		.getDb()
		.select({ at: syncState.lastRouterPoll })
		.from(syncState)
		.where(eq(syncState.id, 1));
	return row?.at ?? null;
}

/** Each site whose router has synced, and when it last did (sync.site-status). */
async function siteSyncs(): Promise<{ site: string; at: Date }[]> {
	const rows = await pool
		.getDb()
		.select({ site: sites.id, at: sites.lastSyncAt })
		.from(sites)
		.where(isNotNull(sites.lastSyncAt));
	return rows.flatMap((r) => (r.at ? [{ site: r.site, at: r.at }] : []));
}

export function wifiMetrics() {
	return processSingleton("wifi.metrics", () => {
		const registers = [getRegistry()];
		return {
			roleChanges: new client.Counter({
				name: "wifi_role_changes_total",
				help: "Role writes that changed a device's role (set, changed or cleared).",
				registers,
			}),
			lastPoll: new client.Gauge({
				name: "wifi_router_last_poll_timestamp_seconds",
				help: "Unix time of the London router's last role poll (sync_state.last_router_poll); 0 before the first.",
				registers,
				async collect() {
					// A failed read keeps the last value; the scrape still answers.
					const at = await lastRouterPoll().catch(() => undefined);
					if (at) this.set(at.getTime() / 1000);
				},
			}),
			siteLastSync: new client.Gauge({
				name: "wifi_site_last_sync_timestamp_seconds",
				help: "Unix time of each site router's last poll at the current version (sites.last_sync_at); only sites that have synced.",
				labelNames: ["site"] as const,
				registers,
				async collect() {
					// A failed read keeps the last values; the scrape still answers.
					const rows = await siteSyncs().catch(() => undefined);
					if (!rows) return;
					this.reset();
					for (const { site, at } of rows)
						this.set({ site }, at.getTime() / 1000);
				},
			}),
		};
	});
}
