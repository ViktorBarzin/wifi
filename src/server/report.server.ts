/**
 * The format-3 router report, `PUT /api/router/report?format=3`
 * (contracts/router-api.md): its parser, the canonical reservation set and
 * its hash, and what a report changes in the registry.
 *
 * Phase 1 imports no router-only reservation (that is two-way sync, phase
 * 2). A report records sightings, the DHCP pool, would-block counts and
 * rolled-back reservation changes, keeps the router's reservation set
 * behind the mass-delete guard, and shows a router edit the registry will
 * overwrite at a managed site.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { parseCidr, parseIpv4 } from "#/lib/names";
import {
	deviceMacs,
	type SiteRow,
	siteReservations,
	sites,
	syncConflicts,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import {
	expireUnnamed,
	type NewConflict,
	recordConflict,
	recordSightings,
	recordWouldBlock,
	type WouldBlockCount,
} from "./registry.server";
import { normalizeMac } from "./wifi.server";

type Conn = Db | Tx;

/** One dhcp host section on the router's main LAN. */
export interface RouterHost {
	/** Lowercase colon form, sorted once canonical. */
	macs: string[];
	ip: string;
	/** The section's name; null for `-`. */
	name: string | null;
}

export interface ReportLease {
	mac: string;
	ip: string;
	/** null for `*`: the device announced none. */
	hostname: string | null;
}

export interface Report {
	pool: { start: string; end: string } | null;
	leases: ReportLease[];
	/** Every main-LAN host section, or "unreadable" when uci failed (hosts-unreadable). */
	hosts: RouterHost[] | "unreadable";
	blocks: WouldBlockCount[];
	/** `error dhcp-test <text>`: reservation changes the router rolled back. */
	errors: string[];
}

export type ParsedReport =
	{ ok: true; report: Report } | { ok: false; line: string };

const TOKEN = /^[!-~]{1,253}$/;
const PORT = /^[a-z][a-z0-9]{0,15}\/[0-9a-z-]{1,32}$/;
const COUNT = /^[1-9][0-9]{0,14}$/;

const ipv4 = (value: string) => isIP(value) === 4;

/**
 * Parse a report body: `pool`, `lease`, `host`, `hosts-unreadable`, `block`
 * and `error dhcp-test` lines, one per line; empty lines are skipped. The
 * first line that is not one of them is returned whole (the 422).
 */
export function parseReport(text: string): ParsedReport {
	const report: Report = {
		pool: null,
		leases: [],
		hosts: [],
		blocks: [],
		errors: [],
	};
	let unreadable = false;
	for (const raw of text.split("\n")) {
		const line = raw.replace(/\r$/, "");
		if (line.trim() === "") continue;
		const f = line.trim().split(/[ \t]+/);
		const bad = { ok: false as const, line };
		switch (f[0]) {
			case "pool": {
				const [, start = "", end = ""] = f;
				if (f.length !== 3 || !ipv4(start) || !ipv4(end)) return bad;
				report.pool = { start, end };
				break;
			}
			case "lease": {
				const [, rawMac = "", ip = "", hostname = ""] = f;
				const mac = normalizeMac(rawMac);
				if (
					f.length !== 4 ||
					mac === null ||
					!ipv4(ip) ||
					!TOKEN.test(hostname)
				)
					return bad;
				report.leases.push({
					mac,
					ip,
					hostname: hostname === "*" ? null : hostname,
				});
				break;
			}
			case "host": {
				const [, rawMacs = "", ip = "", name = ""] = f;
				const macs = rawMacs.split(",").map(normalizeMac);
				if (
					f.length !== 4 ||
					macs.some((m) => m === null) ||
					!ipv4(ip) ||
					!TOKEN.test(name)
				)
					return bad;
				if (report.hosts !== "unreadable")
					report.hosts.push({
						macs: macs.filter((m) => m !== null).sort(),
						ip,
						name: name === "-" ? null : name,
					});
				break;
			}
			case "hosts-unreadable":
				if (f.length !== 1) return bad;
				unreadable = true;
				break;
			case "block": {
				const [, rawMac = "", dst = "", port = "", count = ""] = f;
				const mac = normalizeMac(rawMac);
				if (
					f.length !== 5 ||
					mac === null ||
					!ipv4(dst) ||
					!PORT.test(port) ||
					!COUNT.test(count)
				)
					return bad;
				report.blocks.push({ mac, dst, port, count: Number(count) });
				break;
			}
			case "error":
				if (f[1] !== "dhcp-test") return bad;
				report.errors.push(
					line.trim().replace(/^error[ \t]+dhcp-test[ \t]*/, ""),
				);
				break;
			default:
				return bad;
		}
	}
	if (unreadable) report.hosts = "unreadable";
	return { ok: true, report };
}

/** `host <macs> <ip> <name|->`: one line of the canonical set. */
export function hostLine(host: RouterHost): string {
	return `host ${host.macs.join(",")} ${host.ip} ${host.name ?? "-"}`;
}

