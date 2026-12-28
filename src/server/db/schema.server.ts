/**
 * The app's Drizzle schema: the identity tables from @viktorbarzin/auth plus
 * this app's own. The Device registry tables (specs/001-device-registry/
 * data-model.md) sit beside the London tables (devices, device_roles,
 * device_names, sync_state), which stay until nothing reads them.
 * `bun run db:generate` writes migrations to drizzle/.
 * Migrations are additive (expand, then contract in a later release), so the
 * previous image stays a working rollback.
 */
import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	boolean,
	check,
	cidr,
	foreignKey,
	index,
	inet,
	integer,
	jsonb,
	macaddr,
	pgEnum,
	pgTable,
	primaryKey,
	smallint,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

import { NETWORK_KINDS } from "#/lib/access";
import { WEB_SCHEMES } from "#/lib/ports";
import { ROLES } from "#/lib/roles";

export * from "@viktorbarzin/auth/schema";

/** Every device the London router has leased an address to. Never deleted: an absent device is offline. */
export const devices = pgTable(
	"devices",
	{
		/** Lowercase, colon form: `aa:bb:cc:00:11:22`. */
		mac: text("mac").primaryKey(),
		ip: text("ip").notNull(),
		hostname: text("hostname"),
		firstSeen: timestamp("first_seen", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		lastSeen: timestamp("last_seen", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [index("devices_ip_idx").on(table.ip, table.lastSeen)],
);

export const deviceRole = pgEnum("device_role", ROLES);

/** A device's role. No row: the device is a guest. */
export const deviceRoles = pgTable("device_roles", {
	mac: text("mac").primaryKey(),
	role: deviceRole("role").notNull(),
	/** The OIDC `sub` of the person who set it. */
	setBy: text("set_by").notNull(),
	setAt: timestamp("set_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
});

/**
 * A device's name (`<name>.viktorbarzin.lan`) and, optionally, the address
 * the router always gives it. No row: the device keeps the hostname it sends.
 */
export const deviceNames = pgTable(
	"device_names",
	{
		mac: text("mac").primaryKey(),
		/** One lowercase DNS label (#/lib/names). */
		name: text("name").notNull(),
		/** A 192.168.8.0/24 address, or null for any free one. */
		fixedIp: text("fixed_ip"),
		/** The OIDC `sub` of the person who set it. */
		setBy: text("set_by").notNull(),
		setAt: timestamp("set_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("device_names_name_idx").on(table.name),
		uniqueIndex("device_names_fixed_ip_idx").on(table.fixedIp),
	],
);

/** One row (id 1): the role list's version and what the router last told us. */
export const syncState = pgTable(
	"sync_state",
	{
		id: smallint("id").primaryKey().default(1),
		/** The router list's version: bumped by every role or name write, in the same transaction. */
		rolesVersion: bigint("roles_version", { mode: "number" })
			.default(0)
			.notNull(),
		/** SHA-256 hex of the last lease table the router sent. */
		leasesHash: text("leases_hash").default("").notNull(),
		lastRouterPoll: timestamp("last_router_poll", {
			withTimezone: true,
			mode: "date",
		}),
	},
	(table) => [check("sync_state_one_row", sql`${table.id} = 1`)],
);

// Device registry (specs/001-device-registry/data-model.md).

const at = (name: string) =>
	timestamp(name, { withTimezone: true, mode: "date" });

/** observe: sightings and presence only; manage: the registry writes reservations and role rules (site.observe-only). */
export const siteManage = pgEnum("site_manage", ["observe", "manage"]);
/** log: count would-block connections; enforce: reject them (role.site-mode). */
export const siteMode = pgEnum("site_mode", ["log", "enforce"]);
/** Where a Site reservation was last edited. */
export const reservationSource = pgEnum("reservation_source", [
	"registry",
	"router",
]);
export const conflictKind = pgEnum("conflict_kind", [
	"overwritten",
	"refused",
	"mass_delete",
	"dhcp_test_failed",
]);

/** One Site: sofia, london, valchedrym, mladost3. */
export const sites = pgTable("sites", {
	id: text("id").primaryKey(),
	/** The main LAN; sightings and reservations outside it are ignored. */
	lanCidr: cidr("lan_cidr").notNull(),
	manage: siteManage("manage").default("observe").notNull(),
	mode: siteMode("mode").default("log").notNull(),
	/** Bumped, with a NOTIFY in the same transaction, by any change this site's router must apply. */
	version: bigint("version", { mode: "number" }).default(0).notNull(),
	lastSyncAt: at("last_sync_at"),
	/** The router's reservation set at the last sync (research R3). */
	lastRouterSet: jsonb("last_router_set"),
	/** The DHCP pool the agent reports (reservation.outside-pool). */
	poolStart: inet("pool_start"),
	poolEnd: inet("pool_end"),
	/** The site runs presence for its Home Assistant. */
	haSite: boolean("ha_site").default(false).notNull(),
	/**
	 * The cluster reaches this site's main LAN, so the registry checks its
	 * devices' open ports (ports.check-every-6h). Off for a new site until
	 * its reach from the cluster is confirmed.
	 */
	checkPorts: boolean("check_ports").default(false).notNull(),
});

/** A household person who can own devices (owner.people-list). */
export const people = pgTable("people", {
	id: uuid("id").primaryKey().defaultRandom(),
	name: text("name").notNull().unique(),
	/** The Authentik `sub`, if the person signs in. */
	authSub: text("auth_sub").unique(),
	haPersonSofia: text("ha_person_sofia"),
	haPersonLondon: text("ha_person_london"),
});

/** One physical device across every site (device.one-record-many-macs). */
export const knownDevices = pgTable(
	"known_devices",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		/** One lowercase DNS label (#/lib/names isValidName); null: unnamed. */
		name: text("name").unique(),
		ownerId: uuid("owner_id").references(() => people.id, {
			onDelete: "set null",
		}),
		/** Null: a guest at every site. */
		role: deviceRole("role"),
		/** The Headscale node id (device.tailnet-link). */
		tailnetNodeId: bigint("tailnet_node_id", { mode: "number" }).unique(),
		/** The site and time of the most recent sighting of any of its MACs (device.last-seen-site). */
		lastSite: text("last_site").references(() => sites.id),
		lastSeenAt: at("last_seen_at"),
		createdAt: at("created_at").defaultNow().notNull(),
		updatedAt: at("updated_at").defaultNow().notNull(),
		/** The OIDC `sub` of whoever changed it last, or `migration`. */
		updatedBy: text("updated_by"),
		/** A temporary role's end; set only by an approval with an end date (role.end-date). */
		roleEndsAt: at("role_ends_at"),
		/**
		 * The role at approval time, or that role's own fallback when it was
		 * temporary; set back at roleEndsAt. Null with roleEndsAt set means
		 * guest. Every other role write clears both
		 * (role.hand-change-cancels-end).
		 */
		roleFallback: deviceRole("role_fallback"),
	},
	(table) => [
		check(
			"known_devices_fallback_needs_end",
			sql`${table.roleFallback} is null or ${table.roleEndsAt} is not null`,
		),
		index("known_devices_role_ends_at_idx")
			.on(table.roleEndsAt)
			.where(sql`${table.roleEndsAt} is not null`),
	],
);

/** A MAC belongs to exactly one Known device. */
export const deviceMacs = pgTable(
	"device_macs",
	{
		mac: macaddr("mac").primaryKey(),
		deviceId: uuid("device_id")
			.notNull()
			.references(() => knownDevices.id, { onDelete: "cascade" }),
		/** The MAC-rewriting extender that made it (device.extender-mac). */
		extender: text("extender"),
	},
	(table) => [
		index("device_macs_device_id_idx").on(table.deviceId),
		/** The target of site_reservations' (mac, device_id) key. */
		unique("device_macs_mac_device_id_key").on(table.mac, table.deviceId),
	],
);

/** One MAC at one site (device.sightings). */
export const sightings = pgTable(
	"sightings",
	{
		mac: macaddr("mac")
			.notNull()
			.references(() => deviceMacs.mac, { onDelete: "cascade" }),
		site: text("site")
			.notNull()
			.references(() => sites.id),
		ip: inet("ip").notNull(),
		/** What the device announced; null when it sent none. */
		hostname: text("hostname"),
		lastSeenAt: at("last_seen_at").defaultNow().notNull(),
	},
	(table) => [primaryKey({ columns: [table.mac, table.site] })],
);

/**
 * The fixed address one MAC gets at one site (reservation.one-per-mac-per-site).
 * Each address belongs to at most one Known device: two MACs of one device
 * may share it (one router section with two MACs). Migration 0009 enforces
 * that with an exclusion constraint drizzle cannot express,
 * `site_reservations_site_ip_device_excl`: EXCLUDE USING gist (site WITH =,
 * ip WITH =, device_id WITH <>), checked at commit so a merge can move a
 * device's two MACs on one address.
 */
export const siteReservations = pgTable(
	"site_reservations",
	{
		mac: macaddr("mac")
			.notNull()
			.references(() => deviceMacs.mac, { onDelete: "cascade" }),
		site: text("site")
			.notNull()
			.references(() => sites.id),
		/** Null: pending, no free address yet (reservation.pending-when-full). */
		ip: inet("ip"),
		source: reservationSource("source").notNull(),
		/** The device owning `mac`; follows it through a merge (on update cascade). */
		deviceId: uuid("device_id").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.mac, table.site] }),
		foreignKey({
			name: "site_reservations_mac_device_id_fk",
			columns: [table.mac, table.deviceId],
			foreignColumns: [deviceMacs.mac, deviceMacs.deviceId],
		})
			.onUpdate("cascade")
			.onDelete("cascade"),
	],
);

/** A router edit the registry overwrote or refused, with both versions. */
export const syncConflicts = pgTable(
	"sync_conflicts",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		site: text("site")
			.notNull()
			.references(() => sites.id),
		deviceId: uuid("device_id").references(() => knownDevices.id, {
			onDelete: "set null",
		}),
		kind: conflictKind("kind").notNull(),
		routerValue: jsonb("router_value"),
		registryValue: jsonb("registry_value"),
		at: at("at").defaultNow().notNull(),
		dismissedAt: at("dismissed_at"),
	},
	(table) => [index("sync_conflicts_site_idx").on(table.site, table.at)],
);

