/**
 * The Device registry (specs/001-device-registry): Known devices and their
 * MACs, sightings, Site reservations, people, merges and their suggestions,
 * retention, would-block counts and sync conflicts.
 *
 * Every write a site router must apply bumps the sites' `version` and
 * publishes on the realtime channel inside its own transaction (constitution:
 * "A role write and its notice are one transaction"), so a held router poll
 * wakes at COMMIT and a rolled-back write wakes no one. Device writes bump
 * every site: the bodies are small, and a device may be at any of them.
 *
 * Authorisation that the spec ties to people (owners rename and merge their
 * own devices, self-service roles, claims) is checked here; server functions
 * still check sign-in and admin before calling in.
 */
import { ApiError } from "@viktorbarzin/runtime";
import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";

import {
	formatIpv4,
	isReservableAddress,
	isValidName,
	parseCidr,
	parseIpv4,
	type SiteRange,
} from "#/lib/names";
import { deviceKeys } from "#/lib/query-keys";
import {
	type ConflictKind,
	type ConflictView,
	type DeviceSummary,
	type KnownDeviceView,
	type MergeSuggestionView,
	type PersonRef,
	type PersonView,
	SITE_STALE_MS,
	type SiteManage,
	type SiteMode,
	type SiteView,
	type SuggestionDevice,
	type ThisDeviceView,
} from "#/lib/registry";
import { mayAssignOwn, type Role, roleOf, type Who } from "#/lib/roles";
import {
	deviceMacs,
	type KnownDeviceRow,
	knownDevices,
	mergeSuggestions,
	openPorts,
	people,
	portChecks,
	reservedNames,
	roleRequests,
	type SiteRow,
	sightings,
	siteReservations,
	sites,
	syncConflicts,
	tailnetSync,
	wouldBlock,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import { wifiMetrics } from "./metrics.server";
import { pokePhpipamImport } from "./phpipam-import.server";
import { realtime } from "./realtime.server";
import {
	cancelOpenRequests,
	moveOpenRequest,
} from "./request-lifecycle.server";

type Conn = Db | Tx;

const MINUTE_MS = 60 * 1000;
/** An unnamed, uncurated device is deleted this long after it was last seen (retention.unnamed-30-days). */
const RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;
/** An owned device last seen this long before a new MAC appeared is merge evidence (merge.suggest). */
const DISAPPEARED_MS = 15 * MINUTE_MS;
/** A lease seen this recently still holds its address (the routers' leases last 12 h). */
const LEASE_HELD_MS = 24 * 60 * MINUTE_MS;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- actors

/** Who is writing, as the registry's rules need it. */
export interface Actor {
	/** Recorded in known_devices.updated_by: the OIDC `sub`, or the username without one. */
	by: string;
	admin: boolean;
	/** The acting person's `people.id`; null when they have none yet. */
	personId: string | null;
	/** The writing tab's realtime client id, so that tab skips its own event. */
	source: string | null;
}

/** A signed-in person as auth.server.ts returns them. */
export interface RegistryUser extends Who {
	sub: string | null;
	username: string;
}

/** The actor for a signed-in user: their person, if they have one, by `sub`. */
export async function actorFor(
	db: Conn,
	user: RegistryUser,
	source: string | null,
): Promise<Actor> {
	const key = user.sub ?? user.username;
	const [person] = await db
		.select({ id: people.id })
		.from(people)
		.where(eq(people.authSub, key));
	return { by: key, admin: user.admin, personId: person?.id ?? null, source };
}

function forbid(message: string): never {
	throw new ApiError(403, "forbidden", message);
}

function requireAdmin(actor: Actor): void {
	if (!actor.admin) forbid("only an admin may do that");
}

function notFound(message: string): never {
	throw new ApiError(404, "not_found", message);
}

// ---------------------------------------------------------- versions

/**
 * Bump the given sites' versions and tell every open page and held router
 * poll, inside `tx`: the NOTIFY fires at COMMIT, so a rolled-back write
 * tells no one.
 */
export async function bumpSites(
	tx: Tx,
	siteIds: readonly string[] | "all",
	source: string | null = null,
): Promise<void> {
	if (siteIds !== "all" && siteIds.length === 0) return;
	await tx
		.update(sites)
		.set({ version: sql`${sites.version} + 1` })
		.where(siteIds === "all" ? undefined : inArray(sites.id, [...siteIds]));
	await publish(tx, source);
}

/**
 * Tell open pages that registry data changed, without a router version
 * bump, and ask the phpIPAM import trigger to look (inventory.import-on-change;
 * its pass comes after the commit).
 */
export async function publish(tx: Tx, source: string | null): Promise<void> {
	await realtime.publishInTx(tx, null, {
		type: "invalidate",
		keys: [deviceKeys.all],
		source,
	});
	pokePhpipamImport();
}

// ---------------------------------------------------------- loading

async function loadSite(tx: Conn, id: string): Promise<SiteRow> {
	const [site] = await tx.select().from(sites).where(eq(sites.id, id));
	return site ?? notFound(`no site ${id}`);
}

/** A Known device, locked for update; 404 when there is none. */
export async function loadDevice(tx: Tx, id: string): Promise<KnownDeviceRow> {
	if (!UUID.test(id)) notFound("no such device");
	const [device] = await tx
		.select()
		.from(knownDevices)
		.where(eq(knownDevices.id, id))
		.for("update");
	return device ?? notFound("no such device");
}

function touched(actor: Actor) {
	return { updatedAt: sql`now()`, updatedBy: actor.by };
}

function inLan(ip: string, lanCidr: string): boolean {
	const n = parseIpv4(ip);
	const lan = parseCidr(lanCidr);
	return n !== null && lan !== null && n >= lan.network && n <= lan.broadcast;
}

function rangeOf(site: SiteRow): SiteRange {
	return {
		lanCidr: site.lanCidr,
		poolStart: site.poolStart,
		poolEnd: site.poolEnd,
	};
}

const hostOf = (column: typeof sightings.ip | typeof siteReservations.ip) =>
	sql<string>`host(${column})`;

// --------------------------------------------------------- sightings

/** One MAC seen at an address at a site, as a router reports it. */
export interface Sighting {
	mac: string;
	ip: string;
	/** What the device announced; null when it sent none. */
	hostname: string | null;
	at: Date;
}

export type SightingResult =
	{ recorded: false } | { recorded: true; deviceId: string; created: boolean };

/** Home Assistant's device model by MAC (merge.suggest). */
export interface ModelEvidence {
	/** MACs of other devices whose Home Assistant model matches one of `macs`'s. */
	sameModel(macs: readonly string[]): Promise<{ mac: string; model: string }[]>;
}

/** The app holds no Home Assistant token, so by default there is no model evidence. */
export const noModelEvidence: ModelEvidence = { sameModel: async () => [] };

export interface RegistryDeps {
	models?: ModelEvidence;
}

/** The Known device owning `mac`, creating an unnamed one for a MAC nobody owns (device.auto-record-main-lan). */
async function ensureMac(
	tx: Tx,
	mac: string,
	by: string,
): Promise<{ deviceId: string; created: boolean }> {
	const owner = async () =>
		(
			await tx
				.select({ deviceId: deviceMacs.deviceId })
				.from(deviceMacs)
				.where(eq(deviceMacs.mac, mac))
		)[0];
	const existing = await owner();
	if (existing) return { deviceId: existing.deviceId, created: false };
	const [device] = await tx
		.insert(knownDevices)
		.values({ updatedBy: by })
		.returning({ id: knownDevices.id });
	if (!device) throw new Error("known_devices insert returned nothing");
	const inserted = await tx
		.insert(deviceMacs)
		.values({ mac, deviceId: device.id })
		.onConflictDoNothing()
		.returning({ mac: deviceMacs.mac });
	if (inserted.length > 0) return { deviceId: device.id, created: true };
	// Another report recorded the MAC first.
	await tx.delete(knownDevices).where(eq(knownDevices.id, device.id));
	const raced = await owner();
	if (!raced) throw new Error(`device_macs ${mac} vanished`);
	return { deviceId: raced.deviceId, created: false };
}

/**
 * True when `mac` was never seen at `site` before and its device has a role
 * or a name: the format-2 London list keys MACs by the site they were seen
 * at, so that arrival changes it.
 */
async function firstCuratedSighting(
	tx: Tx,
	siteId: string,
	mac: string,
): Promise<boolean> {
	const [row] = await tx
		.select({
			seen: sql<boolean>`exists (select 1 from ${sightings} where ${sightings.mac} = ${mac}::macaddr and ${sightings.site} = ${siteId})`,
		})
		.from(knownDevices)
		.innerJoin(deviceMacs, eq(deviceMacs.deviceId, knownDevices.id))
		.where(
			and(
				eq(deviceMacs.mac, mac),
				or(isNotNull(knownDevices.role), isNotNull(knownDevices.name)),
			),
		);
	return row !== undefined && !row.seen;
}

/**
 * Record a batch of sightings at one site, the way a router reports its
 * leases. Addresses outside the site's main LAN are ignored
 * (device.no-guest-network). A new MAC becomes an unnamed Known device; the
 * merge suggestion pass runs once the whole batch is in, so a device seen
 * again in the same report never counts as gone. A named device's MAC seen
 * at a managed site without a reservation there gets one
 * (reservation.auto-for-named); a pending one is retried.
 */
export async function recordSightings(
	db: Conn,
	siteId: string,
	batch: readonly Sighting[],
	deps: RegistryDeps = {},
): Promise<SightingResult[]> {
	const results = await db.transaction(async (tx) => {
		const site = await loadSite(tx, siteId);
		const results: SightingResult[] = [];
		const created: string[] = [];
		let reserved = false;
		let curatedArrival = false;
		for (const s of batch) {
			if (!inLan(s.ip, site.lanCidr)) {
				results.push({ recorded: false });
				continue;
			}
			const at = s.at.toISOString();
			const { deviceId, created: isNew } = await ensureMac(
				tx,
				s.mac,
				`router:${site.id}`,
			);
			if (!isNew && !curatedArrival)
				curatedArrival = await firstCuratedSighting(tx, site.id, s.mac);
			await tx
				.insert(sightings)
				.values({
					mac: s.mac,
					site: site.id,
					ip: s.ip,
					hostname: s.hostname,
					lastSeenAt: s.at,
				})
				.onConflictDoUpdate({
					target: [sightings.mac, sightings.site],
					set: {
						ip: sql`excluded.ip`,
						hostname: sql`excluded.hostname`,
						lastSeenAt: sql`excluded.last_seen_at`,
					},
					setWhere: sql`excluded.last_seen_at >= ${sightings.lastSeenAt}`,
				});
			await tx
				.update(knownDevices)
				.set({ lastSite: site.id, lastSeenAt: s.at })
				.where(
					and(
						eq(knownDevices.id, deviceId),
						or(
							isNull(knownDevices.lastSeenAt),
							sql`${knownDevices.lastSeenAt} <= ${at}::timestamptz`,
						),
					),
				);
			if (isNew) created.push(deviceId);
			if (await reserveIfNamed(tx, site, deviceId, s.mac, s.ip))
				reserved = true;
			results.push({ recorded: true, deviceId, created: isNew });
		}
		for (const id of created)
			await suggestIn(tx, id, deps.models ?? noModelEvidence);
		if (curatedArrival) await bumpSites(tx, "all");
		else if (reserved) await bumpSites(tx, [site.id]);
		else if (created.length > 0) await publish(tx, null);
		return results;
	});
	// A changed address or hostname tells no page, but phpipam-import reads it.
	pokePhpipamImport();
	return results;
}

/** recordSightings for one sighting. */
export async function recordSighting(
	db: Conn,
	siteId: string,
	sighting: Sighting,
	deps: RegistryDeps = {},
): Promise<SightingResult> {
	const [result] = await recordSightings(db, siteId, [sighting], deps);
	return result ?? { recorded: false };
}

// ------------------------------------------------------- reservations

/**
 * The address for a new reservation of `mac` at `site`: its current one
 * when that is outside the pool and no other MAC uses it, else the first
 * such free host; null when none is free or the pool is unknown
 * (reservation.outside-pool, reservation.pending-when-full).
 */
async function pickAddress(
	tx: Tx,
	site: SiteRow,
	mac: string,
	current: string | null,
): Promise<string | null> {
	if (site.poolStart === null || site.poolEnd === null) return null;
	const lan = parseCidr(site.lanCidr);
	if (lan === null) return null;
	const range = rangeOf(site);
	const seen = await tx
		.select({ ip: hostOf(sightings.ip) })
		.from(sightings)
		.where(and(eq(sightings.site, site.id), ne(sightings.mac, mac)));
	const held = await tx
		.select({ ip: hostOf(siteReservations.ip) })
		.from(siteReservations)
		.where(
			and(eq(siteReservations.site, site.id), ne(siteReservations.mac, mac)),
		);
	const used = new Set([...seen, ...held].map((r) => r.ip));
	const free = (ip: string) => isReservableAddress(ip, range) && !used.has(ip);
	if (current !== null && free(current)) return current;
	for (let n = lan.network + 2; n < lan.broadcast; n++) {
		const ip = formatIpv4(n);
		if (free(ip)) return ip;
	}
	return null;
}

/**
 * Give a named device's MAC a reservation at a managed site where it has
 * none, or fill a pending one. Observed sites and unnamed devices get none
 * (site.observe-only, reservation.unnamed-dynamic). A MAC using an address
 * another MAC of the same device has reserved there joins that reservation,
 * as one router section with two MACs (a MAC-rewriting extender). True when
 * a row changed.
 */
async function reserveIfNamed(
	tx: Tx,
	site: SiteRow,
	deviceId: string,
	mac: string,
	current: string | null,
): Promise<boolean> {
	if (site.manage !== "manage") return false;
	const [device] = await tx
		.select({ name: knownDevices.name })
		.from(knownDevices)
		.where(eq(knownDevices.id, deviceId));
	if (!device?.name) return false;
	const [existing] = await tx
		.select({ ip: siteReservations.ip })
		.from(siteReservations)
		.where(
			and(eq(siteReservations.mac, mac), eq(siteReservations.site, site.id)),
		);
	if (existing && existing.ip !== null) return false;
	const sibling =
		current === null
			? undefined
			: (
					await tx
						.select({ mac: siteReservations.mac })
						.from(siteReservations)
						.where(
							and(
								eq(siteReservations.site, site.id),
								eq(siteReservations.deviceId, deviceId),
								sql`${siteReservations.ip} = ${current}::inet`,
							),
						)
				)[0];
	const ip = sibling ? current : await pickAddress(tx, site, mac, current);
	if (!existing) {
		await tx
			.insert(siteReservations)
			.values({ mac, site: site.id, ip, source: "registry", deviceId });
		return true;
	}
	if (ip === null) return false;
	await tx
		.update(siteReservations)
		.set({ ip })
		.where(
			and(eq(siteReservations.mac, mac), eq(siteReservations.site, site.id)),
		);
	return true;
}

/** reserveIfNamed for every MAC of the device at every site it was seen at. */
async function reserveSighted(tx: Tx, deviceId: string): Promise<void> {
	const seen = await tx
		.select({
			mac: sightings.mac,
			site: sightings.site,
			ip: hostOf(sightings.ip),
		})
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.where(eq(deviceMacs.deviceId, deviceId))
		.orderBy(asc(sightings.site), asc(sightings.mac));
	const siteRows = new Map<string, SiteRow>();
	for (const s of seen) {
		let site = siteRows.get(s.site);
		if (!site) {
			site = await loadSite(tx, s.site);
			siteRows.set(s.site, site);
		}
		await reserveIfNamed(tx, site, deviceId, s.mac, s.ip);
	}
}

/**
 * Set or clear one MAC's reservation at a managed site. An address outside
 * the main LAN or inside the pool is a 422; one another device holds or
 * leased in the last 24 h, or an observed site, is a 409. Another MAC of the
 * same device may share the address (reservation.one-per-mac-per-site).
 */
export async function setReservation(
	db: Conn,
	mac: string,
	siteId: string,
	ip: string | null,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	return db.transaction(async (tx) => {
		const site = await loadSite(tx, siteId);
		if (site.manage !== "manage")
			throw new ApiError(
				409,
				"conflict",
				`${site.id} is observed only: the registry writes no reservations there`,
			);
		const [owned] = await tx
			.select({ deviceId: deviceMacs.deviceId })
			.from(deviceMacs)
			.where(eq(deviceMacs.mac, mac));
		if (!owned) notFound(`no device has ${mac}`);
		const here = and(
			eq(siteReservations.mac, mac),
			eq(siteReservations.site, site.id),
		);
		const [current] = await tx
			.select({ ip: hostOf(siteReservations.ip) })
			.from(siteReservations)
			.where(here);
		if (ip === null) {
			if (!current) return { changed: false };
			await tx.delete(siteReservations).where(here);
			await bumpSites(tx, [site.id], actor.source);
			return { changed: true };
		}
		if (current?.ip === ip) return { changed: false };
		if (!isReservableAddress(ip, rangeOf(site)))
			throw new ApiError(
				422,
				"invalid",
				`a reservation at ${site.id} is a host on ${site.lanCidr}, not the router, outside the DHCP pool`,
			);
		const [pinned] = await tx
			.select({ mac: siteReservations.mac })
			.from(siteReservations)
			.where(
				and(
					eq(siteReservations.site, site.id),
					sql`${siteReservations.ip} = ${ip}::inet`,
					ne(siteReservations.deviceId, owned.deviceId),
				),
			);
		const cutoff = new Date(Date.now() - LEASE_HELD_MS).toISOString();
		const [leased] = await tx
			.select({ mac: sightings.mac })
			.from(sightings)
			.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
			.where(
				and(
					eq(sightings.site, site.id),
					sql`${sightings.ip} = ${ip}::inet`,
					ne(deviceMacs.deviceId, owned.deviceId),
					sql`${sightings.lastSeenAt} > ${cutoff}::timestamptz`,
				),
			);
		if (pinned || leased)
			throw new ApiError(
				409,
				"conflict",
				`${ip} belongs to another device at ${site.id}`,
			);
		await tx
			.insert(siteReservations)
			.values({
				mac,
				site: site.id,
				ip,
				source: "registry",
				deviceId: owned.deviceId,
			})
			.onConflictDoUpdate({
				target: [siteReservations.mac, siteReservations.site],
				set: { ip, source: "registry" },
			});
		await bumpSites(tx, [site.id], actor.source);
		return { changed: true };
	});
}

// ------------------------------------------------------------- names

/** The live `viktorbarzin.lan` check (name.unique). */
export interface ZoneNames {
	/** True when another writer already uses `name` in the zone. */
	taken(name: string): Promise<boolean>;
}

/** The app holds no Technitium token, so by default the zone holds nothing. */
export const noZoneCheck: ZoneNames = { taken: async () => false };

/** Why `name` may not go on the device, or null when it may (name.unique). */
export interface NameChecker {
	refuse(tx: Tx, name: string, deviceId: string): Promise<string | null>;
}

/** Another Known device's name, a reserved name, or a name the zone holds. */
export function registryNameChecker(
	zone: ZoneNames = noZoneCheck,
): NameChecker {
	return {
		async refuse(tx, name, deviceId) {
			const [other] = await tx
				.select({ id: knownDevices.id })
				.from(knownDevices)
				.where(and(eq(knownDevices.name, name), ne(knownDevices.id, deviceId)));
			if (other) return `${name} is another device's name`;
			const [reserved] = await tx
				.select({ name: reservedNames.name })
				.from(reservedNames)
				.where(eq(reservedNames.name, name));
			if (reserved) return `${name} is a reserved name`;
			if (await zone.taken(name))
				return `${name} is already in use in viktorbarzin.lan`;
			return null;
		},
	};
}

export const defaultNameChecker: NameChecker = registryNameChecker();

const deviceMacsOf = (tx: Tx, deviceId: string) =>
	tx
		.select({ mac: deviceMacs.mac })
		.from(deviceMacs)
		.where(eq(deviceMacs.deviceId, deviceId));

/**
 * Name, rename or unname a device. Admins name any device, owners their own
 * (edit.owner-names-merges). Naming reserves each MAC at the managed sites it
 * was seen at; unnaming removes the reservations the registry made
 * (reservation.unnamed-dynamic) and keeps the ones imported from a router,
 * which existed before the registry (outcome.no-lost-reservations).
 */
export async function setName(
	db: Conn,
	deviceId: string,
	name: string | null,
	actor: Actor,
	checker: NameChecker = defaultNameChecker,
): Promise<{ changed: boolean }> {
	return db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		if (
			!actor.admin &&
			(actor.personId === null || device.ownerId !== actor.personId)
		)
			forbid("you may rename only devices you own");
		if (device.name === name) return { changed: false };
		if (name === null) {
			await tx
				.update(knownDevices)
				.set({ name: null, ...touched(actor) })
				.where(eq(knownDevices.id, deviceId));
			await tx
				.delete(siteReservations)
				.where(
					and(
						eq(siteReservations.deviceId, deviceId),
						eq(siteReservations.source, "registry"),
					),
				);
			await bumpSites(tx, "all", actor.source);
			return { changed: true };
		}
		if (!isValidName(name))
			throw new ApiError(
				422,
				"invalid",
				"a name is lowercase letters, digits and dashes, at most 63",
			);
		const refusal = await checker.refuse(tx, name, deviceId);
		if (refusal !== null) throw new ApiError(409, "conflict", refusal);
		await tx
			.update(knownDevices)
			.set({ name, ...touched(actor) })
			.where(eq(knownDevices.id, deviceId));
		await reserveSighted(tx, deviceId);
		await bumpSites(tx, "all", actor.source);
		return { changed: true };
	});
}

