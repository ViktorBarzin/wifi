/**
 * The London router's format-1 and format-2 path, served from the Device
 * registry's tables (registry.server.ts). It stays for the london-roles
 * agent until London runs site-agent, and as the rollback path after.
 *
 * The list's version is London's `sites.version`; every registry write that
 * bumps it publishes on the realtime channel in the same transaction, so the
 * router's held poll wakes at COMMIT and a rolled-back write wakes no one.
 * `sync_state` keeps the lease hash and the last poll time.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ApiError } from "@viktorbarzin/runtime";
import { and, desc, eq, isNotNull, or, sql } from "drizzle-orm";

import { isFixedAddress, isValidName } from "#/lib/names";
import { mayAssignOwn, type Role, type Who } from "#/lib/roles";
import {
	deviceMacs,
	knownDevices,
	sightings,
	siteReservations,
	sites,
	syncState,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import * as registry from "./registry.server";

const LONDON = "london";
const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const HOSTNAME = /^[!-~]{1,253}$/;

/** `aa:bb:cc:00:11:22` from any case, or null when it is not a colon-form MAC. */
export function normalizeMac(raw: string): string | null {
	const mac = raw.toLowerCase();
	return MAC.test(mac) ? mac : null;
}

/** The client address the site proxy (or Traefik) puts in X-Real-IP; null when absent or not an IP. */
export function clientIp(request: Request): string | null {
	const value = request.headers.get("x-real-ip")?.trim() ?? "";
	return isIP(value) ? value : null;
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export interface Lease {
	mac: string;
	ip: string;
	hostname: string | null;
}

export type ParsedLeases =
	{ ok: true; leases: Lease[] } | { ok: false; line: number; reason: string };

/** Lines of `<mac> <ip> <hostname-or-*>`; empty lines are skipped. */
export function parseLeases(text: string): ParsedLeases {
	const leases: Lease[] = [];
	const lines = text.split("\n");
	for (const [index, line] of lines.entries()) {
		if (line === "") continue;
		const fail = (reason: string): ParsedLeases => ({
			ok: false,
			line: index + 1,
			reason,
		});
		const parts = line.split(" ");
		if (parts.length !== 3) return fail("want <mac> <ip> <hostname-or-*>");
		const [rawMac = "", ip = "", hostname = ""] = parts;
		const mac = normalizeMac(rawMac);
		if (mac === null) return fail("bad mac");
		if (isIP(ip) === 0) return fail("bad ip");
		if (hostname !== "*" && !HOSTNAME.test(hostname))
			return fail("bad hostname");
		leases.push({ mac, ip, hostname: hostname === "*" ? null : hostname });
	}
	return { ok: true, leases };
}

export interface SyncState {
	/** London's `sites.version`. */
	rolesVersion: number;
	leasesHash: string;
	lastRouterPoll: Date | null;
}

export async function readSyncState(db: Db | Tx): Promise<SyncState> {
	const [row] = await db
		.select({
			rolesVersion: sites.version,
			leasesHash: syncState.leasesHash,
			lastRouterPoll: syncState.lastRouterPoll,
		})
		.from(syncState)
		.innerJoin(sites, eq(sites.id, LONDON))
		.where(eq(syncState.id, 1));
	if (!row)
		throw new Error(
			"sync_state or the london site is missing; run the migrations",
		);
	return row;
}

/** A format-1/2 poll is a London sync (sync.site-status). */
export async function markRouterPoll(db: Db | Tx): Promise<void> {
	await db
		.update(syncState)
		.set({ lastRouterPoll: sql`now()` })
		.where(eq(syncState.id, 1));
	await db
		.update(sites)
		.set({ lastSyncAt: sql`now()` })
		.where(eq(sites.id, LONDON));
}

export type StoreLeasesResult =
	{ ok: true; count: number } | { ok: false; line: number; reason: string };

/**
 * Record the router's lease table as London sightings and remember the
 * SHA-256 of the exact body. Devices missing from the table stay: they are
 * offline, not gone. Leases off the main LAN are not recorded.
 */
export async function storeLeases(
	db: Db | Tx,
	raw: Uint8Array,
): Promise<StoreLeasesResult> {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} catch {
		return { ok: false, line: 0, reason: "body is not UTF-8" };
	}
	const parsed = parseLeases(text);
	if (!parsed.ok) return parsed;
	// One row per MAC; a repeated MAC keeps its last line.
	const unique = [...new Map(parsed.leases.map((l) => [l.mac, l])).values()];
	const at = new Date();
	await db.transaction(async (tx) => {
		await registry.recordSightings(
			tx,
			LONDON,
			unique.map((l) => ({ ...l, at })),
		);
		await tx
			.update(syncState)
			.set({ leasesHash: sha256Hex(raw) })
			.where(eq(syncState.id, 1));
		await tx
			.update(sites)
			.set({ lastSyncAt: sql`now()` })
			.where(eq(sites.id, LONDON));
	});
	return { ok: true, count: unique.length };
}