/** An unnamed device, its likely match and the evidence; never acted on automatically (merge.never-automatic). */
export const mergeSuggestions = pgTable(
	"merge_suggestions",
	{
		deviceId: uuid("device_id")
			.notNull()
			.references(() => knownDevices.id, { onDelete: "cascade" }),
		targetId: uuid("target_id")
			.notNull()
			.references(() => knownDevices.id, { onDelete: "cascade" }),
		evidence: text("evidence").array().notNull(),
		at: at("at").defaultNow().notNull(),
		dismissedAt: at("dismissed_at"),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.targetId] }),
		check(
			"merge_suggestions_distinct",
			sql`${table.deviceId} <> ${table.targetId}`,
		),
	],
);

/** Unsampled log-mode counts per site, MAC, destination and port (role.log-would-block). */
export const wouldBlock = pgTable(
	"would_block",
	{
		site: text("site")
			.notNull()
			.references(() => sites.id),
		/** No foreign key: a count may arrive for a MAC the registry has not sighted yet. */
		mac: macaddr("mac").notNull(),
		dst: inet("dst").notNull(),
		/** `<proto>/<port>`, e.g. `tcp/443`. */
		port: text("port").notNull(),
		count: bigint("count", { mode: "number" }).default(0).notNull(),
		lastAt: at("last_at").defaultNow().notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.site, table.mac, table.dst, table.port],
		}),
	],
);

