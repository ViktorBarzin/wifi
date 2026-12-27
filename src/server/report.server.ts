/**
 * The format-3 router report, `PUT /api/router/report?format=3`
 * (contracts/router-api.md): its parser, the canonical reservation set and
 * its hash, and what a report changes in the registry.
 *
 * A report records sightings, the DHCP pool, would-block counts and
 * rolled-back reservation changes, and keeps the router's reservation set
 * behind the mass-delete guard. At a managed site it imports what changed
 * on the router since the last set (two-way sync, research R3): the first
 * managed report imports every section (migrate.router-reservations).
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
	and,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	ne,
	sql,
} from "drizzle-orm";

import { isValidName, parseCidr, parseIpv4 } from "#/lib/names";
import {
	deviceMacs,
	knownDevices,
	reservedNames,
	type SiteRow,
	siteReservations,
	sites,
	syncConflicts,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import {
	expireUnnamed,
	isGenericHostname,
	type NewConflict,
	publish,
	recordConflict,
	recordSightings,
	recordWouldBlock,
	suggestMerge,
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

/** What a report changed that a router must apply: nothing, this site's reservations, or devices every site lists. */
type SyncChange = "none" | "site" | "all";

const widest = (a: SyncChange, b: SyncChange): SyncChange =>
	a === "all" || b === "all"
		? "all"
		: a === "site" || b === "site"
			? "site"
			: "none";

/**
 * Check the router's reservation set (research R3) and answer the set to
 * keep as `last_router_set`, or null to keep the last one, and what the
 * import changed. A set that could not be read, or that drops more than 5
 * or 20% of the MACs in the last one, is held as a mass_delete conflict
 * (sync.no-mass-delete), until an admin dismisses that conflict. At a
 * managed site a MAC counts as dropped only while the registry still
 * reserves an address for it there: the agent removes the sections of
 * reservations the registry cleared or deleted, and those are no mass
 * delete. A managed site's set is then imported (importHosts).
 */
async function checkHostSet(
	tx: Tx,
	site: SiteRow,
	reported: Report["hosts"],
): Promise<{ keep: RouterHost[] | null; change: SyncChange }> {
	const last = storedHosts(site.lastRouterSet);
	if (reported === "unreadable") {
		await conflictOnce(tx, site.id, {
			kind: "mass_delete",
			routerValue: { unreadable: true },
			registryValue: { hosts: last },
		});
		return { keep: null, change: "none" };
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
			return { keep: null, change: "none" };
		}
	}
	const change =
		site.manage === "manage"
			? await importHosts(tx, site, last ?? [], hosts)
			: "none";
	return { keep: hosts, change };
}

/** A registry reservation at the site: its address (null: pending) and device. */
interface Held {
	ip: string | null;
	deviceId: string;
}

/** Router names that say nothing about the device: generic hostnames, lwip0, and an address written with dashes. */
const IP_SHAPED = /^\d{1,3}(-\d{1,3}){3}$/;

function importableName(name: string): boolean {
	return (
		isValidName(name) &&
		!isGenericHostname(name) &&
		name !== "lwip0" &&
		!IP_SHAPED.test(name)
	);
}

/**
 * Import a managed site's router set (research R3), keyed by MAC, from three
 * views: R the reported set, L the last set (empty on a first sync), G the
 * registry's reservations there.
 *
 * - A section the router changed since L brings its MACs in: unknown ones
 *   join the one device that owns its known MACs, or together make a new
 *   unnamed device. MACs of two or more devices are refused, never merged
 *   (merge.never-automatic).
 * - Per MAC: moved or added on the router only (G equal to L) is imported,
 *   whatever the pool or leases say; onto an address another device holds,
 *   it is refused (sync.reject-clash). Changed on both sides, the registry
 *   wins and the router's edit is shown as overwritten
 *   (sync.registry-wins-ties). Unchanged on the router is a registry change
 *   it has not applied yet: nothing.
 * - A MAC in L, gone from R, with G equal to L, was deleted on the router.
 * - A changed section's name names its device when the device has none and
 *   the name is valid, telling, on one device in R, not reserved and not
 *   another device's (sync.import-names). Another device's name leaves it
 *   unnamed, with a merge suggestion.
 */
