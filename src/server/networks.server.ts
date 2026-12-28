/**
 * The house networks, read from the address inventory (phpIPAM) with a
 * read-only API key from inside the cluster (access.networks-from-inventory;
 * research R16). phpipam-import marks each network with a
 * `custom_registry_kind`; the read keeps the IPv4 subnets that have a kind.
 *
 * A loop the Nitro plugin starts reads every 30 minutes. A good read
 * replaces `site_networks` in one transaction; any failure (no settings, an
 * HTTP error, an answer it cannot parse) is recorded in `network_sync` and
 * keeps the last networks, so the page shows them with their time. A pass
 * never throws.
 *
 * Also here: the registry device names for the grants' one-address
 * destinations (grantHostNames), so the role words name devices without a
 * second copy of any address.
 */
import { getLogger } from "@viktorbarzin/log";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
	type HostNames,
	isNetworkKind,
	type NetworkKind,
	type NetworkSyncView,
	type SiteNetworkView,
	siteIdOfSection,
} from "#/lib/access";
import { parseCidr } from "#/lib/names";
import { deviceKeys } from "#/lib/query-keys";
import { EVERYONE_GRANTS, ROLE_GRANTS, ROLES } from "#/lib/roles";
import {
	deviceMacs,
	knownDevices,
	networkSync,
	sightings,
	siteNetworks,
	siteReservations,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import type { PhpipamSettings } from "./env.server";
import { startLoop } from "./loop.server";
import { realtime } from "./realtime.server";

type Conn = Db | Tx;

const log = getLogger("wifi.networks");

/** The section that holds the tailnet; its networks belong to no house. */
export const ROOT_SECTION = "Home Lab";

export type { PhpipamSettings };

export type Fetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export interface NetworkReadDeps {
	fetch: Fetch;
	/** Read on every pass, so a key that arrives later is picked up. */
	settings: () => PhpipamSettings;
	now?: () => Date;
}

const REQUEST_TIMEOUT_MS = 15_000;

const envelope = z.object({
	code: z.number(),
	success: z.boolean(),
	data: z.unknown().optional(),
	message: z.string().optional(),
});

const idText = z.union([z.string(), z.number()]).transform(String);
const optionalId = z
	.union([z.string(), z.number(), z.null()])
	.optional()
	.transform((v) => (v === undefined || v === null ? null : String(v)));

const sectionRow = z.object({ id: idText, name: z.string() });
const vlanRow = z.object({ vlanId: idText, number: idText });
const subnetRow = z
	.object({
		id: idText,
		subnet: z.string().nullable(),
		mask: z.union([z.string(), z.number()]).nullable(),
		sectionId: idText,
		vlanId: optionalId,
		description: z.string().nullable().optional(),
		custom_registry_kind: z.string().nullable().optional(),
	})
	.loose();

class ReadError extends Error {}

/** One phpIPAM API client: GETs a controller's list, parsed and checked. */
export function phpipamClient(
	settings: { url: string; appId: string; code: string },
	fetch: Fetch,
) {
	const base = `${settings.url.replace(/\/+$/, "")}/api/${encodeURIComponent(settings.appId)}`;
	return {
		async list<T>(
			path: string,
			row: z.ZodType<T>,
			opts: { emptyOn404?: boolean } = {},
		): Promise<T[]> {
			let response: Response;
			try {
				response = await fetch(`${base}/${path}/`, {
					headers: {
						token: settings.code,
						// phpIPAM refuses an ssl_code app over plain HTTP; it trusts
						// this header (IPAM_TRUST_X_FORWARDED).
						"X-Forwarded-Proto": "https",
						Accept: "application/json",
					},
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
			} catch (err) {
				throw new ReadError(
					`unreachable: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			let body: unknown;
			try {
				body = await response.json();
			} catch {
				throw new ReadError(`HTTP ${response.status} on ${path}: not JSON`);
			}
			const parsed = envelope.safeParse(body);
			if (response.status === 404 && opts.emptyOn404) return [];
			if (!response.ok || !parsed.success || !parsed.data.success)
				throw new ReadError(
					`HTTP ${response.status} on ${path}${parsed.success && parsed.data.message ? `: ${parsed.data.message}` : ""}`,
				);
			const rows = z.array(row).safeParse(parsed.data.data ?? []);
			if (!rows.success) {
				const issue = rows.error.issues[0];
				throw new ReadError(
					`unreadable ${path} answer: ${issue ? `${issue.path.join(".")} ${issue.message}` : "invalid"}`,
				);
			}
			return rows.data;
		},
	};
}

/** A site network as read, before it is stored. */
export interface ReadNetwork {
	phpipamSubnetId: number;
	siteName: string | null;
	cidr: string;
	kind: NetworkKind;
	vlan: number | null;
	description: string;
}

/** The phpIPAM lists as site networks: IPv4 subnets with a registry kind. */
export function toNetworks(
	sections: readonly z.infer<typeof sectionRow>[],
	subnets: readonly z.infer<typeof subnetRow>[],
	vlans: readonly z.infer<typeof vlanRow>[],
): ReadNetwork[] {
	const sectionName = new Map(sections.map((s) => [s.id, s.name]));
	const vlanNumber = new Map(vlans.map((v) => [v.vlanId, Number(v.number)]));
	const out: ReadNetwork[] = [];
	for (const s of subnets) {
		const kind = s.custom_registry_kind;
		if (!isNetworkKind(kind)) continue;
		const cidr = `${s.subnet ?? ""}/${s.mask ?? ""}`;
		if (parseCidr(cidr) === null) continue;
		const section = sectionName.get(s.sectionId);
		if (section === undefined) continue;
		const vlan = s.vlanId === null ? undefined : vlanNumber.get(s.vlanId);
		out.push({
			phpipamSubnetId: Number(s.id),
			siteName: section === ROOT_SECTION ? null : section,
			cidr,
			kind,
			vlan: vlan !== undefined && Number.isInteger(vlan) ? vlan : null,
			description: s.description ?? "",
		});
	}
	return out;
}

/**
 * One read. Success replaces every site network and clears the error;
 * failure records it and keeps the last networks. Never throws.
 */
export async function runNetworkRead(
	db: Conn,
	deps: NetworkReadDeps,
): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
	const now = (deps.now ?? (() => new Date()))();
	let networks: ReadNetwork[];
	try {
		const s = deps.settings();
		if (s.url === null || s.appId === null || s.code === null)
			throw new ReadError("not configured");
		const client = phpipamClient(
			{ url: s.url, appId: s.appId, code: s.code },
			deps.fetch,
		);
		const sections = await client.list("sections", sectionRow);
		const subnets = await client.list("subnets", subnetRow);
		const vlans = await client.list("vlan", vlanRow, { emptyOn404: true });
		networks = toNetworks(sections, subnets, vlans);
	} catch (err) {
		const error =
			err instanceof ReadError
				? err.message
				: `failed: ${err instanceof Error ? err.message : String(err)}`;
		await recordError(db, error, now);
		return { ok: false, error };
	}
	try {
		await db.transaction(async (tx) => {
			await tx.delete(siteNetworks);
			if (networks.length > 0)
				await tx
					.insert(siteNetworks)
					.values(networks.map((n) => ({ ...n, readAt: now })));
			await tx
				.insert(networkSync)
				.values({ id: 1, lastReadAt: now, lastError: null })
				.onConflictDoUpdate({
					target: networkSync.id,
					set: { lastReadAt: now, lastError: null },
				});
			await realtime.publishInTx(tx, null, {
				type: "invalidate",
				keys: [deviceKeys.all],
				source: null,
			});
		});
	} catch (err) {
		const error = `failed to store: ${err instanceof Error ? err.message : String(err)}`;
		await recordError(db, error, now);
		return { ok: false, error };
	}
	return { ok: true, count: networks.length };
}

async function recordError(db: Conn, error: string, now: Date): Promise<void> {
	log.warn("network read failed", { error });
	try {
		await db
			.insert(networkSync)
			.values({ id: 1, lastError: error, lastErrorAt: now })
			.onConflictDoUpdate({
				target: networkSync.id,
				set: { lastError: error, lastErrorAt: now },
			});
	} catch (err) {
		log.exception("could not record the network read's error", err);
	}
}

/** The read loop: every 30 minutes, the first after 15 s. */
export function startNetworkRead(opts: {
	db: () => Conn;
	deps: NetworkReadDeps;
	tickMs?: number;
	firstDelayMs?: number;
}): { stop(): Promise<void> } {
	return startLoop({
		name: "network-read",
		firstDelayMs: opts.firstDelayMs ?? 15_000,
		tickMs: opts.tickMs ?? 30 * 60_000,
		pass: () => runNetworkRead(opts.db(), opts.deps),
	});
}

/** The networks last read and the read's outcome, for the roles and networks page. */
export async function readAccessMap(
	db: Conn,
): Promise<{ networks: SiteNetworkView[]; sync: NetworkSyncView }> {
	const rows = await db
		.select({
			id: siteNetworks.phpipamSubnetId,
			siteName: siteNetworks.siteName,
			cidr: sql<string>`${siteNetworks.cidr}::text`,
			kind: siteNetworks.kind,
			vlan: siteNetworks.vlan,
			description: siteNetworks.description,
			readAt: siteNetworks.readAt,
		})
		.from(siteNetworks)
		.orderBy(sql`${siteNetworks.siteName} nulls last`, asc(siteNetworks.cidr));
	const [sync] = await db
		.select()
		.from(networkSync)
		.where(eq(networkSync.id, 1));
	return {
		networks: rows.map((r) => ({
			...r,
			siteId: r.siteName === null ? null : siteIdOfSection(r.siteName),
			readAt: r.readAt.toISOString(),
		})),
		sync: {
			lastReadAt: sync?.lastReadAt?.toISOString() ?? null,
			lastError: sync?.lastError ?? null,
			lastErrorAt: sync?.lastErrorAt?.toISOString() ?? null,
		},
	};
}

/** The one-address grant destinations that carry no name of their own. */
export function unnamedGrantHosts(): string[] {
	const hosts = new Set<string>();
	for (const g of [...EVERYONE_GRANTS, ...ROLES.flatMap((r) => ROLE_GRANTS[r])])
		if (g.name === undefined && g.dst.endsWith("/32"))
			hosts.add(g.dst.slice(0, -3));
	return [...hosts].sort();
}

/**
 * The registry name of each unnamed one-address grant destination: the named
 * Known device whose Site reservation holds it, else the one whose newest
 * sighting does. An address no named device holds is left out. Two queries
 * at most, however many such destinations the grants list.
 */
export async function grantHostNames(db: Conn): Promise<HostNames> {
	const names: Record<string, string> = {};
	const reserved = await db
		.selectDistinctOn([siteReservations.ip], {
			ip: sql<string>`host(${siteReservations.ip})`,
			name: sql<string>`${knownDevices.name}`,
		})
		.from(siteReservations)
		.innerJoin(knownDevices, eq(knownDevices.id, siteReservations.deviceId))
		.where(
			and(
				inArray(siteReservations.ip, unnamedGrantHosts()),
				isNotNull(knownDevices.name),
			),
		)
		.orderBy(siteReservations.ip, asc(siteReservations.site));
	for (const r of reserved) names[r.ip] = r.name;
	const unseen = unnamedGrantHosts().filter((ip) => !(ip in names));
	if (unseen.length === 0) return names;
	const seen = await db
		.selectDistinctOn([sightings.ip], {
			ip: sql<string>`host(${sightings.ip})`,
			name: sql<string>`${knownDevices.name}`,
		})
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.where(and(inArray(sightings.ip, unseen), isNotNull(knownDevices.name)))
		.orderBy(sightings.ip, desc(sightings.lastSeenAt));
	for (const r of seen) names[r.ip] = r.name;
	return names;
}