/** Byte order, as `LC_ALL=C sort` on the router. */
const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The set in canonical form: MACs lowercase and sorted, lines in byte order. */
export function canonicalHosts(hosts: readonly RouterHost[]): RouterHost[] {
	return hosts
		.map((h) => ({
			macs: h.macs.map((m) => m.toLowerCase()).sort(byteOrder),
			ip: h.ip,
			name: h.name,
		}))
		.sort((a, b) => byteOrder(hostLine(a), hostLine(b)));
}

/**
 * The set hash both sides compute: SHA-256 hex of the canonical host lines,
 * each ending in `\n`; the empty set hashes the empty string.
 */
export function setHash(hosts: readonly RouterHost[]): string {
	const text = canonicalHosts(hosts)
		.map((h) => `${hostLine(h)}\n`)
		.join("");
	return createHash("sha256").update(text).digest("hex");
}

function isRouterHost(value: unknown): value is RouterHost {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		Array.isArray(v.macs) &&
		v.macs.every((m) => typeof m === "string") &&
		typeof v.ip === "string" &&
		(v.name === null || typeof v.name === "string")
	);
}

/** `sites.last_router_set` as hosts; null when the site has never reported one. */
export function storedHosts(value: unknown): RouterHost[] | null {
	if (!Array.isArray(value)) return null;
	return value.every(isRouterHost) ? value : null;
}

/** A report that drops more than this many reservations, or more than MASS_DELETE_SHARE of them, is held. */
const MASS_DELETE_COUNT = 5;
const MASS_DELETE_SHARE = 0.2;

function inLan(ip: string, lanCidr: string): boolean {
	const n = parseIpv4(ip);
	const lan = parseCidr(lanCidr);
	return n !== null && lan !== null && n >= lan.network && n <= lan.broadcast;
}

/** Each MAC of a set and its address. */
function ipByMac(hosts: readonly RouterHost[]): Map<string, RouterHost> {
	const byMac = new Map<string, RouterHost>();
	for (const h of hosts) for (const mac of h.macs) byMac.set(mac, h);
	return byMac;
}

/** JSON with object keys sorted, so two values compare equal whatever key order jsonb gave back. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.sort(([a], [b]) => byteOrder(a, b))
			.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

/**
 * The router values of a site's conflicts of one kind, open or dismissed.
 * Compared here rather than in SQL, so the check holds however the jsonb
 * column was written (drizzle on bun-sql writes a JSON string).
 */
async function conflictValues(
	tx: Tx,
	siteId: string,
	kind: NewConflict["kind"],
	dismissed: boolean,
): Promise<Set<string>> {
	const rows = await tx
		.select({ routerValue: syncConflicts.routerValue })
		.from(syncConflicts)
		.where(
			and(
				eq(syncConflicts.site, siteId),
				eq(syncConflicts.kind, kind),
				dismissed
					? isNotNull(syncConflicts.dismissedAt)
					: isNull(syncConflicts.dismissedAt),
			),
		)
		.orderBy(desc(syncConflicts.at))
		.limit(50);
	return new Set(rows.map((r) => stableJson(r.routerValue)));
}

/** One open conflict per kind and router value, so a router reporting the same thing every cycle shows it once. */
async function conflictOnce(
	tx: Tx,
	siteId: string,
	conflict: NewConflict,
): Promise<void> {
	const open = await conflictValues(tx, siteId, conflict.kind, false);
	if (!open.has(stableJson(conflict.routerValue ?? null)))
		await recordConflict(tx, siteId, conflict);
}

/** An admin dismissed a mass_delete conflict for exactly this set: they confirmed it. */
async function confirmedSet(
	tx: Tx,
	siteId: string,
	hosts: readonly RouterHost[],
): Promise<boolean> {
	const dismissed = await conflictValues(tx, siteId, "mass_delete", true);
	return dismissed.has(stableJson({ hosts }));
}

/** The MACs that hold a reservation with an address at `siteId`. */
async function reservedMacs(tx: Tx, siteId: string): Promise<Set<string>> {
	const rows = await tx
		.select({ mac: siteReservations.mac })
		.from(siteReservations)
		.where(
			and(eq(siteReservations.site, siteId), isNotNull(siteReservations.ip)),
		);
	return new Set(rows.map((r) => r.mac));
}

/**
 * Check the router's reservation set (research R3) and answer the set to
 * keep as `last_router_set`, or null to keep the last one. A set that could
 * not be read, or that drops more than 5 or 20% of the MACs in the last
 * one, is held as a mass_delete conflict (sync.no-mass-delete), until an
 * admin dismisses that conflict. At a managed site a MAC counts as dropped
 * only while the registry still reserves an address for it there: the
 * agent removes the sections of reservations the registry cleared or
 * deleted, and those are no mass delete. At a managed site, a MAC the
 * router moved since the last set to an address other than its registry
 * reservation is shown as overwritten: the registry wins and the agent
 * rewrites it (sync.registry-wins-ties).
 */
