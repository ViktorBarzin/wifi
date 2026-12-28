/**
 * The app's own Prometheus metrics, prefix `wifi_`, on the process registry
 * that /metrics serves. One set per process (processSingleton): the Nitro
 * boot plugin and the routes are two module graphs. The tailnet push's
 * series exist only while TAILNET_PUSH is on, so a pod that never pushes
 * fires none of its alerts.
 */
import { getRegistry } from "@viktorbarzin/metrics";
import { processSingleton } from "@viktorbarzin/runtime";
import { eq, isNotNull } from "drizzle-orm";
import client from "prom-client";
import {
	networkSync,
	phpipamImportSync,
	sites,
	syncState,
	tailnetSync,
} from "./db/schema.server";
import { pool } from "./db.server";
import {
	networkReadEnabled,
	phpipamImportTriggerEnabled,
	tailnetPushEnabled,
} from "./env.server";

async function lastRouterPoll(): Promise<Date | null> {
	const [row] = await pool
		.getDb()
		.select({ at: syncState.lastRouterPoll })
		.from(syncState)
		.where(eq(syncState.id, 1));
	return row?.at ?? null;
}

/** When the phpIPAM network read last succeeded (network_sync.last_read_at). */
async function lastNetworkRead(): Promise<Date | null> {
	const [row] = await pool
		.getDb()
		.select({ at: networkSync.lastReadAt })
		.from(networkSync)
		.where(eq(networkSync.id, 1));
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

/** The phpIPAM import trigger's row; undefined when the read fails. */
async function phpipamImportState(): Promise<
	typeof phpipamImportSync.$inferSelect | undefined
> {
	const [row] = await pool
		.getDb()
		.select()
		.from(phpipamImportSync)
		.where(eq(phpipamImportSync.id, 1));
	return row;
}

type TailnetRow = typeof tailnetSync.$inferSelect;

/** How long one read of the tailnet_sync row serves a scrape's six gauges. */
const TAILNET_READ_MS = 1000;
let tailnetRead: { at: number; row: Promise<TailnetRow | undefined> } | null =
	null;

/** The tailnet push's row, read once per scrape; undefined when the read fails. */
function tailnetState(): Promise<TailnetRow | undefined> {
	const now = Date.now();
	if (tailnetRead === null || now - tailnetRead.at > TAILNET_READ_MS)
		tailnetRead = {
			at: now,
			row: pool
				.getDb()
				.select()
				.from(tailnetSync)
				.where(eq(tailnetSync.id, 1))
				.then(([row]) => row)
				.catch(() => undefined),
		};
	return tailnetRead.row;
}

const seconds = (at: Date | null) => (at ? at.getTime() / 1000 : 0);

/**
 * The tailnet push's gauges (role.tailnet), read from `tailnet_sync`. A
 * failed read keeps the last values; the scrape still answers.
 */
function tailnetGauges(registers: client.Registry[]) {
	const gauge = (
		name: string,
		help: string,
		value: (row: TailnetRow) => number,
	) =>
		new client.Gauge({
			name,
			help,
			registers,
			async collect() {
				const row = await tailnetState();
				if (row) this.set(value(row));
			},
		});
	return {
		lastInSync: gauge(
			"wifi_tailnet_policy_last_in_sync_timestamp_seconds",
			"Unix time of the last pass that left Headscale's live policy equal to the one built; 0 before the first. HeadscalePolicyPushStale.",
			(r) => seconds(r.lastInSyncAt),
		),
		lastPush: gauge(
			"wifi_tailnet_policy_last_push_timestamp_seconds",
			"Unix time the registry last set the tailnet policy; 0 before the first.",
			(r) => seconds(r.lastPushedAt),
		),
		drift: gauge(
			"wifi_tailnet_policy_drift_count",
			"Live tailnet policies that were neither the one built nor the one last set: writes outside the registry, each put back. HeadscalePolicyDrift.",
			(r) => r.driftCount,
		),
		ok: gauge(
			"wifi_tailnet_sync_ok",
			"1 when the last tailnet push pass succeeded, 0 when it recorded an error.",
			(r) => (r.lastError === null ? 1 : 0),
		),
		missing: gauge(
			"wifi_tailnet_links_missing",
			"Linked tailnet nodes that Headscale no longer lists (device.tailnet-link).",
			(r) => r.missingNodeIds.length,
		),
		keyExpiry: gauge(
			"wifi_headscale_api_key_expiry_timestamp_seconds",
			"Unix time the registry's Headscale API key expires; 0 when Headscale does not list it or before the first look. HeadscaleApiKeyExpiring.",
			(r) => seconds(r.apiKeyExpiresAt),
		),
	};
}

/**
 * Role request emails. Every kind and outcome starts at 0, so the first
 * failure is an increase that RoleRequestMailFailing sees.
 */
function mailCounter(registers: client.Registry[]) {
	const mail = new client.Counter({
		name: "wifi_mail_total",
		help: "Role request emails by kind (request_made, request_decided) and outcome (sent, failed, skipped: no mail server or no address).",
		labelNames: ["kind", "outcome"] as const,
		registers,
	});
	for (const kind of ["request_made", "request_decided"])
		for (const outcome of ["sent", "failed", "skipped"])
			mail.inc({ kind, outcome }, 0);
	return mail;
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
			roleExpiries: new client.Counter({
				name: "wifi_role_expiries_total",
				help: "Temporary roles that reached their end date and fell back (role.end-date).",
				registers,
			}),
			mail: mailCounter(registers),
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
			tailnet: tailnetPushEnabled() ? tailnetGauges(registers) : null,
			// Only while NETWORK_READ is on, so a pod that never reads fires
			// no DeviceRegistryNetworkReadStale.
			lastNetworkRead: networkReadEnabled()
				? new client.Gauge({
						name: "wifi_network_read_last_success_timestamp_seconds",
						help: "Unix time of the last phpIPAM network read that succeeded (network_sync.last_read_at); 0 before the first. DeviceRegistryNetworkReadStale.",
						registers,
						async collect() {
							// A failed read keeps the last value; the scrape still answers.
							const at = await lastNetworkRead().catch(() => undefined);
							if (at !== undefined) this.set(seconds(at));
						},
					})
				: null,
			// Only while PHPIPAM_IMPORT_TRIGGER is on, so a pod that never
			// starts an import fires no DeviceRegistryPhpipamTriggerFailing.
			phpipamImport: phpipamImportTriggerEnabled()
				? {
						ok: new client.Gauge({
							name: "wifi_phpipam_import_trigger_ok",
							help: "1 when the last phpIPAM import trigger pass succeeded, 0 when it recorded an error (phpipam_import_sync.last_error). DeviceRegistryPhpipamTriggerFailing.",
							registers,
							async collect() {
								// A failed read keeps the last value; the scrape still answers.
								const row = await phpipamImportState().catch(() => undefined);
								if (row) this.set(row.lastError === null ? 1 : 0);
							},
						}),
						lastStarted: new client.Gauge({
							name: "wifi_phpipam_import_last_started_timestamp_seconds",
							help: "Unix time the registry last started phpipam-import because what it reads changed; 0 before the first.",
							registers,
							async collect() {
								const row = await phpipamImportState().catch(() => undefined);
								if (row) this.set(seconds(row.lastStartedAt));
							},
						}),
					}
				: null,
		};
	});
}