/** Names the registry never gives out, next to the live Technitium check (name.unique). */
export const reservedNames = pgTable("reserved_names", {
	name: text("name").primaryKey(),
});

/** The last check of one MAC's current address (ports.replace-result). */
export const portChecks = pgTable("port_checks", {
	mac: macaddr("mac")
		.primaryKey()
		.references(() => deviceMacs.mac, { onDelete: "cascade" }),
	site: text("site")
		.notNull()
		.references(() => sites.id),
	ip: inet("ip").notNull(),
	checkedAt: at("checked_at").notNull(),
});

/** Each port the last check found open; a check replaces the MAC's rows (ports.web-title). */
export const openPorts = pgTable(
	"open_ports",
	{
		mac: macaddr("mac")
			.notNull()
			.references(() => portChecks.mac, { onDelete: "cascade" }),
		port: integer("port").notNull(),
		/** The scheme that answered an HTTP request; null: no web page. */
		scheme: text("scheme", { enum: WEB_SCHEMES }),
		/** The page's title, when the answer had one. */
		title: text("title"),
	},
	(table) => [
		primaryKey({ columns: [table.mac, table.port] }),
		check(
			"open_ports_scheme",
			sql`${table.scheme} is null or ${table.scheme} in ('http', 'https')`,
		),
	],
);