// ------------------------------------------------- roles and owners

/** What a role write may carry besides the role. */
export interface RoleWriteExtra {
	/** Make this person the owner in the same write. */
	ownerId?: string;
	/** Only requests.server.ts approveRequest passes this (role.end-date). */
	temporary?: { endsAt: Date; fallback: Role | null };
}

/**
 * The only writer of `known_devices.role`. Every call sets the temporary
 * role's end and fallback from `extra.temporary`, so every write that is not
 * an approval with an end date clears them (role.hand-change-cancels-end):
 * a same-role hand write on a temporary device makes the role permanent. It
 * writes when the role differs, the device has an end date, or `extra` sets
 * an owner or an end date; it bumps every site and publishes. Returns
 * whether the role changed; the caller counts it after commit.
 */
export async function applyRole(
	tx: Tx,
	device: KnownDeviceRow,
	role: Role | null,
	actor: Actor,
	extra: RoleWriteExtra = {},
): Promise<boolean> {
	const changed = device.role !== role;
	if (
		!changed &&
		device.roleEndsAt === null &&
		extra.ownerId === undefined &&
		extra.temporary === undefined
	)
		return false;
	await tx
		.update(knownDevices)
		.set({
			role,
			...(extra.ownerId === undefined ? {} : { ownerId: extra.ownerId }),
			roleEndsAt: extra.temporary?.endsAt ?? null,
			roleFallback: extra.temporary?.fallback ?? null,
			...touched(actor),
		})
		.where(eq(knownDevices.id, device.id));
	await bumpSites(tx, "all", actor.source);
	return changed;
}

