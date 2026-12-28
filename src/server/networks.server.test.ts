/**
 * The house networks read from phpIPAM (access.networks-from-inventory,
 * access.site-networks) against a real Postgres (TEST_DATABASE_URL), with
 * phpIPAM's answers served from testdata/phpipam/ by a fake fetch. No test
 * calls phpIPAM.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import { networkOf, networkReach } from "#/lib/access";
import * as schema from "./db/schema.server";
import {
	type Fetch,
	grantHostNames,
	type PhpipamSettings,
	readAccessMap,
	runNetworkRead,
	unnamedGrantHosts,
} from "./networks.server";
import { type Actor, recordSighting, setName } from "./registry.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_networks",
	});
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const saved = (name: string) =>
	readFileSync(resolve(import.meta.dir, "testdata/phpipam", name), "utf8");

const SETTINGS: PhpipamSettings = {
	url: "http://phpipam.test/",
	appId: "wifi",
	code: "read-only-code",
};

interface Seen {
	url: string;
	headers: Headers;
}

/** A phpIPAM that answers from saved files; `override` replaces one path's answer. */
function fakePhpipam(
	override: Record<string, { status: number; body: string } | Error> = {},
) {
	const seen: Seen[] = [];
	const files: Record<string, string> = {
		sections: "sections.json",
		subnets: "subnets.json",
		vlan: "vlan.json",
	};
	const fetch: Fetch = async (input, init) => {
		const url = String(input);
		seen.push({ url, headers: new Headers(init?.headers) });
		const path = url.split("/api/wifi/")[1]?.replace(/\/$/, "") ?? "";
		const special = override[path];
		if (special instanceof Error) throw special;
		if (special) return new Response(special.body, { status: special.status });
		const file = files[path];
		if (!file) return new Response("{}", { status: 404 });
		return new Response(saved(file), { status: 200 });
	};
	return { fetch, seen };
}

const T1 = new Date("2026-12-28T09:00:00Z");
const T2 = new Date("2026-12-28T10:00:00Z");