/**
 * One row (id 1): the tailnet policy push's state (role.tailnet). The push
 * compares the live policy with the one it builds every minute, so no
 * "dirty" flag is kept; this row is what /metrics and the admin list read.
 */
export const tailnetSync = pgTable(
	"tailnet_sync",
	{
		id: smallint("id").primaryKey().default(1),
		/** SHA-256 hex of the policy text the registry last set. */
		lastPushedSha: text("last_pushed_sha"),
		lastPushedAt: at("last_pushed_at"),
		/** The last pass that left the live policy equal to the one built. */
		lastInSyncAt: at("last_in_sync_at"),
		/** Why the last pass failed (`unauthorized`, `unreachable`, `refused: …`); null after a good pass. */
		lastError: text("last_error"),
		lastErrorAt: at("last_error_at"),
		/** Live policies that were neither the built one nor the last one set: an out-of-band write. */
		driftCount: bigint("drift_count", { mode: "number" }).default(0).notNull(),
		/** Linked node ids Headscale does not list (device.tailnet-link). */
		missingNodeIds: bigint("missing_node_ids", { mode: "number" })
			.array()
			.default(sql`'{}'`)
			.notNull(),
		/** When the registry's own API key expires. */
		apiKeyExpiresAt: at("api_key_expires_at"),
	},
	(table) => [check("tailnet_sync_one_row", sql`${table.id} = 1`)],
);

// Phase 3: role requests and the access map (data-model.md "Phase 3").

export const roleRequestStatus = pgEnum("role_request_status", [
	"open",
	"approved",
	"refused",
	"replaced",
	"cancelled",
]);
export const networkKind = pgEnum("network_kind", NETWORK_KINDS);

/** One Role request: one role for one Known device (request.one-role-one-device). */
export const roleRequests = pgTable(
	"role_requests",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		/** Deleting a device cancels its open request first, then this goes null. */
		deviceId: uuid("device_id").references(() => knownDevices.id, {
			onDelete: "set null",
		}),
		/** The device's name, else its first MAC, when asked: the history after a delete. */
		deviceName: text("device_name").notNull(),
		/** The Authentik `sub`, or the username without one (as actorFor). */
		requesterSub: text("requester_sub").notNull(),
		/** Null for a newcomer until approval records them. */
		requesterPersonId: uuid("requester_person_id").references(() => people.id, {
			onDelete: "set null",
		}),
		requesterName: text("requester_name").notNull(),
		/** Null when only the auth package's placeholder address is known. */
		requesterEmail: text("requester_email"),
		/** Asked before being let in (request.newcomer-admitted). */
		newcomer: boolean("newcomer").default(false).notNull(),
		/** The device's role when asked. */
		fromRole: deviceRole("from_role"),
		role: deviceRole("role").notNull(),
		reason: text("reason"),
		endsAt: at("ends_at"),
		status: roleRequestStatus("status").default("open").notNull(),
		askedAt: at("asked_at").defaultNow().notNull(),
		decidedAt: at("decided_at"),
		/** The admin's username; "system" for merge and delete cancels; the requester for a withdrawal. */
		decidedBy: text("decided_by"),
		approvedRole: deviceRole("approved_role"),
		approvedEndsAt: at("approved_ends_at"),
		/** The admin's note, or why the system cancelled it. */
		note: text("note"),
	},
	(table) => [
		uniqueIndex("role_requests_one_open_idx")
			.on(table.deviceId)
			.where(sql`${table.status} = 'open'`),
		index("role_requests_requester_idx").on(table.requesterSub, table.askedAt),
		index("role_requests_status_idx").on(table.status, table.askedAt),
	],
);