/** Any role on any device: an admin action (edit.other-roles-admin-only). */
export async function setRole(
	db: Conn,
	deviceId: string,
	role: Role | null,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	const changed = await db.transaction(async (tx) =>
		applyRole(tx, await loadDevice(tx, deviceId), role, actor),
	);
	if (changed) wifiMetrics().roleChanges.inc();
	return { changed };
}

export async function setOwner(
	db: Conn,
	deviceId: string,
	ownerId: string | null,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	return db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		if (device.ownerId === ownerId) return { changed: false };
		if (ownerId !== null) await loadPerson(tx, ownerId);
		await tx
			.update(knownDevices)
			.set({ ownerId, ...touched(actor) })
			.where(eq(knownDevices.id, deviceId));
		await bumpSites(tx, "all", actor.source);
		return { changed: true };
	});
}

/** Link or unlink a Headscale node (device.tailnet-link). */
export async function setTailnetNode(
	db: Conn,
	deviceId: string,
	nodeId: number | null,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	return db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		if (device.tailnetNodeId === nodeId) return { changed: false };
		if (nodeId !== null) {
			const [other] = await tx
				.select({ id: knownDevices.id })
				.from(knownDevices)
				.where(eq(knownDevices.tailnetNodeId, nodeId));
			if (other)
				throw new ApiError(
					409,
					"conflict",
					`tailnet node ${nodeId} is linked to another device`,
				);
		}
		await tx
			.update(knownDevices)
			.set({ tailnetNodeId: nodeId, ...touched(actor) })
			.where(eq(knownDevices.id, deviceId));
		await publish(tx, actor.source);
		return { changed: true };
	});
}

