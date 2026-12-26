-- The Device registry's first rows (specs/001-device-registry, data-model.md,
-- "Migration from London tables"; spec migrate.london-data). Hand-written.
--
-- Sites in phase 1: London is managed and enforcing, as its router is today;
-- Sofia is observed only. Valchedrym and Mladost 3 come in phase 2. London's
-- version is one past the London list's, so the format-2 agent refetches once.
INSERT INTO "sites" ("id", "lan_cidr", "manage", "mode", "ha_site", "version")
VALUES
	('london', '192.168.8.0/24', 'manage', 'enforce', true,
		COALESCE((SELECT "roles_version" FROM "sync_state" WHERE "id" = 1), 0) + 1),
	('sofia', '192.168.1.0/24', 'observe', 'log', true, 0);
--> statement-breakpoint
-- Names the registry never gives out: names clients look up on their own
-- (wpad, isatap), generic router names, and infra hosts named in
-- viktorbarzin.lan by phpipam-import (STATIC_HOSTS, SITE_ROUTERS) or syslog.
INSERT INTO "reserved_names" ("name")
VALUES
	('wpad'), ('localhost'), ('isatap'), ('router'), ('gateway'),
	('main-router'), ('opnsense'), ('pfsense'), ('openwrt-london'),
	('flint-london'), ('sofia-flint'), ('he-tunnel-server'), ('mx2'),
	('breakglass-phone'), ('idrac'), ('ups');
--> statement-breakpoint
-- One Known device per MAC that the London router leased on its main LAN or
-- that has a role or a name (the format-2 list is roles and names, whether or
-- not the MAC is in devices). A lease outside 192.168.8.0/24 with no role or
-- name is a guest-network device and is not recorded (device.no-guest-network).
--
-- Every name moves unchanged. The registry never adds or removes a site
-- suffix (name.no-site-suffix): a London-only device named projector-london
-- keeps that name, and every consumer that uses it keeps working.
--
-- One statement, so it needs no temporary table: the foreign keys are checked
-- at its end, after every insert in it ran.
WITH "macs" AS (
	SELECT "mac" FROM "devices" WHERE "ip"::inet <<= '192.168.8.0/24'::cidr
	UNION
	SELECT "mac" FROM "device_roles"
	UNION
	SELECT "mac" FROM "device_names"
),
"src" AS MATERIALIZED (
	SELECT
		gen_random_uuid() AS "id",
		"m"."mac"::macaddr AS "mac",
		"n"."name",
		"r"."role",
		"d"."ip"::inet AS "ip",
		"d"."hostname",
		"d"."first_seen",
		"d"."last_seen",
		"n"."fixed_ip"::inet AS "fixed_ip"
	FROM "macs" "m"
	LEFT JOIN "device_names" "n" ON "n"."mac" = "m"."mac"
	LEFT JOIN "device_roles" "r" ON "r"."mac" = "m"."mac"
	LEFT JOIN "devices" "d" ON "d"."mac" = "m"."mac"
		AND "d"."ip"::inet <<= '192.168.8.0/24'::cidr
),
"new_devices" AS (
	INSERT INTO "known_devices"
		("id", "name", "role", "last_site", "last_seen_at", "created_at", "updated_by")
	SELECT
		"id", "name", "role",
		CASE WHEN "last_seen" IS NULL THEN NULL ELSE 'london' END,
		"last_seen", COALESCE("first_seen", now()), 'migration'
	FROM "src"
	RETURNING "id"
),
"new_macs" AS (
	INSERT INTO "device_macs" ("mac", "device_id")
	SELECT "mac", "id" FROM "src"
	RETURNING "mac"
),
"new_sightings" AS (
	INSERT INTO "sightings" ("mac", "site", "ip", "hostname", "last_seen_at")
	SELECT "mac", 'london', "ip", "hostname", "last_seen" FROM "src"
	WHERE "ip" IS NOT NULL
	RETURNING "mac"
)
INSERT INTO "site_reservations" ("mac", "site", "ip", "source")
SELECT "mac", 'london', "fixed_ip", 'registry' FROM "src"
WHERE "fixed_ip" IS NOT NULL;