/** The format-2 callers authorise first (admin, or the own-device rule). */
function trustedActor(setBy: string, source: string | null): registry.Actor {
	return { by: setBy, admin: true, personId: null, source };
}

async function deviceOfMac(tx: Db | Tx, mac: string): Promise<string> {
	const [row] = await tx
		.select({ deviceId: deviceMacs.deviceId })
		.from(deviceMacs)
		.where(eq(deviceMacs.mac, mac));
	if (!row) throw new ApiError(404, "not_found", `no device has ${mac}`);
	return row.deviceId;
}

export interface RoleChange {
	mac: string;
	/** null: make the device a guest. */
	role: Role | null;
	/** The acting person's OIDC `sub`. */
	setBy: string;
	/** The writing tab's client id, so that tab skips its own event. */
	source: string | null;
}

/** Set or clear the role of the Known device that owns `mac`. A change bumps the version and notifies in the same transaction. */
export async function setRole(
	db: Db | Tx,
	change: RoleChange,
): Promise<{ changed: boolean; version: number }> {
	return db.transaction(async (tx) => {
		const { changed } = await registry.setRole(
			tx,
			await deviceOfMac(tx, change.mac),
			change.role,
			trustedActor(change.setBy, change.source),
		);
		return { changed, version: (await readSyncState(tx)).rolesVersion };
	});
}

const byMac = <T extends { mac: string }>(a: T, b: T) =>
	a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0;

/**
 * A MAC the London router lists: seen at London, reserved at London, or
 * never seen at any site (a role or name set before the device was seen,
 * or migrated from London's tables without a main-LAN lease).
 */
const londonMac = or(
	sql`exists (select 1 from ${sightings} where ${sightings.mac} = ${deviceMacs.mac} and ${sightings.site} = ${LONDON})`,
	sql`exists (select 1 from ${siteReservations} where ${siteReservations.mac} = ${deviceMacs.mac} and ${siteReservations.site} = ${LONDON})`,
	sql`not exists (select 1 from ${sightings} where ${sightings.mac} = ${deviceMacs.mac})`,
);

/** Every London MAC with a role, sorted by MAC (byte order, whatever the database collation). */
export async function listRoles(
	db: Db | Tx,
): Promise<{ mac: string; role: Role }[]> {
	const rows = await db
		.select({ mac: deviceMacs.mac, role: knownDevices.role })
		.from(deviceMacs)
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.where(and(isNotNull(knownDevices.role), londonMac));
	const roles: { mac: string; role: Role }[] = [];
	for (const { mac, role } of rows)
		if (role !== null) roles.push({ mac, role });
	return roles.sort(byMac);
}

export interface NameChange {
	mac: string;
	/** null: remove the name (and the device's reservations). */
	name: string | null;
	/** null: no fixed London address. */
	fixedIp: string | null;
	/** The acting person's OIDC `sub`. */
	setBy: string;
	/** The writing tab's client id, so that tab skips its own event. */
	source: string | null;
}

/**
 * Set or remove the name of the Known device that owns `mac`, and that MAC's
 * London reservation. A name another device has, or an address another MAC
 * holds or leased in the last 24 h, is a 409.
 */