/** Delete a device: its MACs, sightings and reservations go with it. */
export async function deleteDevice(
	db: Conn,
	deviceId: string,
	actor: Actor,
): Promise<void> {
	requireAdmin(actor);
	await db.transaction(async (tx) => {
		await loadDevice(tx, deviceId);
		await cancelOpenRequests(tx, [deviceId], "the device was deleted");
		await tx.delete(knownDevices).where(eq(knownDevices.id, deviceId));
		await bumpSites(tx, "all", actor.source);
	});
}

// ------------------------------------------------------------- sites

/** A site's mode, log or enforce (role.site-mode). */
export async function setSiteMode(
	db: Conn,
	siteId: string,
	mode: SiteMode,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	return db.transaction(async (tx) => {
		const site = await loadSite(tx, siteId);
		if (site.mode === mode) return { changed: false };
		await tx.update(sites).set({ mode }).where(eq(sites.id, siteId));
		await bumpSites(tx, [siteId], actor.source);
		return { changed: true };
	});
}

/** One reserved address at a site: its MACs (one device) and the device's name. */
export interface ReservedHost {
	/** Lowercase colon form, sorted. */
	macs: string[];
	ip: string;
	name: string | null;
}

/**
 * Every reserved address at a site, as the router's host set would hold it
 * once applied: one entry per address with its MACs sorted, in the
 * canonical order of report.server.ts (byte order of the `host` line).
 */
export async function reservedHosts(
	db: Conn,
	siteId: string,
): Promise<ReservedHost[]> {
	const rows = await db
		.select({
			mac: siteReservations.mac,
			ip: sql<string>`host(${siteReservations.ip})`,
			name: knownDevices.name,
		})
		.from(siteReservations)
		.innerJoin(knownDevices, eq(knownDevices.id, siteReservations.deviceId))
		.where(
			and(eq(siteReservations.site, siteId), isNotNull(siteReservations.ip)),
		);
	const byIp = new Map<string, ReservedHost>();
	for (const r of rows) {
		const host = byIp.get(r.ip) ?? { macs: [], ip: r.ip, name: r.name };
		host.macs.push(r.mac);
		byIp.set(r.ip, host);
	}
	const line = (h: ReservedHost) =>
		`host ${h.macs.join(",")} ${h.ip} ${h.name ?? "-"}`;
	const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	return [...byIp.values()]
		.map((h) => ({ ...h, macs: h.macs.sort(byteOrder) }))
		.sort((a, b) => byteOrder(line(a), line(b)));
}

/**
 * Whether the registry manages a site or only observes it (site.observe-only).
 * Observe to manage sets the site's last router set to what the registry
 * reserves there, the set its agent applied when it last managed the site.
 * The router's next report then imports every edit made on the router since,
 * deletes included (sync.every-site); at a site with no reservations yet
 * that is every section (migrate.router-reservations).
 */
export async function setSiteManage(
	db: Conn,
	siteId: string,
	manage: SiteManage,
	actor: Actor,
): Promise<{ changed: boolean }> {
	requireAdmin(actor);
	return db.transaction(async (tx) => {
		const site = await loadSite(tx, siteId);
		if (site.manage === manage) return { changed: false };
		// Through text, so the column holds a jsonb array: bun-sql
		// JSON-encodes a jsonb parameter again, which stores a JSON string.
		const applied =
			manage === "manage"
				? JSON.stringify(await reservedHosts(tx, siteId))
				: null;
		await tx
			.update(sites)
			.set(
				applied === null
					? { manage }
					: { manage, lastRouterSet: sql`${applied}::text::jsonb` },
			)
			.where(eq(sites.id, siteId));
		await bumpSites(tx, [siteId], actor.source);
		return { changed: true };
	});
}

// ------------------------------------------------------------ people

export interface PersonInput {
	name: string;
	authSub?: string | null;
	haPersonSofia?: string | null;
	haPersonLondon?: string | null;
}

async function loadPerson(tx: Tx, id: string): Promise<PersonRef> {
	if (!UUID.test(id)) notFound("no such person");
	const [person] = await tx
		.select({ id: people.id, name: people.name })
		.from(people)
		.where(eq(people.id, id));
	return person ?? notFound("no such person");
}

function personName(raw: string): string {
	const name = raw.trim();
	if (name === "" || name.length > 64)
		throw new ApiError(422, "invalid", "a person's name is 1 to 64 characters");
	return name;
}

async function refuseTakenPerson(
	tx: Tx,
	id: string | null,
	input: Partial<PersonInput>,
): Promise<void> {
	const clash = async (where: ReturnType<typeof eq>) =>
		(
			await tx
				.select({ id: people.id })
				.from(people)
				.where(id === null ? where : and(where, ne(people.id, id)))
		).length > 0;
	if (input.name !== undefined && (await clash(eq(people.name, input.name))))
		throw new ApiError(409, "conflict", `${input.name} is another person`);
	if (
		input.authSub !== undefined &&
		input.authSub !== null &&
		(await clash(eq(people.authSub, input.authSub)))
	)
		throw new ApiError(409, "conflict", "that account is another person's");
}

/** Add a household person (owner.people-list). */
export async function createPerson(
	db: Conn,
	input: PersonInput,
	actor: Actor,
): Promise<PersonRef> {
	requireAdmin(actor);
	const values = { ...input, name: personName(input.name) };
	return db.transaction(async (tx) => {
		await refuseTakenPerson(tx, null, values);
		const [person] = await tx
			.insert(people)
			.values(values)
			.returning({ id: people.id, name: people.name });
		if (!person) throw new Error("people insert returned nothing");
		await publish(tx, actor.source);
		return person;
	});
}

/** Change a person; a rename reaches the routers' presence lines, so every site is bumped. */
export async function updatePerson(
	db: Conn,
	id: string,
	input: Partial<PersonInput>,
	actor: Actor,
): Promise<void> {
	requireAdmin(actor);
	const values =
		input.name === undefined
			? input
			: { ...input, name: personName(input.name) };
	await db.transaction(async (tx) => {
		await loadPerson(tx, id);
		await refuseTakenPerson(tx, id, values);
		await tx.update(people).set(values).where(eq(people.id, id));
		await bumpSites(tx, "all", actor.source);
	});
}

