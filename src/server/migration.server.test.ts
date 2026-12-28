/**
 * The registry migrations (0006 tables, 0007 London data, 0010 the tailnet
 * push's row) against a real Postgres (TEST_DATABASE_URL). The London
 * tables are seeded at migration 0005, the state production is in, then the
 * rest of drizzle/ runs on top.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runMigrations } from "@viktorbarzin/pg";
import {
	createTestDatabase,
	migratedTestDatabase,
	type TestDatabase,
} from "@viktorbarzin/pg/testing";
import { SQL } from "bun";

import { app } from "#/app.config";

const adminUrl = process.env.TEST_DATABASE_URL;
const drizzleDir = resolve(import.meta.dir, "../../drizzle");
const LAST_LONDON_MIGRATION = "0005_media_role";

interface JournalEntry {
	idx: number;
	tag: string;
}
interface Journal {
	entries: JournalEntry[];
}

/** A copy of drizzle/ whose journal stops at `lastTag`, so the migrator applies only that far. */
async function migrationsUpTo(lastTag: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wifi-migrations-"));
	await mkdir(join(dir, "meta"));
	const journal: Journal = JSON.parse(
		await readFile(join(drizzleDir, "meta/_journal.json"), "utf8"),
	);
	const stop = journal.entries.findIndex((e) => e.tag === lastTag);
	if (stop < 0) throw new Error(`${lastTag} is not in the journal`);
	const entries = journal.entries.slice(0, stop + 1);
	for (const e of entries)
		await copyFile(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	await writeFile(
		join(dir, "meta/_journal.json"),
		JSON.stringify({ ...journal, entries }),
	);
	return dir;
}

async function migrate(url: string, folder: string): Promise<void> {
	const client = new SQL({ url, max: 1 });
	try {
		await runMigrations(client, {
			migrationsFolder: folder,
			lockKey: app.migrationLockKey,
		});
	} finally {
		await client.close();
	}
}

/** True when the statement errors, as a violated constraint does. */
async function fails(query: PromiseLike<unknown>): Promise<boolean> {
	try {
		await query;
		return false;
	} catch {
		return true;
	}
}

// London data at 0005, one fixture per migration rule.
const MAC = {
	phone: "aa:00:00:00:00:01", // iphone-london, admin, fixed .20: keeps its name
	plug: "aa:00:00:00:00:03", // plug
	unnamed: "aa:00:00:00:00:07", // no name, no role
	roleOnly: "aa:00:00:00:00:08", // iot, never leased (no devices row)
	guest: "aa:00:00:00:00:09", // leased on the guest network only, no role or name
	extraMac: "aa:00:00:00:00:0a", // used by the many-MACs constraint test
} as const;

describe.skipIf(!adminUrl)("registry migrations", () => {
	let database: TestDatabase;
	let sql: SQL;

	beforeAll(async () => {
		if (!adminUrl) return;
		database = await createTestDatabase({ adminUrl, prefix: "wifi_migrate" });
		const upTo0005 = await migrationsUpTo(LAST_LONDON_MIGRATION);
		try {
			await migrate(database.url, upTo0005);
		} finally {
			await rm(upTo0005, { recursive: true, force: true });
		}
		sql = new SQL({ url: database.url, max: 1 });
		await sql`update sync_state set roles_version = 40 where id = 1`;
		await sql`insert into devices (mac, ip, hostname, first_seen, last_seen) values
			(${MAC.phone}, '192.168.8.10', 'iPhone', '2026-11-01T00:00:00Z', '2026-12-20T10:00:00Z'),
			(${MAC.plug}, '192.168.8.12', 'plug', '2026-11-01T00:00:00Z', '2026-12-20T12:00:00Z'),
			(${MAC.unnamed}, '192.168.8.16', 'esp32', '2026-11-01T00:00:00Z', '2026-12-20T16:00:00Z'),
			(${MAC.guest}, '192.168.9.50', 'guest-phone', '2026-11-01T00:00:00Z', '2026-12-20T17:00:00Z')`;
		await sql`insert into device_names (mac, name, fixed_ip, set_by) values
			(${MAC.phone}, 'iphone-london', '192.168.8.20', 'sub-viktor'),
			(${MAC.plug}, 'plug', null, 'sub-viktor')`;
		await sql`insert into device_roles (mac, role, set_by) values
			(${MAC.phone}, 'admin', 'sub-viktor'),
			(${MAC.plug}, 'media', 'sub-viktor'),
			(${MAC.roleOnly}, 'iot', 'sub-viktor')`;
		await migrate(database.url, drizzleDir);
	});

	afterAll(async () => {
		if (!adminUrl) return;
		await sql.close();
		await database.drop();
	});

	interface DeviceRow {
		id: string;
		name: string | null;
		role: string | null;
		owner_id: string | null;
		last_site: string | null;
		last_seen_at: Date | null;
	}

	async function deviceOf(mac: string): Promise<DeviceRow | undefined> {
		const rows: DeviceRow[] = await sql`
			select k.id, k.name, k.role::text as role, k.owner_id, k.last_site, k.last_seen_at
			from known_devices k join device_macs m on m.device_id = k.id
			where m.mac = ${mac}::macaddr`;
		return rows[0];
	}

	test("migrate.london-data: seeds london (manage, enforce) and sofia (observe, log) only", async () => {
		const sites: {
			id: string;
			lan_cidr: string;
			manage: string;
			mode: string;
			ha_site: boolean;
			version: string;
		}[] = await sql`
			select id, lan_cidr::text as lan_cidr, manage::text as manage, mode::text as mode,
				ha_site, version::text as version
			from sites order by id`;
		expect(sites).toEqual([
			{
				id: "london",
				lan_cidr: "192.168.8.0/24",
				manage: "manage",
				mode: "enforce",
				ha_site: true,
				version: "41",
			},
			{
				id: "sofia",
				lan_cidr: "192.168.1.0/24",
				manage: "observe",
				mode: "log",
				ha_site: true,
				version: "0",
			},
		]);
	});

	test("migrate.london-data: every main-LAN device and every role or name becomes one Known device", async () => {
		const counted: { count: string }[] =
			await sql`select count(*)::text as count from known_devices`;
		expect(counted).toEqual([{ count: "4" }]);
		const macs: { mac: string }[] =
			await sql`select mac::text as mac from device_macs order by mac`;
		expect(macs.map((r) => r.mac)).toEqual([
			MAC.phone,
			MAC.plug,
			MAC.unnamed,
			MAC.roleOnly,
		]);
	});

	test("device.no-guest-network: a device leased only on the guest network is not migrated", async () => {
		expect(await deviceOf(MAC.guest)).toBeUndefined();
	});

	test("migrate.london-data: name, role, reservation and sighting move across", async () => {
		const phone = await deviceOf(MAC.phone);
		expect(phone).toMatchObject({
			name: "iphone-london",
			role: "admin",
			owner_id: null,
			last_site: "london",
		});
		expect(phone?.last_seen_at?.toISOString()).toBe("2026-12-20T10:00:00.000Z");
		const reservations: { site: string; ip: string; source: string }[] =
			await sql`select site, host(ip) as ip, source::text as source
				from site_reservations where mac = ${MAC.phone}::macaddr`;
		expect(reservations).toEqual([
			{ site: "london", ip: "192.168.8.20", source: "registry" },
		]);
		const sightings: {
			site: string;
			ip: string;
			hostname: string | null;
			last_seen_at: Date;
		}[] = await sql`select site, host(ip) as ip, hostname, last_seen_at
			from sightings where mac = ${MAC.phone}::macaddr`;
		expect(sightings).toHaveLength(1);
		expect(sightings[0]).toMatchObject({
			site: "london",
			ip: "192.168.8.10",
			hostname: "iPhone",
		});
		expect(sightings[0]?.last_seen_at.toISOString()).toBe(
			"2026-12-20T10:00:00.000Z",
		);
		expect((await deviceOf(MAC.plug))?.role).toBe("media");
	});

	test("name.no-site-suffix: every name moves unchanged, including one that names a site", async () => {
		expect((await deviceOf(MAC.phone))?.name).toBe("iphone-london");
		expect((await deviceOf(MAC.plug))?.name).toBe("plug");
	});

	test("migrate.london-data: an unnamed device stays unnamed; a never-leased role keeps its role", async () => {
		expect(await deviceOf(MAC.unnamed)).toMatchObject({
			name: null,
			role: null,
			last_site: "london",
		});
		const sighting: { hostname: string | null }[] =
			await sql`select hostname from sightings where mac = ${MAC.unnamed}::macaddr`;
		expect(sighting).toEqual([{ hostname: "esp32" }]);
		expect(await deviceOf(MAC.roleOnly)).toMatchObject({
			name: null,
			role: "iot",
			last_site: null,
			last_seen_at: null,
		});
		const none: unknown[] =
			await sql`select 1 from sightings where mac = ${MAC.roleOnly}::macaddr`;
		expect(none).toHaveLength(0);
	});

	test("name.unique: two Known devices cannot share a name; reserved names are seeded", async () => {
		expect(
			await fails(
				sql`insert into known_devices (name) values ('iphone-london')`,
			),
		).toBe(true);
		const reserved: { name: string }[] =
			await sql`select name from reserved_names where name in ('wpad', 'localhost', 'router')`;
		expect(reserved.map((r) => r.name).sort()).toEqual([
			"localhost",
			"router",
			"wpad",
		]);
	});

	test("device.one-record-many-macs: a device owns many MACs; a MAC belongs to one device", async () => {
		const phone = await deviceOf(MAC.phone);
		const plug = await deviceOf(MAC.plug);
		if (!phone || !plug) throw new Error("fixtures missing");
		await sql`insert into device_macs (mac, device_id) values (${MAC.extraMac}::macaddr, ${phone.id})`;
		const owned: { mac: string }[] =
			await sql`select mac::text as mac from device_macs where device_id = ${phone.id} order by mac`;
		expect(owned.map((r) => r.mac)).toEqual([MAC.phone, MAC.extraMac]);
		expect(
			await fails(
				sql`insert into device_macs (mac, device_id) values (${MAC.extraMac}::macaddr, ${plug.id})`,
			),
		).toBe(true);
	});

	test("reservation.one-per-mac-per-site: migration 0009 gives each existing reservation its MAC's device", async () => {
		const phone = await deviceOf(MAC.phone);
		const rows: { device_id: string }[] =
			await sql`select device_id from site_reservations where mac = ${MAC.phone}::macaddr`;
		expect(rows).toEqual([{ device_id: phone?.id ?? "" }]);
	});

	test("reservation.one-per-mac-per-site: one reservation per MAC per site, each address at most one Known device", async () => {
		const phone = await deviceOf(MAC.phone);
		const plug = await deviceOf(MAC.plug);
		if (!phone || !plug) throw new Error("fixtures missing");
		// A second London reservation for the same MAC.
		expect(
			await fails(
				sql`insert into site_reservations (mac, site, ip, source, device_id)
				values (${MAC.phone}::macaddr, 'london', '192.168.8.21', 'registry', ${phone.id})`,
			),
		).toBe(true);
		// Another device's MAC on the same London address.
		expect(
			await fails(
				sql`insert into site_reservations (mac, site, ip, source, device_id)
				values (${MAC.plug}::macaddr, 'london', '192.168.8.20', 'registry', ${plug.id})`,
			),
		).toBe(true);
		// A row naming a device that does not own its MAC.
		expect(
			await fails(
				sql`insert into site_reservations (mac, site, ip, source, device_id)
				values (${MAC.plug}::macaddr, 'london', '192.168.8.30', 'registry', ${phone.id})`,
			),
		).toBe(true);
		// A second MAC of the same device on the same address: one router
		// section with two MACs.
		await sql`insert into site_reservations (mac, site, ip, source, device_id)
			values (${MAC.extraMac}::macaddr, 'london', '192.168.8.20', 'router', ${phone.id})`;
		// The same address at another site, and two pending (null) reservations, are fine.
		await sql`insert into site_reservations (mac, site, ip, source, device_id) values
			(${MAC.plug}::macaddr, 'sofia', '192.168.8.20', 'router', ${plug.id}),
			(${MAC.unnamed}::macaddr, 'london', null, 'registry', (select device_id from device_macs where mac = ${MAC.unnamed}::macaddr)),
			(${MAC.roleOnly}::macaddr, 'london', null, 'registry', (select device_id from device_macs where mac = ${MAC.roleOnly}::macaddr))`;
	});

	test("reservation.one-per-mac-per-site: an insert without a device, as the previous image writes it, gets its MAC's device", async () => {
		const [device]: { id: string }[] =
			await sql`insert into known_devices (name) values (null) returning id`;
		if (!device) throw new Error("insert returned nothing");
		await sql`insert into device_macs (mac, device_id) values ('aa:00:00:00:00:0b', ${device.id})`;
		await sql`insert into site_reservations (mac, site, ip, source)
			values ('aa:00:00:00:00:0b', 'london', '192.168.8.31', 'registry')`;
		const rows: { device_id: string }[] =
			await sql`select device_id from site_reservations where mac = 'aa:00:00:00:00:0b'`;
		expect(rows).toEqual([{ device_id: device.id }]);
	});

	test("merge.keeps-history: moving a MAC to another device carries its reservations", async () => {
		const [source]: { id: string }[] =
			await sql`insert into known_devices (name) values (null) returning id`;
		const [target]: { id: string }[] =
			await sql`insert into known_devices (name) values (null) returning id`;
		if (!source || !target) throw new Error("insert returned nothing");
		await sql`insert into device_macs (mac, device_id) values
			('aa:00:00:00:00:0c', ${source.id}), ('aa:00:00:00:00:0d', ${target.id})`;
		await sql`insert into site_reservations (mac, site, ip, source, device_id) values
			('aa:00:00:00:00:0c', 'sofia', '192.168.1.40', 'router', ${source.id}),
			('aa:00:00:00:00:0d', 'sofia', '192.168.1.41', 'router', ${target.id})`;
		await sql`update device_macs set device_id = ${target.id} where device_id = ${source.id}`;
		await sql`delete from known_devices where id = ${source.id}`;
		const rows: { mac: string; device_id: string }[] = await sql`
			select mac::text as mac, device_id from site_reservations
			where mac in ('aa:00:00:00:00:0c', 'aa:00:00:00:00:0d') order by mac`;
		expect(rows).toEqual([
			{ mac: "aa:00:00:00:00:0c", device_id: target.id },
			{ mac: "aa:00:00:00:00:0d", device_id: target.id },
		]);
	});

	test("device.one-record-many-macs: deleting a device removes its MACs, sightings and reservations", async () => {
		const plug = await deviceOf(MAC.plug);
		if (!plug) throw new Error("fixture missing");
		await sql`delete from known_devices where id = ${plug.id}`;
		const left: unknown[] = await sql`
			select 1 from device_macs where mac = ${MAC.plug}::macaddr
			union all select 1 from sightings where mac = ${MAC.plug}::macaddr
			union all select 1 from site_reservations where mac = ${MAC.plug}::macaddr`;
		expect(left).toHaveLength(0);
	});
});

describe.skipIf(!adminUrl)("registry migrations on an empty database", () => {
	test("migrate.london-data: an empty database migrates; london's version starts at 1", async () => {
		if (!adminUrl) return;
		const database = await migratedTestDatabase({
			adminUrl,
			migrationsFolder: drizzleDir,
			lockKey: app.migrationLockKey,
			prefix: "wifi_migrate_empty",
		});
		try {
			const rows: { id: string; version: string }[] = await database.client`
				select id, version::text as version from sites order by id`;
			expect(rows).toEqual([
				{ id: "london", version: "1" },
				{ id: "sofia", version: "0" },
			]);
			const counted: { count: string }[] =
				await database.client`select count(*)::text as count from known_devices`;
			expect(counted).toEqual([{ count: "0" }]);
		} finally {
			await database.drop();
		}
	});

	test("role.tailnet: 0010 seeds the one tailnet_sync row, never pushed, nothing missing", async () => {
		if (!adminUrl) return;
		const database = await migratedTestDatabase({
			adminUrl,
			migrationsFolder: drizzleDir,
			lockKey: app.migrationLockKey,
			prefix: "wifi_migrate_tailnet",
		});
		try {
			const rows = await database.client`
				select id, last_pushed_sha, last_in_sync_at, last_error,
					drift_count::text as drift_count, missing_node_ids::text as missing,
					api_key_expires_at
				from tailnet_sync`;
			expect(rows).toEqual([
				{
					id: 1,
					last_pushed_sha: null,
					last_in_sync_at: null,
					last_error: null,
					drift_count: "0",
					missing: "{}",
					api_key_expires_at: null,
				},
			]);
			expect(
				await fails(database.client`insert into tailnet_sync (id) values (2)`),
			).toBe(true);
		} finally {
			await database.drop();
		}
	});
	test("request.one-open-per-device: 0011 adds role requests, one open per device, and the temporary role columns", async () => {
		if (!adminUrl) return;
		const database = await migratedTestDatabase({
			adminUrl,
			migrationsFolder: drizzleDir,
			lockKey: app.migrationLockKey,
			prefix: "wifi_migrate_requests",
		});
		try {
			const db = database.client;
			expect(
				await db`select id, last_read_at, last_error from network_sync`,
			).toEqual([{ id: 1, last_read_at: null, last_error: null }]);
			expect(await fails(db`insert into network_sync (id) values (2)`)).toBe(
				true,
			);
			const [device]: { id: string }[] =
				await db`insert into known_devices default values returning id`;
			const ask = () => db`
				insert into role_requests (device_id, device_name, requester_sub, requester_name, role)
				values (${device?.id}, 'ipad', 'sub-1', 'Nina', 'storage')`;
			await ask();
			// A second open request for the device is refused; a decided one is not.
			expect(await fails(ask())).toBe(true);
			await db`update role_requests set status = 'replaced'`;
			await ask();
			// role_fallback needs role_ends_at (role.end-date).
			expect(
				await fails(
					db`update known_devices set role_fallback = 'storage' where id = ${device?.id}`,
				),
			).toBe(true);
			await db`update known_devices set role = 'storage', role_ends_at = now(), role_fallback = 'iot' where id = ${device?.id}`;
			// Deleting the device keeps the history with no device.
			await db`delete from known_devices where id = ${device?.id}`;
			const left: { device_id: string | null; device_name: string }[] =
				await db`select device_id, device_name from role_requests`;
			expect(left).toEqual([
				{ device_id: null, device_name: "ipad" },
				{ device_id: null, device_name: "ipad" },
			]);
			expect(
				await fails(
					db`insert into site_networks (phpipam_subnet_id, cidr, kind, read_at) values (1, '10.0.20.0/24', 'zone', now())`,
				),
			).toBe(true);
		} finally {
			await database.drop();
		}
	});
});