async function checkHostSet(
	tx: Tx,
	site: SiteRow,
	reported: Report["hosts"],
): Promise<RouterHost[] | null> {
	const last = storedHosts(site.lastRouterSet);
	if (reported === "unreadable") {
		await conflictOnce(tx, site.id, {
			kind: "mass_delete",
			routerValue: { unreadable: true },
			registryValue: { hosts: last },
		});
		return null;
	}
	const hosts = canonicalHosts(
		reported.filter((h) => inLan(h.ip, site.lanCidr)),
	);
	if (last !== null) {
		const now = ipByMac(hosts);
		const before = [...ipByMac(last).keys()];
		const reserved =
			site.manage === "manage" ? await reservedMacs(tx, site.id) : null;
		const dropped = before.filter(
			(mac) => !now.has(mac) && (reserved === null || reserved.has(mac)),
		).length;
		const mass =
			dropped > MASS_DELETE_COUNT ||
			dropped > MASS_DELETE_SHARE * before.length;
		if (mass && !(await confirmedSet(tx, site.id, hosts))) {
			await conflictOnce(tx, site.id, {
				kind: "mass_delete",
				routerValue: { hosts },
				registryValue: { hosts: last },
			});
			return null;
		}
	}
	if (site.manage === "manage")
		await showOverwritten(tx, site, last ?? [], hosts);
	return hosts;
}

async function showOverwritten(
	tx: Tx,
	site: SiteRow,
	last: readonly RouterHost[],
	hosts: readonly RouterHost[],
): Promise<void> {
	const before = ipByMac(last);
	const reservations = await tx
		.select({
			mac: siteReservations.mac,
			ip: sql<string>`host(${siteReservations.ip})`,
			deviceId: deviceMacs.deviceId,
		})
		.from(siteReservations)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, siteReservations.mac))
		.where(
			and(eq(siteReservations.site, site.id), isNotNull(siteReservations.ip)),
		);
	const registry = new Map(reservations.map((r) => [r.mac, r]));
	for (const host of hosts)
		for (const mac of host.macs) {
			const mine = registry.get(mac);
			if (!mine || mine.ip === host.ip) continue;
			// Unchanged on the router since the last set: it has not applied
			// the registry's change yet, which is no router edit.
			if (before.get(mac)?.ip === host.ip) continue;
			await conflictOnce(tx, site.id, {
				kind: "overwritten",
				deviceId: mine.deviceId,
				routerValue: { mac, ip: host.ip, name: host.name },
				registryValue: { mac, ip: mine.ip },
			});
		}
}

/** One row per (MAC, destination, port): a report may repeat a key. */
function sumBlocks(blocks: readonly WouldBlockCount[]): WouldBlockCount[] {
	const sums = new Map<string, WouldBlockCount>();
	for (const b of blocks) {
		const key = `${b.mac} ${b.dst} ${b.port}`;
		const seen = sums.get(key);
		if (seen) seen.count += b.count;
		else sums.set(key, { ...b });
	}
	return [...sums.values()];
}

const HOUR_MS = 60 * 60 * 1000;
/** When the report path last expired unnamed devices; once an hour is plenty. */
let lastExpiry = 0;

/**
 * Apply a parsed report from `siteId`'s router in one transaction and
 * answer the site's version; runs retention at most once an hour. A report
 * does not stamp the site's last sync: only a poll at the current version
 * does (router.server.ts pollState, sync.site-status).
 *
 * Lock order: device rows first, the site row last. UI writes lock a
 * device and then bump every site's version, so the other order deadlocks
 * with them. The site row is read without a lock and written once, at the
 * end; the agent sends one report at a time.
 */
export async function applyReport(
	db: Conn,
	siteId: string,
	report: Report,
	opts: { now?: Date } = {},
): Promise<number> {
	const now = opts.now ?? new Date();
	const version = await db.transaction(async (tx) => {
		const [site] = await tx.select().from(sites).where(eq(sites.id, siteId));
		if (!site) throw new Error(`no site ${siteId}`);
		const keep = await checkHostSet(tx, site, report.hosts);
		if (report.leases.length > 0)
			await recordSightings(
				tx,
				siteId,
				[...new Map(report.leases.map((l) => [l.mac, l])).values()].map(
					(l) => ({ ...l, at: now }),
				),
			);
		await recordWouldBlock(tx, siteId, sumBlocks(report.blocks));
		for (const error of new Set(report.errors))
			await conflictOnce(tx, siteId, {
				kind: "dhcp_test_failed",
				routerValue: { error },
			});
		const [after] = await tx
			.update(sites)
			.set({
				// Always set, so the update has a value and returns the version.
				poolStart: report.pool?.start ?? site.poolStart,
				poolEnd: report.pool?.end ?? site.poolEnd,
				// Through text, so the column holds a jsonb array: bun-sql
				// JSON-encodes a jsonb parameter again, which stores a JSON string.
				...(keep
					? { lastRouterSet: sql`${JSON.stringify(keep)}::text::jsonb` }
					: {}),
			})
			.where(eq(sites.id, siteId))
			.returning({ version: sites.version });
		return after?.version ?? site.version;
	});
	if (now.getTime() - lastExpiry >= HOUR_MS) {
		lastExpiry = now.getTime();
		await expireUnnamed(db, now);
	}
	return version;
}