/** Remove a person; their devices become unowned. */
export async function deletePerson(
	db: Conn,
	id: string,
	actor: Actor,
): Promise<void> {
	requireAdmin(actor);
	await db.transaction(async (tx) => {
		await loadPerson(tx, id);
		await tx.delete(people).where(eq(people.id, id));
		await bumpSites(tx, "all", actor.source);
	});
}

/** personForUser inside a transaction. */
export async function personIn(
	tx: Tx,
	sub: string,
	displayName: string,
): Promise<PersonRef> {
	const bySub = async () =>
		(
			await tx
				.select({ id: people.id, name: people.name })
				.from(people)
				.where(eq(people.authSub, sub))
		)[0];
	const found = await bySub();
	if (found) return found;
	const base = displayName.trim().slice(0, 60) || sub.slice(0, 60);
	for (let n = 1; n <= 100; n++) {
		const name = n === 1 ? base : `${base}-${n}`;
		const [person] = await tx
			.insert(people)
			.values({ name, authSub: sub })
			.onConflictDoNothing()
			.returning({ id: people.id, name: people.name });
		if (person) return person;
		const raced = await bySub();
		if (raced) return raced;
	}
	throw new ApiError(409, "conflict", `no free person name for ${base}`);
}

/**
 * The person signed in as `sub`, created on first use with `displayName`, or
 * that name with a number when another person has it. An admin links an
 * existing person to an account by setting its `authSub`.
 */
export async function personForUser(
	db: Conn,
	sub: string,
	displayName: string,
): Promise<PersonRef> {
	return db.transaction((tx) => personIn(tx, sub, displayName));
}

// ------------------------------------------------------- self-service

/**
 * Become the owner of an unowned device with no role or the person's own
 * role (edit.claim-unowned). The caller finds the device from the request's
 * address (findDeviceByIp), never from the client's input.
 */
export async function claim(
	db: Conn,
	user: RegistryUser,
	deviceId: string,
	source: string | null,
): Promise<void> {
	const own = roleOf(user);
	if (own === null) forbid("only a member may claim a device");
	await db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		if (device.ownerId !== null)
			throw new ApiError(409, "conflict", "this device already has an owner");
		if (device.role !== null && device.role !== own)
			forbid("this device has a role you cannot give; ask an admin");
		const by = user.sub ?? user.username;
		const person = await personIn(tx, by, user.username);
		await tx
			.update(knownDevices)
			.set({ ownerId: person.id, updatedAt: sql`now()`, updatedBy: by })
			.where(eq(knownDevices.id, deviceId));
		await bumpSites(tx, "all", source);
	});
}

/**
 * On the device they are using, at any site, a person sets their own role or
 * guest, and becomes its owner if it had none (edit.own-role-self-service).
 * The role has no end date, so the device's open request for that same role
 * has nothing left to give and is cancelled. The caller finds the device
 * from the request's address.
 */
export async function setOwnRole(
	db: Conn,
	user: RegistryUser,
	deviceId: string,
	role: Role | null,
	source: string | null,
): Promise<{ changed: boolean }> {
	if (!mayAssignOwn(user, role))
		forbid("you may give this device only your own role, or make it a guest");
	const by = user.sub ?? user.username;
	const changed = await db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		const owner =
			device.ownerId === null
				? { ownerId: (await personIn(tx, by, user.username)).id }
				: {};
		const roleChanged = await applyRole(
			tx,
			device,
			role,
			{ by, admin: false, personId: null, source },
			owner,
		);
		if (
			role !== null &&
			(await cancelOpenRequests(
				tx,
				[deviceId],
				`${user.username} gave the device ${role} with no end date`,
				role,
			)) > 0
		)
			await publish(tx, source);
		return roleChanged;
	});
	if (changed) wifiMetrics().roleChanges.inc();
	return { changed };
}

/**
 * The device at `ip`: the site whose main LAN holds the address, then the
 * newest sighting of that address there. Null off every main LAN.
 */
export async function findDeviceByIp(
	db: Conn,
	ip: string,
): Promise<ThisDeviceView | null> {
	if (parseIpv4(ip) === null) return null;
	const [site] = await db
		.select({ id: sites.id })
		.from(sites)
		.where(sql`${sites.lanCidr} >>= ${ip}::inet`)
		.orderBy(sql`masklen(${sites.lanCidr}) desc`)
		.limit(1);
	if (!site) return null;
	const [seen] = await db
		.select({ mac: sightings.mac, deviceId: deviceMacs.deviceId })
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.where(and(eq(sightings.site, site.id), sql`${sightings.ip} = ${ip}::inet`))
		.orderBy(desc(sightings.lastSeenAt))
		.limit(1);
	if (!seen) return null;
	const [device] = await listKnownDevices(db, { ids: [seen.deviceId] });
	return device ? { device, mac: seen.mac, site: site.id, ip } : null;
}

// ------------------------------------------------------------ merges

/** What survives a merge: one of the two names and owners, and for an admin any role. */
export interface MergeChoice {
	name: string | null;
	ownerId: string | null;
	/** Admins only; when absent the target's role stays. A non-admin's merge ignores it (merge.no-role-gain). */
	role?: Role | null;
}

/**
 * Merge `sourceId` into `targetId`: the source's MACs, with their sightings,
 * reservations and counts, move to the target, and the source is deleted, so
 * each presence site drops its tracker (merge.keeps-history,
 * presence.follows-merge). Only ever called on a person's confirmation
 * (merge.never-automatic).
 */
export async function merge(
	db: Conn,
	sourceId: string,
	targetId: string,
	choice: MergeChoice,
	actor: Actor,
): Promise<{ deviceId: string }> {
	if (sourceId === targetId)
		throw new ApiError(422, "invalid", "a device cannot merge into itself");
	return db.transaction(async (tx) => {
		const source = await loadDevice(tx, sourceId);
		const target = await loadDevice(tx, targetId);
		if (
			!actor.admin &&
			(actor.personId === null ||
				source.ownerId !== actor.personId ||
				target.ownerId !== actor.personId)
		)
			forbid("you may merge only devices you own");
		if (choice.name !== source.name && choice.name !== target.name)
			throw new ApiError(422, "invalid", "the name is one of the two devices'");
		if (choice.ownerId !== source.ownerId && choice.ownerId !== target.ownerId)
			throw new ApiError(
				422,
				"invalid",
				"the owner is one of the two devices'",
			);
		const role = actor.admin
			? choice.role === undefined
				? target.role
				: choice.role
			: source.role === target.role
				? target.role
				: null;
		const newer =
			(source.lastSeenAt?.getTime() ?? 0) > (target.lastSeenAt?.getTime() ?? 0)
				? source
				: target;
		// The target's temporary role survives only when its role does and the
		// source does not hold that role for good; any other outcome is a hand
		// change (role.hand-change-cancels-end).
		const temporary =
			role === target.role &&
			!(source.role === role && source.roleEndsAt === null)
				? { roleEndsAt: target.roleEndsAt, roleFallback: target.roleFallback }
				: { roleEndsAt: null, roleFallback: null };
		await moveOpenRequest(tx, sourceId, targetId);
		await tx
			.update(knownDevices)
			.set({ name: null, tailnetNodeId: null })
			.where(eq(knownDevices.id, sourceId));
		await tx
			.update(deviceMacs)
			.set({ deviceId: targetId })
			.where(eq(deviceMacs.deviceId, sourceId));
		await tx
			.update(syncConflicts)
			.set({ deviceId: targetId })
			.where(eq(syncConflicts.deviceId, sourceId));
		await tx.delete(knownDevices).where(eq(knownDevices.id, sourceId));
		await tx
			.update(knownDevices)
			.set({
				name: choice.name,
				ownerId: choice.ownerId,
				role,
				...temporary,
				tailnetNodeId: target.tailnetNodeId ?? source.tailnetNodeId,
				lastSite: newer.lastSite,
				lastSeenAt: newer.lastSeenAt,
				...touched(actor),
			})
			.where(eq(knownDevices.id, targetId));
		if (choice.name !== null) await reserveSighted(tx, targetId);
		await bumpSites(tx, "all", actor.source);
		return { deviceId: targetId };
	});
}

