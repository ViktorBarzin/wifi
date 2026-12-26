/**
 * What other systems read from the registry (contracts/consumers.md)
 * against a real Postgres (TEST_DATABASE_URL).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import { macsTsv, registryNames } from "./consumers.server";
import * as schema from "./db/schema.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_consumers",
	});
	const sql = database.client;
	const [viktor] =
		await sql`insert into people (name) values ('Viktor') returning id`;
	const [anca] =
		await sql`insert into people (name) values ('Anca Barzina') returning id`;
	const device = async (
		name: string | null,
		owner: string | null,
		lastSite: string | null,
		macs: string[],
	) => {
		const [row] = await sql`
			insert into known_devices (name, owner_id, last_site, last_seen_at)
			values (${name}, ${owner}, ${lastSite}, ${lastSite ? new Date() : null})
			returning id`;
		for (const mac of macs)
			await sql`insert into device_macs (mac, device_id) values (${mac}, ${row?.id})`;
	};
	const seen = (mac: string, site: string, ip: string, minutesAgo: number) =>
		sql`insert into sightings (mac, site, ip, last_seen_at)
			values (${mac}, ${site}, ${ip}, now() - make_interval(mins => ${minutesAgo}))`;
	const reserve = (mac: string, site: string, ip: string) =>
		sql`insert into site_reservations (mac, site, ip, source) values (${mac}, ${site}, ${ip}, 'registry')`;

	// Last seen at Sofia, reserved at London only: the newest Sofia sighting.
	await device("viktor-iphone", viktor?.id, "sofia", [
		"46:ae:bb:74:a8:e6",
		"f8:2a:e2:64:7c:f7",
	]);
	await seen("46:ae:bb:74:a8:e6", "london", "192.168.8.199", 60);
	await reserve("46:ae:bb:74:a8:e6", "london", "192.168.8.199");
	await seen("f8:2a:e2:64:7c:f7", "sofia", "192.168.1.150", 30);
	await seen("46:ae:bb:74:a8:e6", "sofia", "192.168.1.151", 5);

	// Two live interfaces, both reserved at London: the most recently seen.
	await device("rpi", null, "london", [
		"b8:27:eb:00:00:01",
		"b8:27:eb:00:00:02",
	]);
	await seen("b8:27:eb:00:00:01", "london", "192.168.8.10", 20);
	await seen("b8:27:eb:00:00:02", "london", "192.168.8.16", 2);
	await reserve("b8:27:eb:00:00:01", "london", "192.168.8.10");
	await reserve("b8:27:eb:00:00:02", "london", "192.168.8.16");

	// A reservation wins over a newer sighting at another address.
	await device("nas", null, "london", ["00:11:32:00:00:01"]);
	await seen("00:11:32:00:00:01", "london", "192.168.8.130", 1);
	await reserve("00:11:32:00:00:01", "london", "192.168.8.30");

	// Named, last seen at Sofia, but with no address there: left out.
	await device("ghost", null, "sofia", ["02:00:00:00:00:09"]);
	await seen("02:00:00:00:00:09", "london", "192.168.8.99", 10);

	// Named but never seen: left out.
	await device("never-seen", anca?.id, null, ["02:00:00:00:00:0a"]);

	// Unnamed and unowned: in neither list.
	await device(null, null, "london", ["02:00:00:00:00:0b"]);
	await seen("02:00:00:00:00:0b", "london", "192.168.8.180", 1);

	// Owned but unnamed: in macs.tsv with an empty device field.
	await device(null, anca?.id, "london", ["02:00:00:00:00:0c"]);
	await seen("02:00:00:00:00:0c", "london", "192.168.8.181", 1);
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

describe.skipIf(!adminUrl)("/api/registry/names", () => {
	test("inventory.names-from-registry: one row per named device at its last-seen site; name.resolves-last-seen picks a reservation there, else the newest sighting", async () => {
		expect(await registryNames(db())).toBe(
			[
				"name\tsite\tip\tmacs",
				"nas\tlondon\t192.168.8.30\t00:11:32:00:00:01",
				"rpi\tlondon\t192.168.8.16\tb8:27:eb:00:00:01,b8:27:eb:00:00:02",
				"viktor-iphone\tsofia\t192.168.1.151\t46:ae:bb:74:a8:e6,f8:2a:e2:64:7c:f7",
				"",
			].join("\n"),
		);
	});
});

describe.skipIf(!adminUrl)("/api/registry/macs.tsv", () => {
	test("logs.resolve-at-query: every MAC of a device with a name or an owner, with empty fields when absent", async () => {
		expect(await macsTsv(db())).toBe(
			[
				"mac\tdevice\towner",
				"00:11:32:00:00:01\tnas\t",
				"02:00:00:00:00:09\tghost\t",
				"02:00:00:00:00:0a\tnever-seen\tAnca Barzina",
				"02:00:00:00:00:0c\t\tAnca Barzina",
				"46:ae:bb:74:a8:e6\tviktor-iphone\tViktor",
				"b8:27:eb:00:00:01\trpi\t",
				"b8:27:eb:00:00:02\trpi\t",
				"f8:2a:e2:64:7c:f7\tviktor-iphone\tViktor",
				"",
			].join("\n"),
		);
	});
});