async function importHosts(
	tx: Tx,
	site: SiteRow,
	last: readonly RouterHost[],
	hosts: readonly RouterHost[],
): Promise<SyncChange> {
	const by = `router:${site.id}`;
	let change: SyncChange = "none";
	const before = ipByMac(last);
	const reportedMacs = hosts.flatMap((h) => h.macs);

	const owner = new Map<string, string>();
	if (reportedMacs.length > 0)
		for (const r of await tx
			.select({ mac: deviceMacs.mac, deviceId: deviceMacs.deviceId })
			.from(deviceMacs)
			.where(inArray(deviceMacs.mac, reportedMacs)))
			owner.set(r.mac, r.deviceId);

	const held = new Map<string, Held>();
	/** Each reserved address and the device holding it. */
	const holder = new Map<string, string>();
	for (const r of await tx
		.select({
			mac: siteReservations.mac,
			ip: sql<string | null>`host(${siteReservations.ip})`,
			deviceId: siteReservations.deviceId,
		})
		.from(siteReservations)
		.where(eq(siteReservations.site, site.id))) {
		held.set(r.mac, { ip: r.ip, deviceId: r.deviceId });
		if (r.ip !== null) holder.set(r.ip, r.deviceId);
	}
	const release = (mac: string, deviceId: string) => {
		const ip = held.get(mac)?.ip ?? null;
		held.delete(mac);
		if (ip === null) return;
		const still = [...held.values()].some(
			(h) => h.ip === ip && h.deviceId === deviceId,
		);
		if (!still) holder.delete(ip);
	};
	const here = (mac: string) =>
		and(eq(siteReservations.mac, mac), eq(siteReservations.site, site.id));

	// Router deletes first, so an address a router edit freed can be taken
	// by another section in the same report.
	const now = ipByMac(hosts);
	for (const [mac, was] of before) {
		if (now.has(mac)) continue;
		const mine = held.get(mac);
		if (!mine || mine.ip === null) continue;
		if (mine.ip === was.ip) {
			await tx.delete(siteReservations).where(here(mac));
			release(mac, mine.deviceId);
			change = widest(change, "site");
		} else
			await conflictOnce(tx, site.id, {
				kind: "overwritten",
				deviceId: mine.deviceId,
				routerValue: { mac, ip: null, name: null },
				registryValue: { mac, ip: mine.ip },
			});
	}

	// Which devices each router name is on, for sync.import-names.
	const deviceKey = (h: RouterHost) =>
		h.macs.map((m) => owner.get(m)).find((id) => id !== undefined) ??
		`section ${h.ip}`;
	const namedOn = new Map<string, Set<string>>();
	const keyed = hosts.map((h) => ({ h, key: deviceKey(h) }));

	for (const h of hosts) {
		const changed = h.macs.filter((m) => {
			const was = before.get(m);
			return was === undefined || was.ip !== h.ip || was.name !== h.name;
		});
		if (changed.length === 0) continue;
		const owners = [
			...new Set(
				h.macs.map((m) => owner.get(m)).filter((id) => id !== undefined),
			),
		].sort();
		if (owners.length > 1) {
			await conflictOnce(tx, site.id, {
				kind: "refused",
				routerValue: { macs: h.macs, ip: h.ip, name: h.name },
				registryValue: { devices: owners },
			});
			continue;
		}
		let deviceId = owners[0];
		if (deviceId === undefined) {
			const [device] = await tx
				.insert(knownDevices)
				.values({ updatedBy: by })
				.returning({ id: knownDevices.id });
			if (!device) throw new Error("known_devices insert returned nothing");
			deviceId = device.id;
			change = widest(change, "site");
		}
		const unknown = h.macs.filter((m) => !owner.has(m));
		if (unknown.length > 0) {
			await tx
				.insert(deviceMacs)
				.values(unknown.map((mac) => ({ mac, deviceId })));
			for (const m of unknown) owner.set(m, deviceId);
			// A new MAC on a known device reaches its dev and own lines everywhere.
			if (owners.length === 1) change = "all";
		}

		for (const mac of h.macs) {
			const was = before.get(mac)?.ip ?? null;
			if (was === h.ip) continue;
			const mine = held.get(mac);
			const registry = mine?.ip ?? null;
			if (registry === was) {
				const other = holder.get(h.ip);
				if (other !== undefined && other !== deviceId) {
					await conflictOnce(tx, site.id, {
						kind: "refused",
						deviceId,
						routerValue: { mac, ip: h.ip, name: h.name },
						registryValue: { mac, ip: registry },
					});
					continue;
				}
				await tx
					.insert(siteReservations)
					.values({ mac, site: site.id, ip: h.ip, source: "router", deviceId })
					.onConflictDoUpdate({
						target: [siteReservations.mac, siteReservations.site],
						set: { ip: h.ip, source: "router", deviceId },
					});
				if (mine) release(mac, mine.deviceId);
				held.set(mac, { ip: h.ip, deviceId });
				holder.set(h.ip, deviceId);
				change = widest(change, "site");
			} else if (registry !== h.ip)
				await conflictOnce(tx, site.id, {
					kind: "overwritten",
					deviceId,
					routerValue: { mac, ip: h.ip, name: h.name },
					registryValue: { mac, ip: registry },
				});
		}

		if (h.name === null) continue;
		const name = h.name.toLowerCase();
		if (!importableName(name)) continue;
		if (namedOn.size === 0)
			for (const k of keyed) {
				const n = k.h.name?.toLowerCase();
				if (n === undefined) continue;
				const on = namedOn.get(n) ?? new Set<string>();
				on.add(k.key);
				namedOn.set(n, on);
			}
		if ((namedOn.get(name)?.size ?? 0) !== 1) continue;
		const [device] = await tx
			.select({ name: knownDevices.name })
			.from(knownDevices)
			.where(eq(knownDevices.id, deviceId));
		if (!device || device.name !== null) continue;
		const [reserved] = await tx
			.select({ name: reservedNames.name })
			.from(reservedNames)
			.where(eq(reservedNames.name, name));
		if (reserved) continue;
		const [taken] = await tx
			.select({ id: knownDevices.id })
			.from(knownDevices)
			.where(and(eq(knownDevices.name, name), ne(knownDevices.id, deviceId)));
		if (taken) {
			await suggestMerge(
				tx,
				deviceId,
				taken.id,
				`router reservation name ${name} at ${site.id}`,
			);
			await publish(tx, null);
			continue;
		}
		await tx
			.update(knownDevices)
			.set({ name, updatedAt: sql`now()`, updatedBy: by })
			.where(eq(knownDevices.id, deviceId));
		change = "all";
	}
	return change;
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
		const { keep, change } = await checkHostSet(tx, site, report.hosts);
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
		// A device change reaches every site's body; the site row is still
		// written last.
		if (change === "all")
			await tx
				.update(sites)
				.set({ version: sql`${sites.version} + 1` })
				.where(ne(sites.id, siteId));
		const [after] = await tx
			.update(sites)
			.set({
				...(change === "none" ? {} : { version: sql`${sites.version} + 1` }),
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
		if (change !== "none") await publish(tx, null);
		return after?.version ?? site.version;
	});
	if (now.getTime() - lastExpiry >= HOUR_MS) {
		lastExpiry = now.getTime();
		await expireUnnamed(db, now);
	}
	return version;
}