/** Hostnames that say nothing about which device sent them; never merge evidence. */
export const GENERIC_HOSTNAMES: readonly string[] = [
	"",
	"*",
	"localhost",
	"iphone",
	"ipad",
	"android",
	"espressif",
	"generic",
	"wlan0",
	"network-device",
];
export const GENERIC_HOSTNAME_PREFIXES: readonly string[] = [
	"android-",
	"galaxy-",
	"esp-",
];

export function isGenericHostname(hostname: string | null): boolean {
	const h = (hostname ?? "").trim().toLowerCase();
	return (
		GENERIC_HOSTNAMES.includes(h) ||
		GENERIC_HOSTNAME_PREFIXES.some((prefix) => h.startsWith(prefix))
	);
}

async function suggestIn(
	tx: Tx,
	deviceId: string,
	models: ModelEvidence,
): Promise<number> {
	const [device] = await tx
		.select({ name: knownDevices.name })
		.from(knownDevices)
		.where(eq(knownDevices.id, deviceId));
	if (!device || device.name !== null) return 0;
	const own = await tx
		.select({
			mac: sightings.mac,
			site: sightings.site,
			hostname: sightings.hostname,
			at: sightings.lastSeenAt,
		})
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.where(eq(deviceMacs.deviceId, deviceId));
	const evidence = new Map<string, string[]>();
	const add = (target: string, text: string) => {
		if (target === deviceId) return;
		const list = evidence.get(target) ?? [];
		if (!list.includes(text)) list.push(text);
		evidence.set(target, list);
	};

	// The same announced hostname, on any other device.
	const announced = new Map<string, string>();
	for (const s of own)
		if (s.hostname !== null && !isGenericHostname(s.hostname))
			announced.set(s.hostname.toLowerCase(), s.hostname);
	if (announced.size > 0) {
		const lower = sql<string>`lower(${sightings.hostname})`;
		const same = await tx
			.selectDistinct({ id: knownDevices.id, hostname: lower })
			.from(sightings)
			.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
			.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
			.where(
				and(
					inArray(lower, [...announced.keys()]),
					ne(knownDevices.id, deviceId),
				),
			);
		for (const row of same)
			add(
				row.id,
				`same hostname "${announced.get(row.hostname) ?? row.hostname}"`,
			);
	}

	// The same Home Assistant model.
	const macs = (await deviceMacsOf(tx, deviceId)).map((r) => r.mac);
	const matches = await models.sameModel(macs);
	if (matches.length > 0) {
		const owners = await tx
			.select({ mac: deviceMacs.mac, id: deviceMacs.deviceId })
			.from(deviceMacs)
			.where(
				inArray(
					deviceMacs.mac,
					matches.map((m) => m.mac),
				),
			);
		const byMac = new Map(owners.map((o) => [o.mac, o.id]));
		for (const m of matches) {
			const id = byMac.get(m.mac);
			if (id) add(id, `same model "${m.model}" in Home Assistant`);
		}
	}

	// An owned device that stopped being seen at this site when this one appeared.
	const firstAt = new Map<string, Date>();
	for (const s of own) {
		const prev = firstAt.get(s.site);
		if (!prev || s.at < prev) firstAt.set(s.site, s.at);
	}
	for (const [site, at] of firstAt) {
		const gone = await tx
			.select({
				id: knownDevices.id,
				lastSeenAt: knownDevices.lastSeenAt,
				owner: people.name,
			})
			.from(knownDevices)
			.innerJoin(people, eq(people.id, knownDevices.ownerId))
			.where(
				and(
					eq(knownDevices.lastSite, site),
					ne(knownDevices.id, deviceId),
					sql`${knownDevices.lastSeenAt} < ${at.toISOString()}::timestamptz`,
					sql`${knownDevices.lastSeenAt} >= ${new Date(at.getTime() - DISAPPEARED_MS).toISOString()}::timestamptz`,
				),
			);
		for (const g of gone) {
			const minutes = Math.round(
				(at.getTime() - (g.lastSeenAt?.getTime() ?? at.getTime())) / MINUTE_MS,
			);
			add(
				g.id,
				`${g.owner}'s device stopped being seen here ${minutes} min before this one appeared`,
			);
		}
	}

	let count = 0;
	for (const [targetId, texts] of evidence) {
		const upserted = await tx
			.insert(mergeSuggestions)
			.values({ deviceId, targetId, evidence: texts })
			.onConflictDoUpdate({
				target: [mergeSuggestions.deviceId, mergeSuggestions.targetId],
				set: { evidence: sql`excluded.evidence`, at: sql`now()` },
				setWhere: isNull(mergeSuggestions.dismissedAt),
			})
			.returning({ targetId: mergeSuggestions.targetId });
		count += upserted.length;
	}
	return count;
}

/**
 * Suggest merging the unnamed `deviceId` into `targetId` on one piece of
 * evidence, kept beside any it already has; a dismissed suggestion stays
 * dismissed (merge.never-automatic).
 */
export async function suggestMerge(
	tx: Tx,
	deviceId: string,
	targetId: string,
	evidence: string,
): Promise<void> {
	await tx
		.insert(mergeSuggestions)
		.values({ deviceId, targetId, evidence: [evidence] })
		.onConflictDoUpdate({
			target: [mergeSuggestions.deviceId, mergeSuggestions.targetId],
			set: {
				evidence: sql`case when ${evidence}::text = any(${mergeSuggestions.evidence}) then ${mergeSuggestions.evidence} else array_append(${mergeSuggestions.evidence}, ${evidence}::text) end`,
				at: sql`now()`,
			},
			setWhere: isNull(mergeSuggestions.dismissedAt),
		});
}

/**
 * Suggest merges for an unnamed device from the evidence (merge.suggest):
 * the same announced hostname as another device, the same Home Assistant
 * model, or an owned device that stopped being seen at the same site within
 * 15 minutes before this one first appeared. A dismissed suggestion stays
 * dismissed. Returns how many suggestions were written.
 */
export async function suggestMerges(
	db: Conn,
	deviceId: string,
	models: ModelEvidence = noModelEvidence,
): Promise<number> {
	return db.transaction(async (tx) => {
		const count = await suggestIn(tx, deviceId, models);
		if (count > 0) await publish(tx, null);
		return count;
	});
}

/** Hide a suggestion for good: an admin, or the owner of either device. */
export async function dismissSuggestion(
	db: Conn,
	deviceId: string,
	targetId: string,
	actor: Actor,
): Promise<void> {
	await db.transaction(async (tx) => {
		const device = await loadDevice(tx, deviceId);
		const target = await loadDevice(tx, targetId);
		if (
			!actor.admin &&
			(actor.personId === null ||
				(device.ownerId !== actor.personId &&
					target.ownerId !== actor.personId))
		)
			forbid("you may dismiss only suggestions about your own devices");
		await tx
			.update(mergeSuggestions)
			.set({ dismissedAt: sql`now()` })
			.where(
				and(
					eq(mergeSuggestions.deviceId, deviceId),
					eq(mergeSuggestions.targetId, targetId),
				),
			);
		await publish(tx, actor.source);
	});
}

// ---------------------------------------------------------- retention

/**
 * Delete devices with no name, owner, role or reservation that were last
 * seen over 30 days before `now` (retention.unnamed-30-days); curated devices
 * stay until a person deletes them (retention.keep-curated). Returns how many.
 */