/** The house networks the last good read of the address inventory found (access.networks-from-inventory). */
export const siteNetworks = pgTable("site_networks", {
	phpipamSubnetId: integer("phpipam_subnet_id").primaryKey(),
	/** The phpIPAM section name; null for the tailnet (root section). */
	siteName: text("site_name"),
	cidr: cidr("cidr").notNull(),
	kind: networkKind("kind").notNull(),
	vlan: integer("vlan"),
	description: text("description").default("").notNull(),
	readAt: at("read_at").notNull(),
});

/** One row (id 1): the network read's last outcome. */
export const networkSync = pgTable(
	"network_sync",
	{
		id: smallint("id").primaryKey().default(1),
		lastReadAt: at("last_read_at"),
		lastError: text("last_error"),
		lastErrorAt: at("last_error_at"),
	},
	(table) => [check("network_sync_one_row", sql`${table.id} = 1`)],
);

/**
 * The phpIPAM import trigger's one row (inventory.import-on-change): the
 * fingerprint of what phpipam-import reads from the registry when the
 * registry last started it, so a restarted pod starts no run for a state
 * that was already imported.
 */
export const phpipamImportSync = pgTable(
	"phpipam_import_sync",
	{
		id: smallint("id").primaryKey().default(1),
		/** SHA-256 hex of the names, sightings and reservations last handed to an import. */
		lastFingerprint: text("last_fingerprint"),
		lastStartedAt: at("last_started_at"),
		/** The name of the Job last started. */
		lastJob: text("last_job"),
		lastError: text("last_error"),
		lastErrorAt: at("last_error_at"),
	},
	(table) => [check("phpipam_import_sync_one_row", sql`${table.id} = 1`)],
);

export type SiteRow = typeof sites.$inferSelect;
export type NewSite = typeof sites.$inferInsert;
export type PersonRow = typeof people.$inferSelect;
export type NewPerson = typeof people.$inferInsert;
export type KnownDeviceRow = typeof knownDevices.$inferSelect;
export type NewKnownDevice = typeof knownDevices.$inferInsert;
export type DeviceMacRow = typeof deviceMacs.$inferSelect;
export type NewDeviceMac = typeof deviceMacs.$inferInsert;
export type SightingRow = typeof sightings.$inferSelect;
export type NewSighting = typeof sightings.$inferInsert;
export type SiteReservationRow = typeof siteReservations.$inferSelect;
export type NewSiteReservation = typeof siteReservations.$inferInsert;
export type SyncConflictRow = typeof syncConflicts.$inferSelect;
export type NewSyncConflict = typeof syncConflicts.$inferInsert;
export type MergeSuggestionRow = typeof mergeSuggestions.$inferSelect;
export type NewMergeSuggestion = typeof mergeSuggestions.$inferInsert;
export type WouldBlockRow = typeof wouldBlock.$inferSelect;
export type NewWouldBlock = typeof wouldBlock.$inferInsert;
export type ReservedNameRow = typeof reservedNames.$inferSelect;
export type PortCheckRow = typeof portChecks.$inferSelect;
export type OpenPortRow = typeof openPorts.$inferSelect;
export type SiteManage = (typeof siteManage.enumValues)[number];
export type SiteMode = (typeof siteMode.enumValues)[number];
export type ReservationSource = (typeof reservationSource.enumValues)[number];
export type ConflictKind = (typeof conflictKind.enumValues)[number];
export type RoleRequestRow = typeof roleRequests.$inferSelect;
export type NewRoleRequest = typeof roleRequests.$inferInsert;
export type SiteNetworkRow = typeof siteNetworks.$inferSelect;
export type NetworkSyncRow = typeof networkSync.$inferSelect;