describe.skipIf(!adminUrl)("reading the house networks", () => {
	test("US10.2 access.networks-from-inventory: a read keeps the IPv4 subnets with a registry kind, with their house, range and VLAN", async () => {
		const php = fakePhpipam();
		const result = await runNetworkRead(db(), {
			fetch: php.fetch,
			settings: () => SETTINGS,
			now: () => T1,
		});
		expect(result).toEqual({ ok: true, count: 6 });
		// Read-only key in the token header; HTTPS as phpIPAM's proxy says it.
		expect(php.seen.map((s) => s.url)).toEqual([
			"http://phpipam.test/api/wifi/sections/",
			"http://phpipam.test/api/wifi/subnets/",
			"http://phpipam.test/api/wifi/vlan/",
		]);
		for (const s of php.seen) {
			expect(s.headers.get("token")).toBe("read-only-code");
			expect(s.headers.get("x-forwarded-proto")).toBe("https");
		}
		const map = await readAccessMap(db());
		expect(
			map.networks.map((n) => [
				n.id,
				n.siteId,
				n.siteName,
				n.cidr,
				n.kind,
				n.vlan,
			]),
		).toEqual([
			[21, "london", "London", "192.168.8.0/24", "home", null],
			[13, "sofia", "Sofia", "10.0.20.0/24", "servers", 20],
			[14, "sofia", "Sofia", "10.0.40.0/24", "cameras", 40],
			[11, "sofia", "Sofia", "192.168.1.0/24", "home", null],
			[12, "sofia", "Sofia", "192.168.3.0/24", "guest", null],
			[7, null, null, "100.64.0.0/10", "tailnet", null],
		]);
		expect(map.networks.every((n) => n.readAt === T1.toISOString())).toBe(true);
		expect(map.networks.find((n) => n.id === 14)?.description).toBe("");
		expect(map.sync).toEqual({
			lastReadAt: T1.toISOString(),
			lastError: null,
			lastErrorAt: null,
		});
	});

	test("US10.2 access.site-networks: the read networks feed each role's reach and the current device's network", async () => {
		const { networks } = await readAccessMap(db());
		const servers = networks.find((n) => n.kind === "servers");
		if (!servers) throw new Error("no servers network");
		expect(networkReach("infra-k8s", servers, {}).reach).toBe("all");
		expect(networkReach("storage", servers, {}).reach).toBe("hosts");
		expect(networkOf("192.168.1.50", networks)?.id).toBe(11);
		expect(networkOf("100.100.1.2", networks)?.kind).toBe("tailnet");
	});

	test("access.networks-from-inventory: no VLANs at all is an empty VLAN list, not a failure", async () => {
		const php = fakePhpipam({
			vlan: { status: 404, body: saved("vlan-none.json") },
		});
		const result = await runNetworkRead(db(), {
			fetch: php.fetch,
			settings: () => SETTINGS,
			now: () => T1,
		});
		expect(result).toEqual({ ok: true, count: 6 });
		expect(
			(await readAccessMap(db())).networks.every((n) => n.vlan === null),
		).toBe(true);
	});

	test("US10.4 access.networks-from-inventory: phpIPAM unreachable keeps the last networks with their time, and records the error", async () => {
		await runNetworkRead(db(), {
			fetch: fakePhpipam().fetch,
			settings: () => SETTINGS,
			now: () => T1,
		});
		const down = fakePhpipam({ sections: new Error("connect ECONNREFUSED") });
		const result = await runNetworkRead(db(), {
			fetch: down.fetch,
			settings: () => SETTINGS,
			now: () => T2,
		});
		expect(result).toEqual({
			ok: false,
			error: "unreachable: connect ECONNREFUSED",
		});
		const map = await readAccessMap(db());
		expect(map.networks).toHaveLength(6);
		expect(map.networks[0]?.readAt).toBe(T1.toISOString());
		expect(map.sync).toEqual({
			lastReadAt: T1.toISOString(),
			lastError: "unreachable: connect ECONNREFUSED",
			lastErrorAt: T2.toISOString(),
		});
		// The next good read clears the error.
		await runNetworkRead(db(), {
			fetch: fakePhpipam().fetch,
			settings: () => SETTINGS,
			now: () => T2,
		});
		expect((await readAccessMap(db())).sync).toEqual({
			lastReadAt: T2.toISOString(),
			lastError: null,
			lastErrorAt: T2.toISOString(),
		});
	});

	test("US10.4 access.networks-from-inventory: a refused key, an unreadable answer or missing settings keep the last networks", async () => {
		const cases: [PhpipamSettings, ReturnType<typeof fakePhpipam>, string][] = [
			[
				SETTINGS,
				fakePhpipam({
					subnets: {
						status: 403,
						body: '{"code":403,"success":false,"message":"Invalid token"}',
					},
				}),
				"HTTP 403 on subnets: Invalid token",
			],
			[
				SETTINGS,
				fakePhpipam({
					subnets: {
						status: 200,
						body: '{"code":200,"success":true,"data":[{"id":"1"}]}',
					},
				}),
				"unreadable subnets answer",
			],
			[{ ...SETTINGS, code: null }, fakePhpipam(), "not configured"],
		];
		for (const [settings, php, error] of cases) {
			const result = await runNetworkRead(db(), {
				fetch: php.fetch,
				settings: () => settings,
				now: () => T2,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toStartWith(error);
			expect((await readAccessMap(db())).networks).toHaveLength(6);
		}
	});
});

describe.skipIf(!adminUrl)("grant host names", () => {
	const ADMIN: Actor = {
		by: "sub-boss",
		admin: true,
		personId: null,
		source: null,
	};

	test("access.role-reaches-by-name: a grant's address takes the name of the registry device seen there; unseen ones stay out", async () => {
		expect(unnamedGrantHosts()).toEqual(["192.168.1.127", "192.168.1.13"]);
		await recordSighting(db(), "sofia", {
			mac: "c8:00:00:00:00:01",
			ip: "192.168.1.13",
			hostname: null,
			at: T1,
		});
		const [row]: { device_id: string }[] =
			await database.client`select device_id from device_macs where mac = 'c8:00:00:00:00:01'`;
		if (!row) throw new Error("no device");
		expect(await grantHostNames(db())).toEqual({});
		await setName(db(), row.device_id, "file-server", ADMIN);
		expect(await grantHostNames(db())).toEqual({
			"192.168.1.13": "file-server",
		});
	});

	/** A Known device with one MAC, named or not; returns its id. */
	async function device(name: string | null, mac: string): Promise<string> {
		const [row]: { id: string }[] =
			await database.client`insert into known_devices (name) values (${name}) returning id`;
		if (!row) throw new Error("no device");
		await database.client`insert into device_macs (mac, device_id) values (${mac}, ${row.id})`;
		return row.id;
	}
	const reserve = (id: string, mac: string, site: string, ip: string) =>
		database.client`insert into site_reservations (mac, site, ip, source, device_id)
			values (${mac}, ${site}, ${ip}, 'registry', ${id})`;
	const sight = (mac: string, site: string, ip: string, at: Date) =>
		database.client`insert into sightings (mac, site, ip, last_seen_at)
			values (${mac}, ${site}, ${ip}, ${at})`;

	test("access.role-reaches-by-name: a named device's reservation names an address first, the lowest site winning; else its newest named sighting", async () => {
		const T3 = new Date("2026-12-28T11:00:00Z");
		// 192.168.1.127: reserved at both sites, and seen later on a third device.
		const sofia = await device("proxmox-sofia", "c8:00:00:00:00:02");
		await reserve(sofia, "c8:00:00:00:00:02", "sofia", "192.168.1.127");
		const london = await device("proxmox", "c8:00:00:00:00:03");
		await reserve(london, "c8:00:00:00:00:03", "london", "192.168.1.127");
		await device("seen-later", "c8:00:00:00:00:04");
		await sight("c8:00:00:00:00:04", "london", "192.168.1.127", T3);
		// 192.168.1.13: an unnamed device's reservation does not count; of the
		// named devices seen there the newest wins, an unnamed newer one aside.
		const nameless = await device(null, "c8:00:00:00:00:05");
		await reserve(nameless, "c8:00:00:00:00:05", "london", "192.168.1.13");
		await device("file-server-2", "c8:00:00:00:00:06");
		await sight("c8:00:00:00:00:06", "london", "192.168.1.13", T2);
		await device(null, "c8:00:00:00:00:07");
		await sight("c8:00:00:00:00:07", "london", "192.168.1.13", T3);

		expect(await grantHostNames(db())).toEqual({
			"192.168.1.127": "proxmox",
			"192.168.1.13": "file-server-2",
		});
	});

	test("access.role-reaches-by-name: naming the grant hosts takes at most two queries, however many hosts there are", async () => {
		let queries = 0;
		const counted = drizzle({
			client: database.client,
			schema,
			logger: { logQuery: () => void queries++ },
		});
		await grantHostNames(counted);
		expect(queries).toBeLessThanOrEqual(2);
	});
});