export async function expireUnnamed(
	db: Conn,
	now: Date = new Date(),
): Promise<number> {
	const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();
	return db.transaction(async (tx) => {
		const expired = await tx
			.select({ id: knownDevices.id })
			.from(knownDevices)
			.where(
				and(
					isNull(knownDevices.name),
					isNull(knownDevices.ownerId),
					isNull(knownDevices.role),
					sql`coalesce(${knownDevices.lastSeenAt}, ${knownDevices.createdAt}) < ${cutoff}::timestamptz`,
					sql`not exists (select 1 from ${siteReservations}
						join ${deviceMacs} on ${deviceMacs.mac} = ${siteReservations.mac}
						where ${deviceMacs.deviceId} = ${knownDevices.id})`,
				),
			)
			.for("update", { skipLocked: true });
		if (expired.length === 0) return 0;
		const ids = expired.map((d) => d.id);
		await cancelOpenRequests(tx, ids, "the device was deleted");
		const removed = await tx
			.delete(knownDevices)
			.where(inArray(knownDevices.id, ids))
			.returning({ id: knownDevices.id });
		if (removed.length > 0) await publish(tx, null);
		return removed.length;
	});
}

// ------------------------------------------- counts and conflicts

/** One unsampled log-mode count from a router report (role.log-would-block). */
export interface WouldBlockCount {
	mac: string;
	dst: string;
	/** `<proto>/<port>`, e.g. `tcp/443`. */
	port: string;
	count: number;
}

/** Add a report's counts to each (site, MAC, destination, port) total. */
export async function recordWouldBlock(
	db: Conn,
	siteId: string,
	rows: readonly WouldBlockCount[],
): Promise<void> {
	if (rows.length === 0) return;
	await db.transaction(async (tx) => {
		await loadSite(tx, siteId);
		await tx
			.insert(wouldBlock)
			.values(rows.map((r) => ({ ...r, site: siteId })))
			.onConflictDoUpdate({
				target: [
					wouldBlock.site,
					wouldBlock.mac,
					wouldBlock.dst,
					wouldBlock.port,
				],
				set: {
					count: sql`${wouldBlock.count} + excluded.count`,
					lastAt: sql`now()`,
				},
			});
		await publish(tx, null);
	});
}

export interface NewConflict {
	kind: ConflictKind;
	deviceId?: string | null;
	routerValue?: unknown;
	registryValue?: unknown;
}

/** A router edit the registry overwrote or refused, with both versions (sync.registry-wins-ties, sync.reject-clash). */
export async function recordConflict(
	db: Conn,
	siteId: string,
	conflict: NewConflict,
): Promise<string> {
	return db.transaction(async (tx) => {
		await loadSite(tx, siteId);
		const [row] = await tx
			.insert(syncConflicts)
			.values({
				site: siteId,
				deviceId: conflict.deviceId ?? null,
				kind: conflict.kind,
				routerValue: conflict.routerValue ?? null,
				registryValue: conflict.registryValue ?? null,
			})
			.returning({ id: syncConflicts.id });
		if (!row) throw new Error("sync_conflicts insert returned nothing");
		await publish(tx, null);
		return row.id;
	});
}

export async function dismissConflict(
	db: Conn,
	id: string,
	actor: Actor,
): Promise<void> {
	requireAdmin(actor);
	if (!UUID.test(id)) notFound("no such conflict");
	await db.transaction(async (tx) => {
		const done = await tx
			.update(syncConflicts)
			.set({ dismissedAt: sql`now()` })
			.where(eq(syncConflicts.id, id))
			.returning({ id: syncConflicts.id });
		if (done.length === 0) notFound("no such conflict");
		await publish(tx, actor.source);
	});
}

// ------------------------------------------------------- read models

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d === null ? null : d.toISOString());
const jsonText = (v: unknown) =>
	v === null || v === undefined ? null : JSON.stringify(v);

export interface DeviceFilter {
	/** Only these devices. */
	ids?: readonly string[];
	/** Only devices this person owns. */
	ownerId?: string;
}

/**
 * Known devices with their MACs, sightings, reservations, owner,
 * would-block counts and port checks, and whether the tailnet push last
 * found their linked node missing; most recently seen first, never-seen
 * last.
 */
export async function listKnownDevices(
	db: Conn,
	filter: DeviceFilter = {},
): Promise<KnownDeviceView[]> {
	const ids = filter.ids?.filter((id) => UUID.test(id));
	if (ids !== undefined && ids.length === 0) return [];
	if (filter.ownerId !== undefined && !UUID.test(filter.ownerId)) return [];
	const rows = await db
		.select({
			device: knownDevices,
			ownerName: people.name,
		})
		.from(knownDevices)
		.leftJoin(people, eq(people.id, knownDevices.ownerId))
		.where(
			and(
				ids === undefined ? undefined : inArray(knownDevices.id, ids),
				filter.ownerId === undefined
					? undefined
					: eq(knownDevices.ownerId, filter.ownerId),
			),
		)
		.orderBy(
			sql`${knownDevices.lastSeenAt} desc nulls last`,
			asc(knownDevices.name),
			asc(knownDevices.id),
		);
	if (rows.length === 0) return [];
	const deviceIds = rows.map((r) => r.device.id);
	const inDevices = inArray(deviceMacs.deviceId, deviceIds);
	const macRows = await db
		.select()
		.from(deviceMacs)
		.where(inDevices)
		.orderBy(asc(deviceMacs.mac));
	const seenRows = await db
		.select({
			deviceId: deviceMacs.deviceId,
			mac: sightings.mac,
			site: sightings.site,
			ip: hostOf(sightings.ip),
			hostname: sightings.hostname,
			lastSeenAt: sightings.lastSeenAt,
		})
		.from(sightings)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, sightings.mac))
		.where(inDevices)
		.orderBy(desc(sightings.lastSeenAt), asc(sightings.mac));
	const reservedRows = await db
		.select({
			deviceId: deviceMacs.deviceId,
			mac: siteReservations.mac,
			site: siteReservations.site,
			ip: sql<string | null>`host(${siteReservations.ip})`,
			source: siteReservations.source,
		})
		.from(siteReservations)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, siteReservations.mac))
		.where(inDevices)
		.orderBy(asc(siteReservations.site), asc(siteReservations.mac));
	const blockRows = await db
		.select({
			deviceId: deviceMacs.deviceId,
			site: wouldBlock.site,
			mac: wouldBlock.mac,
			dst: sql<string>`host(${wouldBlock.dst})`,
			port: wouldBlock.port,
			count: wouldBlock.count,
			lastAt: wouldBlock.lastAt,
		})
		.from(wouldBlock)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, wouldBlock.mac))
		.where(inDevices)
		.orderBy(desc(wouldBlock.count), asc(wouldBlock.dst), asc(wouldBlock.port));
	const checkRows = await db
		.select({
			deviceId: deviceMacs.deviceId,
			mac: portChecks.mac,
			site: portChecks.site,
			ip: sql<string>`host(${portChecks.ip})`,
			checkedAt: portChecks.checkedAt,
		})
		.from(portChecks)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, portChecks.mac))
		.where(inDevices)
		.orderBy(desc(portChecks.checkedAt), asc(portChecks.mac));
	const portRows = await db
		.select({
			mac: openPorts.mac,
			port: openPorts.port,
			scheme: openPorts.scheme,
			title: openPorts.title,
		})
		.from(openPorts)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, openPorts.mac))
		.where(inDevices)
		.orderBy(asc(openPorts.mac), asc(openPorts.port));
	const openRows = await db
		.select({
			deviceId: roleRequests.deviceId,
			id: roleRequests.id,
			role: roleRequests.role,
			endsAt: roleRequests.endsAt,
			askedAt: roleRequests.askedAt,
		})
		.from(roleRequests)
		.where(
			and(
				inArray(roleRequests.deviceId, deviceIds),
				eq(roleRequests.status, "open"),
			),
		);
	const openRequestOf = new Map(
		openRows.map((r) => [
			r.deviceId,
			{
				id: r.id,
				role: r.role,
				endsAt: isoOrNull(r.endsAt),
				askedAt: iso(r.askedAt),
			},
		]),
	);
	const [tailnet] = await db
		.select({ missing: tailnetSync.missingNodeIds })
		.from(tailnetSync)
		.where(eq(tailnetSync.id, 1));
	const missingNodes = new Set(tailnet?.missing ?? []);

	const group = <T extends { deviceId: string }>(list: T[]) => {
		const map = new Map<string, T[]>();
		for (const item of list) {
			const bucket = map.get(item.deviceId) ?? [];
			bucket.push(item);
			map.set(item.deviceId, bucket);
		}
		return (id: string) => map.get(id) ?? [];
	};
	const macsOf = group(macRows);
	const seenOf = group(seenRows);
	const reservedOf = group(reservedRows);
	const blocksOf = group(blockRows);
	const checksOf = group(checkRows);
	const openByMac = new Map<string, typeof portRows>();
	for (const row of portRows) {
		const bucket = openByMac.get(row.mac) ?? [];
		bucket.push(row);
		openByMac.set(row.mac, bucket);
	}

	return rows.map(({ device: d, ownerName }) => ({
		id: d.id,
		name: d.name,
		role: d.role,
		owner:
			d.ownerId === null || ownerName === null
				? null
				: { id: d.ownerId, name: ownerName },
		tailnetNodeId: d.tailnetNodeId,
		tailnetMissing:
			d.tailnetNodeId !== null && missingNodes.has(d.tailnetNodeId),
		lastSite: d.lastSite,
		lastSeenAt: isoOrNull(d.lastSeenAt),
		createdAt: iso(d.createdAt),
		updatedAt: iso(d.updatedAt),
		updatedBy: d.updatedBy,
		macs: macsOf(d.id).map((m) => ({ mac: m.mac, extender: m.extender })),
		sightings: seenOf(d.id).map((s) => ({
			mac: s.mac,
			site: s.site,
			ip: s.ip,
			hostname: s.hostname,
			lastSeenAt: iso(s.lastSeenAt),
		})),
		reservations: reservedOf(d.id).map((r) => ({
			mac: r.mac,
			site: r.site,
			ip: r.ip,
			source: r.source,
		})),
		wouldBlock: blocksOf(d.id).map((w) => ({
			site: w.site,
			mac: w.mac,
			dst: w.dst,
			port: w.port,
			count: w.count,
			lastAt: iso(w.lastAt),
		})),
		ports: checksOf(d.id).map((c) => ({
			mac: c.mac,
			site: c.site,
			ip: c.ip,
			checkedAt: iso(c.checkedAt),
			open: (openByMac.get(c.mac) ?? []).map((p) => ({
				port: p.port,
				scheme: p.scheme,
				title: p.title,
			})),
		})),
		roleEndsAt: isoOrNull(d.roleEndsAt),
		roleFallback: d.roleFallback,
		openRequest: openRequestOf.get(d.id) ?? null,
	}));
}

