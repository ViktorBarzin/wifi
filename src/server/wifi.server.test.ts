/**
 * The format-2 London path against a real Postgres (TEST_DATABASE_URL),
 * migrated with the app's own migrations: leases, roles, the router's long
 * poll and the own-device rule, all on the Device registry's tables. The long
 * poll waits on the app's realtime LISTEN connection, so this file points
 * DATABASE_URL at its test database.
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
} from "@viktorbarzin/pg/testing";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import * as schema from "./db/schema.server";
import { pool } from "./db.server";
import { realtime } from "./realtime.server";
import { recordSighting } from "./registry.server";
import { pollRoles } from "./router.server";
import {
	assignOwnDevice,
	clientIp,
	findDeviceByIp,
	listDevices,
	listRouterEntries,
	parseLeases,
	readSyncState,
	setName,
	setRole,
	sha256Hex,
	storeLeases,
} from "./wifi.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;
const runtimeEnv: Record<string, string | undefined> = process.env;
const previousUrl = runtimeEnv.DATABASE_URL;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_test",
	});
	runtimeEnv.DATABASE_URL = database.url;
	await realtime.start();
});

afterAll(async () => {
	if (!adminUrl) return;
	await realtime.stop();
	await pool.close();
	runtimeEnv.DATABASE_URL = previousUrl;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("clientIp", () => {
	test("is X-Real-IP when it holds an address, else null", () => {
		const req = (headers: Record<string, string>) =>
			new Request("http://wifi.invalid/", { headers });
		expect(clientIp(req({ "x-real-ip": "192.168.8.10" }))).toBe("192.168.8.10");
		expect(clientIp(req({ "X-Real-Ip": " 192.168.8.11 " }))).toBe(
			"192.168.8.11",
		);
		expect(clientIp(req({ "x-real-ip": "fd00::1" }))).toBe("fd00::1");
		expect(clientIp(req({ "x-real-ip": "not-an-ip" }))).toBeNull();
		expect(clientIp(req({ "x-forwarded-for": "192.168.8.10" }))).toBeNull();
	});
});

describe("parseLeases", () => {
	test("reads mac, ip and hostname; * is no hostname; MACs become lowercase", () => {
		expect(
			parseLeases(
				"AA:BB:CC:00:11:22 192.168.8.10 mbp-london\n0e:5b:07:32:7e:7d 192.168.8.11 *\n",
			),
		).toEqual({
			ok: true,
			leases: [
				{
					mac: "aa:bb:cc:00:11:22",
					ip: "192.168.8.10",
					hostname: "mbp-london",
				},
				{ mac: "0e:5b:07:32:7e:7d", ip: "192.168.8.11", hostname: null },
			],
		});
		expect(parseLeases("")).toEqual({ ok: true, leases: [] });
	});

	test("a malformed line is refused with its line number", () => {
		for (const [body, line] of [
			["aa:bb:cc:00:11:22 192.168.8.10\n", 1],
			["aa:bb:cc:00:11:22 192.168.8.10 a extra\n", 1],
			["aa:bb:cc:00:11:22 192.168.8.10 ok\nnot-a-mac 192.168.8.11 x\n", 2],
			["aa:bb:cc:00:11:22 999.1.1.1 x\n", 1],
			["aa-bb-cc-00-11-22 192.168.8.10 x\n", 1],
		] as const) {
			const result = parseLeases(body);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.line).toBe(line);
		}
	});
});

describe.skipIf(!adminUrl)("wifi with a database", () => {
	test("device.sightings: storeLeases records London sightings, keeps absent ones and stores the body's hash", async () => {
		const first =
			"aa:00:00:00:00:01 192.168.8.21 phone\naa:00:00:00:00:02 192.168.8.22 *\n";
		expect(await storeLeases(db(), bytes(first))).toEqual({
			ok: true,
			count: 2,
		});
		const sightingsOf = () => database.client`
			select s.mac::text as mac, host(s.ip) as ip, s.hostname, s.last_seen_at,
				k.created_at, k.last_site
			from sightings s
			join device_macs m on m.mac = s.mac
			join known_devices k on k.id = m.device_id
			where s.site = 'london' and s.mac::text like 'aa:00:00:00:00:0%'
			order by s.mac`;
		const before = await sightingsOf();
		await Bun.sleep(20);
		const second = "aa:00:00:00:00:01 192.168.8.31 phone-renamed\n";
		expect(await storeLeases(db(), bytes(second))).toEqual({
			ok: true,
			count: 1,
		});

		const rows = await sightingsOf();
		expect(
			rows.map(
				(r: {
					mac: string;
					ip: string;
					hostname: string | null;
					last_site: string;
				}) => [r.mac, r.ip, r.hostname, r.last_site],
			),
		).toEqual([
			["aa:00:00:00:00:01", "192.168.8.31", "phone-renamed", "london"],
			["aa:00:00:00:00:02", "192.168.8.22", null, "london"],
		]);
		expect(rows[0].created_at).toEqual(before[0].created_at);
		expect(rows[0].last_seen_at.getTime()).toBeGreaterThan(
			before[0].last_seen_at.getTime(),
		);
		expect((await readSyncState(db())).leasesHash).toBe(
			sha256Hex(bytes(second)),
		);
	});

	test("device.no-guest-network, sync.site-status: a guest-network lease is not recorded; a lease report marks London synced", async () => {
		await database.client`update sites set last_sync_at = null where id = 'london'`;
		expect(
			await storeLeases(db(), bytes("aa:00:00:00:00:0f 192.168.9.15 guest\n")),
		).toEqual({ ok: true, count: 1 });
		expect(
			await database.client`select 1 from device_macs where mac = 'aa:00:00:00:00:0f'`,
		).toEqual([]);
		const [london] =
			await database.client`select last_sync_at from sites where id = 'london'`;
		expect(london.last_sync_at).toBeInstanceOf(Date);
	});

	test("migrate.london-data: a role device first seen elsewhere reaches London's format-2 list with a new version when it arrives", async () => {
		const mac = "aa:00:00:00:00:1e";
		const entry = async () =>
			(await listRouterEntries(db())).find((e) => e.mac === mac);
		await recordSighting(db(), "sofia", {
			mac,
			ip: "192.168.1.230",
			hostname: null,
			at: new Date(),
		});
		await setRole(db(), { mac, role: "iot", setBy: "s", source: null });
		expect(await entry()).toBeUndefined();
		const before = (await readSyncState(db())).rolesVersion;
		await storeLeases(db(), bytes(`${mac} 192.168.8.230 *\n`));
		expect(await entry()).toEqual({
			mac,
			role: "iot",
			name: null,
			fixedIp: null,
		});
		expect((await readSyncState(db())).rolesVersion).toBeGreaterThan(before);
		const after = (await readSyncState(db())).rolesVersion;
		await storeLeases(db(), bytes(`${mac} 192.168.8.230 *\n`));
		expect((await readSyncState(db())).rolesVersion).toBe(after);
		await setRole(db(), { mac, role: null, setBy: "s", source: null });
	});

	test("a malformed body changes nothing", async () => {
		const hash = (await readSyncState(db())).leasesHash;
		const result = await storeLeases(
			db(),
			bytes("aa:00:00:00:00:09 192.168.8.40 x\nbroken\n"),
		);
		expect(result).toEqual({ ok: false, line: 2, reason: expect.any(String) });
		expect((await readSyncState(db())).leasesHash).toBe(hash);
		expect(
			await database.client`select 1 from device_macs where mac = 'aa:00:00:00:00:09'`,
		).toEqual([]);
	});

	test("every role write bumps the version and notifies, a no-op does not", async () => {
		const start = (await readSyncState(db())).rolesVersion;
		const set = await setRole(db(), {
			mac: "aa:00:00:00:00:01",
			role: "storage",
			setBy: "sub-1",
			source: null,
		});
		expect(set).toEqual({ changed: true, version: start + 1 });
		const update = await setRole(db(), {
			mac: "aa:00:00:00:00:01",
			role: "iot",
			setBy: "sub-2",
			source: null,
		});
		expect(update.version).toBe(start + 2);
		const rows = await database.client`
			select k.role::text as role, k.updated_by from known_devices k
			join device_macs m on m.device_id = k.id where m.mac = 'aa:00:00:00:00:01'`;
		expect(rows).toEqual([{ role: "iot", updated_by: "sub-2" }]);
		const cleared = await setRole(db(), {
			mac: "aa:00:00:00:00:01",
			role: null,
			setBy: "sub-2",
			source: null,
		});
		expect(cleared.version).toBe(start + 3);
		const again = await setRole(db(), {
			mac: "aa:00:00:00:00:01",
			role: null,
			setBy: "sub-2",
			source: null,
		});
		expect(again).toEqual({ changed: false, version: start + 3 });
	});

	test("the long poll answers at once when the version is newer, with the sorted list", async () => {
		await setRole(db(), {
			mac: "aa:00:00:00:00:02",
			role: "infra-ha",
			setBy: "s",
			source: null,
		});
		await setRole(db(), {
			mac: "aa:00:00:00:00:01",
			role: "admin",
			setBy: "s",
			source: null,
		});
		const state = await readSyncState(db());
		const started = Date.now();
		const body = await pollRoles(db(), {
			since: state.rolesVersion - 1,
			leases: state.leasesHash,
			timeoutMs: 5_000,
		});
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(body).toBe(
			`version ${state.rolesVersion}\nleases ok\naa:00:00:00:00:01 admin\naa:00:00:00:00:02 infra-ha\n`,
		);
	});

	test("the long poll answers unchanged after its timeout, and asks for leases when the hash differs", async () => {
		const state = await readSyncState(db());
		const started = Date.now();
		const body = await pollRoles(db(), {
			since: state.rolesVersion,
			leases: "0".repeat(64),
			timeoutMs: 400,
		});
		expect(Date.now() - started).toBeGreaterThanOrEqual(390);
		expect(body).toBe(`unchanged ${state.rolesVersion}\nleases needed\n`);
		const polled = await readSyncState(db());
		expect(polled.lastRouterPoll?.getTime()).toBeGreaterThanOrEqual(
			started - 1_000,
		);
	});

	test("the long poll wakes on the NOTIFY of a role write, well before its timeout", async () => {
		const state = await readSyncState(db());
		const started = Date.now();
		const poll = pollRoles(db(), {
			since: state.rolesVersion,
			leases: state.leasesHash,
			timeoutMs: 10_000,
		});
		await Bun.sleep(300);
		await setRole(db(), {
			mac: "aa:00:00:00:00:02",
			role: "infra-k8s",
			setBy: "s",
			source: null,
		});
		const body = await poll;
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(body.split("\n").slice(0, 2)).toEqual([
			`version ${state.rolesVersion + 1}`,
			"leases ok",
		]);
		expect(body).toContain("aa:00:00:00:00:02 infra-k8s\n");
	});

	test("an aborted poll ends early", async () => {
		const state = await readSyncState(db());
		const controller = new AbortController();
		const started = Date.now();
		const poll = pollRoles(db(), {
			since: state.rolesVersion,
			leases: state.leasesHash,
			timeoutMs: 10_000,
			signal: controller.signal,
		});
		await Bun.sleep(200);
		controller.abort();
		expect(await poll).toStartWith(`unchanged ${state.rolesVersion}\n`);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	test("a device is found by its address, the most recently seen first, with its role", async () => {
		await storeLeases(db(), bytes("aa:00:00:00:00:03 192.168.8.50 old\n"));
		await Bun.sleep(20);
		await storeLeases(db(), bytes("aa:00:00:00:00:04 192.168.8.50 new\n"));
		await setRole(db(), {
			mac: "aa:00:00:00:00:04",
			role: "iot",
			setBy: "s",
			source: null,
		});
		expect(await findDeviceByIp(db(), "192.168.8.50")).toEqual({
			mac: "aa:00:00:00:00:04",
			ip: "192.168.8.50",
			hostname: "new",
			role: "iot",
			name: null,
			fixedIp: null,
			lastSeen: expect.any(String),
		});
		expect(await findDeviceByIp(db(), "192.168.8.99")).toBeNull();
		const all = await listDevices(db());
		expect(all.find((d) => d.mac === "aa:00:00:00:00:03")?.role).toBeNull();
	});

	test("a member may give their own device their role or guest, never admin", async () => {
		await storeLeases(db(), bytes("aa:00:00:00:00:05 192.168.8.60 macbook\n"));
		const member = {
			sub: "anca",
			username: "anca",
			member: true,
			admin: false,
		};
		await assignOwnDevice(db(), member, "192.168.8.60", "storage", null);
		expect((await findDeviceByIp(db(), "192.168.8.60"))?.role).toBe("storage");
		await expect(
			assignOwnDevice(db(), member, "192.168.8.60", "admin", null),
		).rejects.toMatchObject({ status: 403 });
		expect((await findDeviceByIp(db(), "192.168.8.60"))?.role).toBe("storage");
		await assignOwnDevice(db(), member, "192.168.8.60", null, null);
		expect((await findDeviceByIp(db(), "192.168.8.60"))?.role).toBeNull();
		await expect(
			assignOwnDevice(db(), member, "10.9.9.9", "storage", null),
		).rejects.toMatchObject({ status: 404 });
		await expect(
			assignOwnDevice(db(), member, null, "storage", null),
		).rejects.toMatchObject({ status: 404 });
		// edit.own-role-self-service: setting their role made them its owner.
		expect(
			await database.client`
				select p.name from known_devices k
				join device_macs m on m.device_id = k.id
				join people p on p.id = k.owner_id where m.mac = 'aa:00:00:00:00:05'`,
		).toEqual([{ name: "anca" }]);
		const stranger = { sub: "x", username: "x", member: false, admin: false };
		await expect(
			assignOwnDevice(db(), stranger, "192.168.8.60", null, null),
		).rejects.toMatchObject({ status: 403 });
	});
	test("a name and a fixed address are set, changed and removed; each change bumps the version", async () => {
		await storeLeases(db(), bytes("bb:00:00:00:00:01 192.168.8.70 Watch\n"));
		const start = (await readSyncState(db())).rolesVersion;
		const named = await setName(db(), {
			mac: "bb:00:00:00:00:01",
			name: "watch-viktor",
			fixedIp: null,
			setBy: "sub-1",
			source: null,
		});
		expect(named).toEqual({ changed: true, version: start + 1 });
		const same = await setName(db(), {
			mac: "bb:00:00:00:00:01",
			name: "watch-viktor",
			fixedIp: null,
			setBy: "sub-2",
			source: null,
		});
		expect(same).toEqual({ changed: false, version: start + 1 });
		const pinned = await setName(db(), {
			mac: "bb:00:00:00:00:01",
			name: "watch-viktor",
			fixedIp: "192.168.8.70",
			setBy: "sub-1",
			source: null,
		});
		expect(pinned.version).toBe(start + 2);
		expect(
			(await listDevices(db())).find((d) => d.mac === "bb:00:00:00:00:01"),
		).toMatchObject({
			hostname: "Watch",
			name: "watch-viktor",
			fixedIp: "192.168.8.70",
		});
		const removed = await setName(db(), {
			mac: "bb:00:00:00:00:01",
			name: null,
			fixedIp: null,
			setBy: "sub-1",
			source: null,
		});
		expect(removed.version).toBe(start + 3);
		expect(
			await database.client`
				select k.name from known_devices k
				join device_macs m on m.device_id = k.id where m.mac = 'bb:00:00:00:00:01'`,
		).toEqual([{ name: null }]);
		expect(
			await database.client`select 1 from site_reservations where mac = 'bb:00:00:00:00:01'`,
		).toEqual([]);
	});

	test("a name or fixed address that is malformed or held by another device is refused", async () => {
		await storeLeases(
			db(),
			bytes(
				"bb:00:00:00:00:02 192.168.8.71 *\nbb:00:00:00:00:03 192.168.8.72 *\n",
			),
		);
		const name = (mac: string, n: string | null, fixedIp: string | null) =>
			setName(db(), { mac, name: n, fixedIp, setBy: "s", source: null });
		await name("bb:00:00:00:00:02", "plug-a", "192.168.8.80");
		const start = (await readSyncState(db())).rolesVersion;
		await expect(
			name("bb:00:00:00:00:03", "plug-a", null),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			name("bb:00:00:00:00:03", "plug-b", "192.168.8.80"),
		).rejects.toMatchObject({ status: 409 });
		// .71 is leased to bb:..:02 right now.
		await expect(
			name("bb:00:00:00:00:03", "plug-b", "192.168.8.71"),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			name("bb:00:00:00:00:03", "Plug B", null),
		).rejects.toMatchObject({ status: 422 });
		await expect(
			name("bb:00:00:00:00:03", "plug-b", "192.168.9.5"),
		).rejects.toMatchObject({ status: 422 });
		await expect(
			name("bb:00:00:00:00:03", null, "192.168.8.90"),
		).rejects.toMatchObject({ status: 422 });
		expect((await readSyncState(db())).rolesVersion).toBe(start);
		// A device may keep the address it holds now.
		await name("bb:00:00:00:00:03", "plug-b", "192.168.8.72");
	});

	test("the format 2 poll lists every device with a role or a name: mac role name address", async () => {
		await setRole(db(), {
			mac: "bb:00:00:00:00:02",
			role: "iot",
			setBy: "s",
			source: null,
		});
		const state = await readSyncState(db());
		const body = await pollRoles(db(), {
			since: state.rolesVersion - 1,
			leases: state.leasesHash,
			timeoutMs: 5_000,
			format: 2,
		});
		const lines = body.split("\n");
		expect(lines.slice(0, 2)).toEqual([
			`version ${state.rolesVersion}`,
			"leases ok",
		]);
		// Every line of the list, sorted by MAC; a role alone, a name alone and both.
		expect(lines).toContain("aa:00:00:00:00:02 infra-k8s - -");
		expect(lines).toContain("bb:00:00:00:00:02 iot plug-a 192.168.8.80");
		expect(lines).toContain("bb:00:00:00:00:03 guest plug-b 192.168.8.72");
		const macs = lines.slice(2, -1).map((line) => line.split(" ")[0] ?? "");
		expect(macs).toEqual([...macs].sort());
		expect(body.endsWith("\n")).toBe(true);

		// The format 1 poll keeps its two-field role lines and leaves names out.
		const v1 = await pollRoles(db(), {
			since: state.rolesVersion - 1,
			leases: state.leasesHash,
			timeoutMs: 5_000,
		});
		expect(v1).toContain("bb:00:00:00:00:02 iot\n");
		expect(v1).not.toContain("plug-b");
	});
});

const drizzleDir = resolve(import.meta.dir, "../../drizzle");

/** A copy of drizzle/ whose journal stops at `lastTag`, so the migrator applies only that far. */
async function migrationsUpTo(lastTag: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wifi-format2-"));
	await mkdir(join(dir, "meta"));
	const journal: { entries: { tag: string }[] } = JSON.parse(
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

describe.skipIf(!adminUrl)("format 2 after the registry migration", () => {
	test("migrate.london-data: the format-2 list from the migrated tables is the London list it was, names unchanged", async () => {
		if (!adminUrl) return;
		const london = await createTestDatabase({
			adminUrl,
			prefix: "wifi_format2",
		});
		const client = new SQL({ url: london.url, max: 1 });
		try {
			const upTo0005 = await migrationsUpTo("0005_media_role");
			try {
				await migrate(london.url, upTo0005);
			} finally {
				await rm(upTo0005, { recursive: true, force: true });
			}
			await client`insert into devices (mac, ip, hostname) values
				('0e:00:00:00:00:01', '192.168.8.10', 'iPhone'),
				('0e:00:00:00:00:02', '192.168.8.11', null),
				('0e:00:00:00:00:03', '192.168.8.12', 'plug'),
				('0e:00:00:00:00:04', '192.168.8.13', null),
				('0e:00:00:00:00:05', '192.168.9.50', 'guest-phone'),
				('0e:00:00:00:00:06', '192.168.9.51', 'guest-named'),
				('0a:00:00:00:00:07', '192.168.8.14', 'esp32')`;
			await client`insert into device_names (mac, name, fixed_ip, set_by) values
				('0e:00:00:00:00:01', 'iphone-london', '192.168.8.20', 's'),
				('0e:00:00:00:00:02', 'plug-london', null, 's'),
				('0e:00:00:00:00:03', 'plug', '192.168.8.30', 's'),
				('0e:00:00:00:00:06', 'guest-named', null, 's'),
				('f0:00:00:00:00:09', 'never-leased-london', '192.168.8.40', 's')`;
			await client`insert into device_roles (mac, role, set_by) values
				('0e:00:00:00:00:01', 'admin', 's'),
				('0e:00:00:00:00:03', 'media', 's'),
				('0e:00:00:00:00:04', 'iot', 's'),
				('0a:00:00:00:00:08', 'storage', 's')`;
			// The format-2 list as the London tables served it (listRouterEntries before the registry).
			const old: {
				mac: string;
				role: string | null;
				name: string | null;
				fixed_ip: string | null;
			}[] = await client`
				select coalesce(r.mac, n.mac) as mac, r.role::text as role, n.name, n.fixed_ip
				from device_roles r full join device_names n on n.mac = r.mac`;
			const line = (e: {
				mac: string;
				role: string | null;
				name: string | null;
				ip: string | null;
			}) => `${e.mac} ${e.role ?? "guest"} ${e.name ?? "-"} ${e.ip ?? "-"}`;
			const before = old
				.map((e) => ({ ...e, ip: e.fixed_ip }))
				.sort((a, b) => (a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0))
				.map(line);

			await migrate(london.url, drizzleDir);
			const after = (await listRouterEntries(drizzle({ client, schema }))).map(
				(e) => line({ ...e, ip: e.fixedIp }),
			);

			expect(after).toEqual(before);
			expect(after).toEqual([
				"0a:00:00:00:00:08 storage - -",
				"0e:00:00:00:00:01 admin iphone-london 192.168.8.20",
				"0e:00:00:00:00:02 guest plug-london -",
				"0e:00:00:00:00:03 media plug 192.168.8.30",
				"0e:00:00:00:00:04 iot - -",
				"0e:00:00:00:00:06 guest guest-named -",
				"f0:00:00:00:00:09 guest never-leased-london 192.168.8.40",
			]);
		} finally {
			await client.close();
			await london.drop();
		}
	});
});