export async function setName(
	db: Db | Tx,
	change: NameChange,
): Promise<{ changed: boolean; version: number }> {
	const { mac, name, fixedIp } = change;
	if (name === null && fixedIp !== null)
		throw new ApiError(422, "invalid", "a fixed address needs a name");
	if (name !== null && !isValidName(name))
		throw new ApiError(
			422,
			"invalid",
			"a name is lowercase letters, digits and dashes, at most 63",
		);
	if (fixedIp !== null && !isFixedAddress(fixedIp))
		throw new ApiError(
			422,
			"invalid",
			"a fixed address is 192.168.8.2 to 192.168.8.254",
		);
	return db.transaction(async (tx) => {
		const deviceId = await deviceOfMac(tx, mac);
		const actor = trustedActor(change.setBy, change.source);
		const [device] = await tx
			.select({ name: knownDevices.name })
			.from(knownDevices)
			.where(eq(knownDevices.id, deviceId));
		const [reserved] = await tx
			.select({ ip: sql<string | null>`host(${siteReservations.ip})` })
			.from(siteReservations)
			.where(
				and(eq(siteReservations.mac, mac), eq(siteReservations.site, LONDON)),
			);
		const currentIp = reserved?.ip ?? null;
		const version = async () => (await readSyncState(tx)).rolesVersion;
		if (device?.name === name && currentIp === fixedIp)
			return { changed: false, version: await version() };
		await registry.setName(tx, deviceId, name, actor);
		if (name !== null && fixedIp !== currentIp)
			await registry.setReservation(tx, mac, LONDON, fixedIp, actor);
		return { changed: true, version: await version() };
	});
}

export interface RouterEntry {
	mac: string;
	role: Role | null;
	name: string | null;
	fixedIp: string | null;
}

/** Every London MAC whose device has a role or a name, with its London reservation; sorted by MAC (byte order). */
export async function listRouterEntries(db: Db | Tx): Promise<RouterEntry[]> {
	const rows = await db
		.select({
			mac: deviceMacs.mac,
			role: knownDevices.role,
			name: knownDevices.name,
			fixedIp: sql<string | null>`host(${siteReservations.ip})`,
		})
		.from(deviceMacs)
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.leftJoin(
			siteReservations,
			and(
				eq(siteReservations.mac, deviceMacs.mac),
				eq(siteReservations.site, LONDON),
			),
		)
		.where(
			and(
				or(isNotNull(knownDevices.role), isNotNull(knownDevices.name)),
				londonMac,
			),
		);
	return rows.sort(byMac);
}

/** One MAC at its site, as the format-2 pages show it. Dates as ISO strings. */
export interface DeviceView {
	mac: string;
	ip: string;
	hostname: string | null;
	role: Role | null;
	name: string | null;
	/** The MAC's reservation at that site. */
	fixedIp: string | null;
	lastSeen: string;
}

/** The device that holds `ip` now, at the site whose main LAN holds it. */
export async function findDeviceByIp(
	db: Db | Tx,
	ip: string,
): Promise<DeviceView | null> {
	const found = await registry.findDeviceByIp(db, ip);
	if (!found) return null;
	const at = <T extends { mac: string; site: string }>(list: T[]) =>
		list.find((x) => x.mac === found.mac && x.site === found.site);
	const seen = at(found.device.sightings);
	if (!seen) return null;
	return {
		mac: found.mac,
		ip: seen.ip,
		hostname: seen.hostname,
		role: found.device.role,
		name: found.device.name,
		fixedIp: at(found.device.reservations)?.ip ?? null,
		lastSeen: seen.lastSeenAt,
	};
}

/** Every MAC seen at London, most recently seen first. */
export async function listDevices(db: Db | Tx): Promise<DeviceView[]> {
	const rows = await db
		.select({
			mac: sightings.mac,
			ip: sql<string>`host(${sightings.ip})`,
			hostname: sightings.hostname,
			role: knownDevices.role,
			name: knownDevices.name,
			fixedIp: sql<string | null>`host(${siteReservations.ip})`,
			lastSeen: sightings.lastSeenAt,
		})
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.leftJoin(
			siteReservations,
			and(
				eq(siteReservations.mac, sightings.mac),
				eq(siteReservations.site, LONDON),
			),
		)
		.where(eq(sightings.site, LONDON))
		.orderBy(desc(sightings.lastSeenAt));
	return rows.map((r) => ({ ...r, lastSeen: r.lastSeen.toISOString() }));
}

/**
 * A signed-in person sets the role of the device they are on (found by its
 * address, at any site): their own role or guest, nothing else. They become
 * its owner if it had none (edit.own-role-self-service).
 */
export async function assignOwnDevice(
	db: Db | Tx,
	who: Who & { sub: string | null; username: string },
	ip: string | null,
	role: Role | null,
	source: string | null,
): Promise<void> {
	if (!mayAssignOwn(who, role))
		throw new ApiError(
			403,
			"forbidden",
			"you may give this device only your own role, or make it a guest",
		);
	const found = ip === null ? null : await registry.findDeviceByIp(db, ip);
	if (!found)
		throw new ApiError(
			404,
			"not_found",
			"this device is not on a home network the registry knows",
		);
	await registry.setOwnRole(db, who, found.device.id, role, source);
}