/**
 * A few fields of each of these devices, for request cards, their emails and
 * lists. The label is the name; an unnamed device's is its first MAC and the
 * hostname its newest sighting announced, as the admin device list shows it:
 * `aa:00:00:00:00:07 ("newbie-tablet")`.
 */
export async function deviceSummaries(
	db: Conn,
	ids: readonly string[],
): Promise<Map<string, DeviceSummary>> {
	const valid = ids.filter((id) => UUID.test(id));
	if (valid.length === 0) return new Map();
	const rows = await db
		.select({
			device: knownDevices,
			ownerName: people.name,
			firstMac: sql<
				string | null
			>`(select ${deviceMacs.mac}::text from ${deviceMacs} where ${deviceMacs.deviceId} = ${knownDevices.id} order by ${deviceMacs.mac} limit 1)`,
			hostname: sql<
				string | null
			>`(select ${sightings.hostname} from ${sightings}
				join ${deviceMacs} on ${deviceMacs.mac} = ${sightings.mac}
				where ${deviceMacs.deviceId} = ${knownDevices.id} and ${sightings.hostname} is not null
				order by ${sightings.lastSeenAt} desc, ${sightings.mac} limit 1)`,
		})
		.from(knownDevices)
		.leftJoin(people, eq(people.id, knownDevices.ownerId))
		.where(inArray(knownDevices.id, valid));
	return new Map(
		rows.map(({ device: d, ownerName, firstMac, hostname }) => [
			d.id,
			{
				id: d.id,
				name: d.name,
				label:
					d.name ??
					`${firstMac ?? d.id.slice(0, 8)}${hostname ? ` ("${hostname}")` : ""}`,
				role: d.role,
				roleEndsAt: isoOrNull(d.roleEndsAt),
				roleFallback: d.roleFallback,
				lastSite: d.lastSite,
				lastSeenAt: isoOrNull(d.lastSeenAt),
				ownerName,
			},
		]),
	);
}

/** Every household person with how many devices they own, by name. */
export async function listPeople(db: Conn): Promise<PersonView[]> {
	const rows = await db
		.select({
			id: people.id,
			name: people.name,
			authSub: people.authSub,
			haPersonSofia: people.haPersonSofia,
			haPersonLondon: people.haPersonLondon,
			devices: sql<number>`count(${knownDevices.id})::int`,
		})
		.from(people)
		.leftJoin(knownDevices, eq(knownDevices.ownerId, people.id))
		.groupBy(people.id)
		.orderBy(asc(people.name));
	return rows;
}

/** Open merge suggestions, newest first, with both devices. */
export async function listSuggestions(
	db: Conn,
): Promise<MergeSuggestionView[]> {
	const rows = await db
		.select()
		.from(mergeSuggestions)
		.where(isNull(mergeSuggestions.dismissedAt))
		.orderBy(desc(mergeSuggestions.at));
	if (rows.length === 0) return [];
	const ids = [...new Set(rows.flatMap((r) => [r.deviceId, r.targetId]))];
	const devices = new Map<string, SuggestionDevice>(
		(await listKnownDevices(db, { ids })).map((d) => [
			d.id,
			{
				id: d.id,
				name: d.name,
				owner: d.owner,
				role: d.role,
				lastSite: d.lastSite,
				lastSeenAt: d.lastSeenAt,
				macs: d.macs.map((m) => m.mac),
			},
		]),
	);
	const views: MergeSuggestionView[] = [];
	for (const r of rows) {
		const device = devices.get(r.deviceId);
		const target = devices.get(r.targetId);
		if (device && target)
			views.push({ device, target, evidence: r.evidence, at: iso(r.at) });
	}
	return views;
}

/** Sync conflicts, newest first; dismissed ones only when asked for. */
export async function listConflicts(
	db: Conn,
	options: { includeDismissed?: boolean } = {},
): Promise<ConflictView[]> {
	const rows = await db
		.select({ conflict: syncConflicts, deviceName: knownDevices.name })
		.from(syncConflicts)
		.leftJoin(knownDevices, eq(knownDevices.id, syncConflicts.deviceId))
		.where(
			options.includeDismissed ? undefined : isNull(syncConflicts.dismissedAt),
		)
		.orderBy(desc(syncConflicts.at));
	return rows.map(({ conflict: c, deviceName }) => ({
		id: c.id,
		site: c.site,
		deviceId: c.deviceId,
		deviceName,
		kind: c.kind,
		routerValue: jsonText(c.routerValue),
		registryValue: jsonText(c.registryValue),
		at: iso(c.at),
		dismissedAt: isoOrNull(c.dismissedAt),
	}));
}

/** Every site with its sync status (sync.site-status), by id. */
export async function listSites(
	db: Conn,
	now: Date = new Date(),
): Promise<SiteView[]> {
	const rows = await db.select().from(sites).orderBy(asc(sites.id));
	return rows.map((s) => ({
		id: s.id,
		lanCidr: s.lanCidr,
		manage: s.manage,
		mode: s.mode,
		version: s.version,
		lastSyncAt: isoOrNull(s.lastSyncAt),
		stale:
			s.lastSyncAt === null ||
			now.getTime() - s.lastSyncAt.getTime() > SITE_STALE_MS,
		poolStart: s.poolStart,
		poolEnd: s.poolEnd,
		haSite: s.haSite,
	}));
}
