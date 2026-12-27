/**
 * The format-3 router report (contracts/router-api.md) against a real
 * Postgres (TEST_DATABASE_URL): parsing, the canonical set hash, and what a
 * report changes. Each test uses its own MACs and addresses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import * as schema from "./db/schema.server";
import {
	type Actor,
	bumpSites,
	setName,
	setReservation,
	setSiteManage,
} from "./registry.server";
import {
	applyReport,
	canonicalHosts,
	hostLine,
	parseReport,
	type Report,
	type RouterHost,
	setHash,
} from "./report.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_report",
	});
	// A managed site of its own, so the host-set tests start from nothing.
	await database.client`insert into sites (id, lan_cidr, manage, mode)
		values ('lab', '10.98.0.0/24', 'manage', 'log'),
		       ('obs', '10.97.0.0/24', 'observe', 'log')`;
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

function report(partial: Partial<Report>): Report {
	return {
		pool: null,
		leases: [],
		hosts: [],
		blocks: [],
		errors: [],
		...partial,
	};
}

function hosts(
	n: number,
	prefix = "10.98.0",
	macs = "02:00:00:00:10",
): RouterHost[] {
	return Array.from({ length: n }, (_, i) => ({
		macs: [`${macs}:${(i + 1).toString(16).padStart(2, "0")}`],
		ip: `${prefix}.${i + 10}`,
		name: null,
	}));
}

/** A jsonb value as the app reads it: drizzle on bun-sql may have stored a JSON string. */
function json(value: unknown): unknown {
	return typeof value === "string" ? JSON.parse(value) : value;
}

interface ConflictRow {
	router_value: unknown;
	registry_value: unknown;
	device_id: string | null;
	dismissed_at: Date | null;
}

async function conflicts(site: string, kind: string): Promise<ConflictRow[]> {
	const rows: ConflictRow[] = await database.client`
		select router_value, registry_value, device_id, dismissed_at
		from sync_conflicts where site = ${site} and kind = ${kind} order by at`;
	return rows.map((r) => ({
		...r,
		router_value: json(r.router_value),
		registry_value: json(r.registry_value),
	}));
}

async function lastSet(site: string) {
	const [row] =
		await database.client`select last_router_set from sites where id = ${site}`;
	return row?.last_router_set ?? null;
}

describe("parseReport", () => {
	test("sync.every-site: every line kind of a format-3 report parses", () => {
		const parsed = parseReport(
			[
				"pool 192.168.8.100 192.168.8.249",
				"lease 46:AE:BB:74:A8:E6 192.168.8.199 Viktors-iPhone",
				"lease aa:bb:cc:dd:ee:09 192.168.8.150 *",
				"host aa:bb:cc:dd:ee:02,aa:bb:cc:dd:ee:01 192.168.8.20 -",
				"host 46:ae:bb:74:a8:e6 192.168.8.199 viktor-iphone",
				"block 46:ae:bb:74:a8:e6 10.0.20.100 tcp/6443 12",
				"error dhcp-test dnsmasq: duplicate dhcp-host IP address 192.168.8.20",
				"",
			].join("\n"),
		);
		expect(parsed).toEqual({
			ok: true,
			report: {
				pool: { start: "192.168.8.100", end: "192.168.8.249" },
				leases: [
					{
						mac: "46:ae:bb:74:a8:e6",
						ip: "192.168.8.199",
						hostname: "Viktors-iPhone",
					},
					{ mac: "aa:bb:cc:dd:ee:09", ip: "192.168.8.150", hostname: null },
				],
				hosts: [
					{
						macs: ["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02"],
						ip: "192.168.8.20",
						name: null,
					},
					{
						macs: ["46:ae:bb:74:a8:e6"],
						ip: "192.168.8.199",
						name: "viktor-iphone",
					},
				],
				blocks: [
					{
						mac: "46:ae:bb:74:a8:e6",
						dst: "10.0.20.100",
						port: "tcp/6443",
						count: 12,
					},
				],
				errors: ["dnsmasq: duplicate dhcp-host IP address 192.168.8.20"],
			},
		});
	});

	test("sync.no-mass-delete: hosts-unreadable stands for the whole host set", () => {
		const parsed = parseReport(
			"hosts-unreadable\nlease aa:bb:cc:dd:ee:09 192.168.8.150 *\n",
		);
		expect(parsed.ok && parsed.report.hosts).toBe("unreadable");
		// No host lines at all is an empty set, not an unreadable one.
		const empty = parseReport("lease aa:bb:cc:dd:ee:09 192.168.8.150 *\n");
		expect(empty.ok && empty.report.hosts).toEqual([]);
	});

	test("role.log-would-block: a malformed line names itself", () => {
		for (const line of [
			"pool 192.168.8.100",
			"pool 192.168.8.100 nope",
			"lease aa:bb:cc:dd:ee 192.168.8.1 x",
			"lease aa:bb:cc:dd:ee:09 192.168.8.300 x",
			"lease aa:bb:cc:dd:ee:09 192.168.8.1",
			"host aa:bb:cc:dd:ee:09, 192.168.8.1 -",
			"host aa:bb:cc:dd:ee:09 192.168.8.1",
			"hosts-unreadable now",
			"block aa:bb:cc:dd:ee:09 10.0.20.1 6443 1",
			"block aa:bb:cc:dd:ee:09 10.0.20.1 tcp/6443 -1",
			"block aa:bb:cc:dd:ee:09 10.0.20.1 tcp/6443 0",
			"block aa:bb:cc:dd:ee:09 10.0.20.1 tcp/6443",
			"error something-else text",
			"flush aa:bb:cc:dd:ee:09",
		]) {
			const parsed = parseReport(`pool 192.168.8.100 192.168.8.249\n${line}\n`);
			expect(parsed).toEqual({ ok: false, line });
		}
	});
});

describe("the set hash", () => {
	const VECTOR =
		"host 46:ae:bb:74:a8:e6 192.168.8.199 viktor-iphone\nhost aa:bb:cc:dd:ee:01,aa:bb:cc:dd:ee:02 192.168.8.20 -\n";

	test("sync.cycle-bound: the agreed vector, from the literal lines, whatever order the router lists them in", () => {
		const expected = createHash("sha256").update(VECTOR).digest("hex");
		// The same hex site-agent's test.sh checks (infra scripts/site-agent).
		expect(expected).toBe(
			"14ed2bee7e9f3f44d21690350e340ec7ca340ae8869ac69fac43930a9fe3414c",
		);
		const parsed = parseReport(
			"host AA:BB:CC:DD:EE:02,aa:bb:cc:dd:ee:01 192.168.8.20 -\nhost 46:ae:bb:74:a8:e6 192.168.8.199 viktor-iphone\n",
		);
		if (!parsed.ok) throw new Error(parsed.line);
		const set = parsed.report.hosts;
		if (set === "unreadable") throw new Error("unreadable");
		expect(setHash(set)).toBe(expected);
		expect(
			canonicalHosts(set)
				.map((h) => `${hostLine(h)}\n`)
				.join(""),
		).toBe(VECTOR);
	});

	test("sync.cycle-bound: the empty set hashes the empty string", () => {
		expect(setHash([])).toBe(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		);
	});
});

describe.skipIf(!adminUrl)("applyReport", () => {
	test("device.sightings: leases on the main LAN become sightings; the guest network's do not (device.no-guest-network)", async () => {
		await applyReport(
			db(),
			"lab",
			report({
				leases: [
					{ mac: "02:00:00:00:01:01", ip: "10.98.0.50", hostname: "laptop" },
					{ mac: "02:00:00:00:01:02", ip: "10.98.9.50", hostname: "guest" },
				],
			}),
		);
		const rows = await database.client`
			select mac::text, site, host(ip) as ip, hostname from sightings
			where mac in ('02:00:00:00:01:01', '02:00:00:00:01:02')`;
		expect(rows).toEqual([
			{
				mac: "02:00:00:00:01:01",
				site: "lab",
				ip: "10.98.0.50",
				hostname: "laptop",
			},
		]);
		const macs =
			await database.client`select mac::text from device_macs where mac = '02:00:00:00:01:02'`;
		expect(macs).toEqual([]);
	});

	test("sync.site-status: a report stores the pool and answers its version, but does not stamp the last sync: only a poll at the current version does", async () => {
		await database.client`update sites set last_sync_at = null where id = 'lab'`;
		const version = await applyReport(
			db(),
			"lab",
			report({ pool: { start: "10.98.0.100", end: "10.98.0.199" } }),
		);
		const [site] = await database.client`
			select host(pool_start) as start, host(pool_end) as end, last_sync_at, version
			from sites where id = 'lab'`;
		expect(site?.start).toBe("10.98.0.100");
		expect(site?.end).toBe("10.98.0.199");
		expect(site?.last_sync_at).toBeNull();
		expect(version).toBe(Number(site?.version));
	});

	test("role.log-would-block: counts add up across reports, per MAC, destination and port", async () => {
		const block = {
			mac: "02:00:00:00:02:01",
			dst: "10.0.20.100",
			port: "tcp/6443",
			count: 3,
		};
		await applyReport(
			db(),
			"lab",
			report({
				blocks: [
					block,
					{ ...block, count: 2 },
					{ ...block, port: "udp/53", count: 1 },
				],
			}),
		);
		await applyReport(
			db(),
			"lab",
			report({ blocks: [{ ...block, count: 4 }] }),
		);
		const rows: { port: string; count: string }[] = await database.client`
			select port, count from would_block
			where site = 'lab' and mac = '02:00:00:00:02:01' order by port`;
		expect(rows.map((r) => [r.port, Number(r.count)])).toEqual([
			["tcp/6443", 9],
			["udp/53", 1],
		]);
	});

	test("sync.never-breaks-dhcp: a rolled-back reservation change is shown as a dhcp_test_failed conflict, once however often the router repeats it", async () => {
		for (let i = 0; i < 2; i++)
			await applyReport(
				db(),
				"lab",
				report({
					errors: ["dnsmasq: duplicate dhcp-host IP address 10.98.0.20"],
				}),
			);
		const rows = await conflicts("lab", "dhcp_test_failed");
		expect(rows.map((r) => r.router_value)).toEqual([
			{ error: "dnsmasq: duplicate dhcp-host IP address 10.98.0.20" },
		]);
	});

	test("sync.no-mass-delete: a report dropping more than 5 reservations is held as one conflict and imports nothing", async () => {
		const full = hosts(30, "10.97.0");
		await applyReport(db(), "obs", report({ hosts: full }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(full));

		const cut = full.slice(6);
		await applyReport(db(), "obs", report({ hosts: cut }));
		await applyReport(db(), "obs", report({ hosts: cut }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(full));
		const held = await conflicts("obs", "mass_delete");
		expect(held).toHaveLength(1);
		expect(held[0]?.router_value).toEqual({ hosts: canonicalHosts(cut) });
		expect(held[0]?.registry_value).toEqual({ hosts: canonicalHosts(full) });

		// An admin who dismisses the conflict confirms that set: the next
		// report with it is stored.
		await database.client`update sync_conflicts set dismissed_at = now() where site = 'obs' and kind = 'mass_delete'`;
		await applyReport(db(), "obs", report({ hosts: cut }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(cut));
		expect(await conflicts("obs", "mass_delete")).toHaveLength(1);
	});

	test("sync.no-mass-delete: dropping over 20% of a small set is held too; up to 20% is not", async () => {
		await database.client`update sites set last_router_set = null where id = 'obs'`;
		await database.client`delete from sync_conflicts where site = 'obs'`;
		const ten = hosts(10, "10.97.0");
		await applyReport(db(), "obs", report({ hosts: ten }));
		await applyReport(db(), "obs", report({ hosts: ten.slice(2) }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(ten.slice(2)));
		const eight = ten.slice(2);
		await applyReport(db(), "obs", report({ hosts: eight.slice(2) }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(eight));
		expect(await conflicts("obs", "mass_delete")).toHaveLength(1);
	});

	/** `n` MACs reserved at lab, one device each, as the registry holds them. */
	async function reserveAtLab(set: readonly RouterHost[]): Promise<void> {
		for (const h of set) {
			const [device] = await database.client`
				insert into known_devices (name) values (null) returning id`;
			for (const mac of h.macs) {
				await database.client`insert into device_macs (mac, device_id) values (${mac}, ${device?.id})`;
				await database.client`insert into site_reservations (mac, site, ip, source)
					values (${mac}, 'lab', ${h.ip}, 'registry')`;
			}
		}
	}

	test("sync.no-mass-delete: at a managed site, sections the agent removed because the registry dropped their reservations are no mass delete", async () => {
		await database.client`update sites set last_router_set = null where id = 'lab'`;
		await database.client`delete from sync_conflicts where site = 'lab'`;
		const twelve = hosts(12, "10.98.0", "02:00:00:00:11");
		await reserveAtLab(twelve);
		await applyReport(db(), "lab", report({ hosts: twelve }));
		expect(await lastSet("lab")).toEqual(canonicalHosts(twelve));

		// An admin clears one reservation and deletes two devices within one
		// poll window; the agent drops their three sections.
		const [cleared, ...deleted] = twelve.slice(0, 3).map((h) => h.macs[0]);
		await database.client`update site_reservations set ip = null where mac = ${cleared ?? ""} and site = 'lab'`;
		for (const mac of deleted)
			await database.client`delete from known_devices where id = (select device_id from device_macs where mac = ${mac ?? ""})`;
		await applyReport(db(), "lab", report({ hosts: twelve.slice(3) }));
		expect(await lastSet("lab")).toEqual(canonicalHosts(twelve.slice(3)));
		expect(await conflicts("lab", "mass_delete")).toEqual([]);

		// The router losing reservations the registry still holds is held.
		await applyReport(db(), "lab", report({ hosts: twelve.slice(6) }));
		expect(await lastSet("lab")).toEqual(canonicalHosts(twelve.slice(3)));
		expect(await conflicts("lab", "mass_delete")).toHaveLength(1);
	});

	test("sync.no-mass-delete: an unreadable host set deletes nothing and is shown once", async () => {
		await database.client`delete from sync_conflicts where site = 'lab'`;
		const before = await lastSet("lab");
		await applyReport(db(), "lab", report({ hosts: "unreadable" }));
		await applyReport(db(), "lab", report({ hosts: "unreadable" }));
		expect(await lastSet("lab")).toEqual(before);
		const held = await conflicts("lab", "mass_delete");
		expect(held.map((r) => r.router_value)).toEqual([{ unreadable: true }]);
	});

	test("sync.registry-wins-ties: a router edit to a registry reservation is shown as overwritten, and the registry keeps its address", async () => {
		await database.client`update sites set last_router_set = null where id = 'lab'`;
		await database.client`delete from sync_conflicts where site = 'lab'`;
		const [device] = await database.client`
			insert into known_devices (name) values ('lab-printer') returning id`;
		await database.client`
			insert into device_macs (mac, device_id) values ('02:00:00:00:03:01', ${device?.id}),
				('02:00:00:00:03:02', ${device?.id})`;
		await database.client`
			insert into site_reservations (mac, site, ip, source)
			values ('02:00:00:00:03:01', 'lab', '10.98.0.60', 'registry'),
			       ('02:00:00:00:03:02', 'lab', '10.98.0.61', 'registry')`;
		// The router agrees on .61 and has never seen .60.
		const agreed: RouterHost = {
			macs: ["02:00:00:00:03:02"],
			ip: "10.98.0.61",
			name: "lab-printer",
		};
		await applyReport(db(), "lab", report({ hosts: [agreed] }));
		expect(await conflicts("lab", "overwritten")).toEqual([]);

		// Within one cycle the registry moves .61 to .62 and someone moves it
		// to .70 in the router's UI.
		await database.client`
			update site_reservations set ip = '10.98.0.62'
			where mac = '02:00:00:00:03:02' and site = 'lab'`;
		await applyReport(
			db(),
			"lab",
			report({ hosts: [{ ...agreed, ip: "10.98.0.70" }] }),
		);
		await applyReport(
			db(),
			"lab",
			report({ hosts: [{ ...agreed, ip: "10.98.0.70" }] }),
		);
		const rows = await conflicts("lab", "overwritten");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.device_id).toBe(device?.id);
		expect(rows[0]?.router_value).toEqual({
			mac: "02:00:00:00:03:02",
			ip: "10.98.0.70",
			name: "lab-printer",
		});
		expect(rows[0]?.registry_value).toEqual({
			mac: "02:00:00:00:03:02",
			ip: "10.98.0.62",
		});
		const [kept] = await database.client`
			select host(ip) as ip from site_reservations
			where mac = '02:00:00:00:03:02' and site = 'lab'`;
		expect(kept?.ip).toBe("10.98.0.62");
	});

	test("sync.registry-wins-ties: a router that has not applied a registry change yet is not a conflict", async () => {
		await database.client`update sites set last_router_set = null where id = 'lab'`;
		await database.client`delete from sync_conflicts where site = 'lab'`;
		const set: RouterHost[] = [
			{ macs: ["02:00:00:00:03:01"], ip: "10.98.0.60", name: "lab-printer" },
		];
		await applyReport(db(), "lab", report({ hosts: set }));
		// The registry moves the reservation; the router still has the old one.
		await database.client`
			update site_reservations set ip = '10.98.0.65'
			where mac = '02:00:00:00:03:01' and site = 'lab'`;
		await applyReport(db(), "lab", report({ hosts: set }));
		expect(await conflicts("lab", "overwritten")).toEqual([]);
	});

	test("site.observe-only: an observed site's host set is stored and never shown as overwritten", async () => {
		await database.client`update sites set last_router_set = null where id = 'obs'`;
		const [device] = await database.client`
			insert into known_devices (name) values ('obs-tv') returning id`;
		await database.client`
			insert into device_macs (mac, device_id) values ('02:00:00:00:04:01', ${device?.id})`;
		await database.client`
			insert into site_reservations (mac, site, ip, source)
			values ('02:00:00:00:04:01', 'obs', '10.97.0.60', 'router')`;
		const set: RouterHost[] = [
			{ macs: ["02:00:00:00:04:01"], ip: "10.97.0.77", name: "TV" },
			{ macs: ["02:00:00:00:04:03"], ip: "10.97.0.78", name: "Radio" },
			// Off the main LAN: not part of the set.
			{ macs: ["02:00:00:00:04:02"], ip: "10.97.9.5", name: null },
		];
		await applyReport(db(), "obs", report({ hosts: set }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(set.slice(0, 2)));
		expect(await conflicts("obs", "overwritten")).toEqual([]);
		// Nothing is imported at an observed site.
		const reserved = await database.client`
			select host(ip) as ip from site_reservations where mac = '02:00:00:00:04:01'`;
		expect(reserved).toEqual([{ ip: "10.97.0.60" }]);
		expect(
			await database.client`select 1 from device_macs where mac = '02:00:00:00:04:03'`,
		).toEqual([]);
	});

	test("sync.every-site: a report and a registry write on the same device do not deadlock (device rows before site rows)", async () => {
		const [device] = await database.client`
			insert into known_devices (name) values ('lab-lock') returning id`;
		await database.client`insert into device_macs (mac, device_id) values ('02:00:00:00:06:01', ${device?.id})`;
		let reporting: Promise<unknown> = Promise.resolve(null);
		// A UI write: the device row first, then every site's version.
		await db().transaction(async (tx) => {
			await tx.execute(
				sql`select id from known_devices where id = ${device?.id} for update`,
			);
			reporting = applyReport(
				db(),
				"lab",
				report({
					pool: { start: "10.98.0.100", end: "10.98.0.199" },
					leases: [
						{ mac: "02:00:00:00:06:01", ip: "10.98.0.66", hostname: "lock" },
					],
				}),
			).catch((error: unknown) => error);
			// Let the report reach the device row this write holds.
			await Bun.sleep(300);
			await bumpSites(tx, "all");
		});
		expect(typeof (await reporting)).toBe("number");
		const [seen] = await database.client`
			select host(ip) as ip from sightings where mac = '02:00:00:00:06:01'`;
		expect(seen?.ip).toBe("10.98.0.66");
	});

	test("retention.unnamed-30-days: the report path expires stale unnamed devices, at most once an hour", async () => {
		const stale = async (mac: string) => {
			const [device] = await database.client`
				insert into known_devices (last_seen_at) values (now() - interval '40 days') returning id`;
			await database.client`insert into device_macs (mac, device_id) values (${mac}, ${device?.id})`;
			return device?.id as string;
		};
		const gone = await stale("02:00:00:00:05:01");
		const hour = 60 * 60 * 1000;
		const later = new Date(Date.now() + 2 * hour);
		await applyReport(db(), "lab", report({}), { now: later });
		const left = async (id: string) =>
			(await database.client`select id from known_devices where id = ${id}`)
				.length;
		expect(await left(gone)).toBe(0);

		const kept = await stale("02:00:00:00:05:02");
		await applyReport(db(), "lab", report({}), {
			now: new Date(later.getTime() + 30 * 60 * 1000),
		});
		expect(await left(kept)).toBe(1);
		await applyReport(db(), "lab", report({}), {
			now: new Date(later.getTime() + 61 * 60 * 1000),
		});
		expect(await left(kept)).toBe(0);
	});
});

/**
 * Two-way sync at a site switched from observe to manage, shaped like
 * Sofia's router (fake MACs): two-MAC sections, a device on two sections,
 * in-pool reservations, generic and taken names, a guest-network section.
 */
describe.skipIf(!adminUrl)("two-way reservation sync", () => {
	const ADMIN: Actor = {
		by: "sub-admin",
		admin: true,
		personId: null,
		source: null,
	};
	const mac = (n: number) =>
		`02:94:00:00:00:${n.toString(16).padStart(2, "0")}`;
	const host = (
		macs: number[],
		ip: string,
		name: string | null,
	): RouterHost => ({ macs: macs.map(mac), ip: `10.94.${ip}`, name });

	/** The router's sections at the first managed sync. */
	const ROUTER: RouterHost[] = [
		host([1, 2], "0.19", "Sony-TV-Hol"), // 1 known, 2 new: joins 1's device
		host([3], "0.10", "rpi-imp"), // 3 and 4: one device on two sections
		host([4], "0.16", "rpi-imp"),
		host([5, 6], "0.205", "anca-imp"), // both new; the name is another device's
		host([7], "0.207", "viktorbarzin-mac"), // a named device keeps its name
		host([8], "0.60", "wlan0"),
		host([9], "0.61", "wlan0"),
		host([10], "0.70", "lwip0"),
		host([11], "0.7", "10-94-0-7"),
		host([12], "0.50", "TY-WR"), // one name, two devices
		host([13], "0.51", "TY-WR"),
		host([14], "0.4", "idrac"), // reserved
		host([15], "0.150", "Emils-Phone"), // inside the pool, leased by another device
		host([16], "0.30", null),
		host([17], "11.9", "RE305"), // the guest network: never imported
	];

	interface Row {
		mac: string;
		ip: string | null;
		source: string;
		device_id: string;
	}
	async function rows(): Promise<Row[]> {
		return database.client`
			select mac::text as mac, host(ip) as ip, source::text as source, device_id
			from site_reservations where site = 'imp' order by mac`;
	}
	async function nameOf(n: number): Promise<string | null> {
		const [row]: { name: string | null }[] = await database.client`
			select k.name from known_devices k join device_macs m on m.device_id = k.id
			where m.mac = ${mac(n)}::macaddr`;
		if (!row) throw new Error(`${mac(n)} has no device`);
		return row.name;
	}
	async function deviceOf(n: number): Promise<string | undefined> {
		const [row]: { device_id: string }[] = await database.client`
			select device_id from device_macs where mac = ${mac(n)}::macaddr`;
		return row?.device_id;
	}
	async function version(): Promise<number> {
		const [row]: { version: string }[] =
			await database.client`select version::text as version from sites where id = 'imp'`;
		return Number(row?.version);
	}
	async function ipOf(n: number): Promise<string | null | undefined> {
		return (await rows()).find((r) => r.mac === mac(n))?.ip;
	}
	async function device(macs: number[], name: string | null): Promise<string> {
		const [row]: { id: string }[] = await database.client`
			insert into known_devices (name) values (${name}) returning id`;
		if (!row) throw new Error("insert returned nothing");
		for (const n of macs)
			await database.client`insert into device_macs (mac, device_id) values (${mac(n)}, ${row.id})`;
		return row.id;
	}

	let router: RouterHost[] = [];
	let tv = "";
	let rpi = "";
	let anca = "";
	let mbp = "";

	beforeAll(async () => {
		if (!adminUrl) return;
		await database.client`insert into sites (id, lan_cidr, manage, mode, pool_start, pool_end, last_router_set)
			values ('imp', '10.94.0.0/24', 'observe', 'log', '10.94.0.100', '10.94.0.254',
				${JSON.stringify(canonicalHosts(ROUTER.slice(0, 3)))}::text::jsonb)`;
		tv = await device([1], null);
		rpi = await device([3, 4], null);
		anca = await device([0x50], "anca-imp");
		mbp = await device([7], "mbp-imp");
		// Another device leased .150 an hour ago.
		await device([0x51], null);
		await database.client`insert into sightings (mac, site, ip, last_seen_at)
			values (${mac(0x51)}, 'imp', '10.94.0.150', now() - interval '1 hour')`;
	});

	test("migrate.router-reservations, outcome.no-lost-reservations: the first managed report imports every main-LAN section, in-pool ones included", async () => {
		await setSiteManage(db(), "imp", "manage", ADMIN);
		const before = await version();
		await applyReport(db(), "imp", report({ hosts: ROUTER }));
		router = ROUTER;

		const got = await rows();
		const lan = ROUTER.filter((h) => h.ip.startsWith("10.94.0."));
		expect(got.map((r) => [r.mac, r.ip])).toEqual(
			lan
				.flatMap((h) => h.macs.map((m) => [m, h.ip]))
				.sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
		);
		expect(got.every((r) => r.source === "router")).toBe(true);
		expect(new Set(got.map((r) => r.ip)).size).toBe(lan.length);
		// The guest-network section is left alone.
		expect(await deviceOf(17)).toBeUndefined();
		expect(await ipOf(15)).toBe("10.94.0.150");
		expect(await version()).toBeGreaterThan(before);
		expect(await conflicts("imp", "refused")).toEqual([]);
		expect(await conflicts("imp", "overwritten")).toEqual([]);
		expect(await lastSet("imp")).toEqual(canonicalHosts(lan));
	});

	test("reservation.one-per-mac-per-site: a two-MAC section is one device with two rows on one address; its new MAC joins the device that owns the known one", async () => {
		expect(await deviceOf(2)).toBe(tv);
		const both = (await rows()).filter((r) => r.ip === "10.94.0.19");
		expect(both.map((r) => [r.mac, r.device_id])).toEqual([
			[mac(1), tv],
			[mac(2), tv],
		]);
		// Two new MACs in one section make one new device.
		const pair = await deviceOf(5);
		expect(pair).toBeDefined();
		expect(await deviceOf(6)).toBe(pair);
		expect(pair).not.toBe(anca);
	});

	test("sync.import-names: a unique, telling router name becomes the name of a device that has none", async () => {
		expect(await nameOf(1)).toBe("sony-tv-hol");
		// One device on two sections with one name.
		expect(await nameOf(3)).toBe("rpi-imp");
		expect([await deviceOf(3), await deviceOf(4)]).toEqual([rpi, rpi]);
		expect(await nameOf(15)).toBe("emils-phone");
		// An existing name is kept.
		expect(await nameOf(7)).toBe("mbp-imp");
		expect(await deviceOf(7)).toBe(mbp);
		// Generic, lwip0, IP-shaped, on two devices, reserved, or none.
		for (const n of [8, 9, 10, 11, 12, 13, 14, 16])
			expect(await nameOf(n)).toBeNull();
	});

	test("sync.import-names, merge.never-automatic: a router name another device has leaves the section's device unnamed, with a merge suggestion", async () => {
		const pair = await deviceOf(5);
		expect(await nameOf(5)).toBeNull();
		const suggestions: { target_id: string; evidence: string[] }[] =
			await database.client`
				select target_id, evidence from merge_suggestions where device_id = ${pair ?? ""}`;
		expect(suggestions).toEqual([
			{
				target_id: anca,
				evidence: ["router reservation name anca-imp at imp"],
			},
		]);
		expect(await deviceOf(5)).not.toBe(anca);
	});

	test("outcome.no-lost-reservations: clearing an imported device's name keeps the reservation it brought from the router", async () => {
		const id = (await deviceOf(15)) ?? "";
		await database.client`update known_devices set name = null where id = ${id}`;
		await setName(db(), id, "emils-phone", ADMIN);
		await setName(db(), id, null, ADMIN);
		expect(await ipOf(15)).toBe("10.94.0.150");
		await setName(db(), id, "emils-phone", ADMIN);
	});

	test("sync.every-site: a reservation added in the router's UI is imported onto a new device", async () => {
		const before = await version();
		router = [...router, host([0x20], "0.80", "new-cam")];
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(0x20)).toBe("10.94.0.80");
		expect(await nameOf(0x20)).toBe("new-cam");
		expect(await version()).toBeGreaterThan(before);
	});

	test("sync.every-site: a reservation moved in the router's UI while the registry kept it is imported", async () => {
		router = router.map((h) =>
			h.macs[0] === mac(0x20) ? { ...h, ip: "10.94.0.81" } : h,
		);
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(0x20)).toBe("10.94.0.81");
		expect(await conflicts("imp", "overwritten")).toEqual([]);
	});

	test("sync.registry-wins-ties: a reservation changed on both sides within one cycle keeps the registry's and shows the router's as overwritten", async () => {
		await setReservation(db(), mac(0x20), "imp", "10.94.0.82", ADMIN);
		router = router.map((h) =>
			h.macs[0] === mac(0x20) ? { ...h, ip: "10.94.0.83" } : h,
		);
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(0x20)).toBe("10.94.0.82");
		const rowsOver = await conflicts("imp", "overwritten");
		expect(rowsOver.map((r) => [r.router_value, r.registry_value])).toEqual([
			[
				{ mac: mac(0x20), ip: "10.94.0.83", name: "new-cam" },
				{ mac: mac(0x20), ip: "10.94.0.82" },
			],
		]);
	});

	test("sync.every-site: a reservation deleted in the router's UI is deleted in the registry", async () => {
		router = router.filter((h) => h.macs[0] !== mac(16));
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(16)).toBeUndefined();
	});

	test("sync.cycle-bound: a registry change the router has not applied yet imports nothing", async () => {
		const before = await version();
		await setReservation(db(), mac(8), "imp", "10.94.0.90", ADMIN);
		await database.client`delete from known_devices where id = ${(await deviceOf(9)) ?? ""}`;
		const bumped = await version();
		expect(bumped).toBeGreaterThan(before);
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(8)).toBe("10.94.0.90");
		// A device the registry deleted is not made again from the router's old section.
		expect(await deviceOf(9)).toBeUndefined();
		expect(await version()).toBe(bumped);
	});

	test("sync.reject-clash: a router edit onto an address another device holds is refused and shown", async () => {
		await database.client`delete from sync_conflicts where site = 'imp'`;
		router = router.map((h) =>
			h.macs[0] === mac(11) ? { ...h, ip: "10.94.0.10" } : h,
		);
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await ipOf(11)).toBe("10.94.0.7");
		const refused = await conflicts("imp", "refused");
		expect(refused).toHaveLength(1);
		expect(refused[0]?.router_value).toEqual({
			mac: mac(11),
			ip: "10.94.0.10",
			name: "10-94-0-7",
		});
		expect(refused[0]?.device_id).toBe((await deviceOf(11)) ?? "");
	});

	test("merge.never-automatic: a section holding MACs of two devices is refused, and the devices stay apart", async () => {
		await database.client`delete from sync_conflicts where site = 'imp'`;
		router = router
			.filter((h) => h.macs[0] !== mac(13))
			.map((h) =>
				h.macs[0] === mac(12) ? { ...h, macs: [mac(12), mac(13)] } : h,
			);
		await applyReport(db(), "imp", report({ hosts: router }));
		expect(await deviceOf(12)).not.toBe(await deviceOf(13));
		expect(await ipOf(13)).toBe("10.94.0.51");
		expect(await conflicts("imp", "refused")).toHaveLength(1);
	});

	test("sync.no-mass-delete: with a last set, a report dropping many reserved MACs is held and deletes nothing", async () => {
		const before = (await rows()).length;
		const kept = await lastSet("imp");
		await applyReport(db(), "imp", report({ hosts: router.slice(8) }));
		expect((await rows()).length).toBe(before);
		expect(await lastSet("imp")).toEqual(kept);
		expect(await conflicts("imp", "mass_delete")).toHaveLength(1);
	});
});

describe.skipIf(!adminUrl)("a site switched back to manage", () => {
	const ADMIN: Actor = {
		by: "sub-admin",
		admin: true,
		personId: null,
		source: null,
	};
	const mac = (n: number) =>
		`02:93:00:00:00:${n.toString(16).padStart(2, "0")}`;
	const host = (n: number, ip: string): RouterHost => ({
		macs: [mac(n)],
		ip: `10.93.0.${ip}`,
		name: null,
	});
	async function ipOf(n: number): Promise<string | null | undefined> {
		const [row]: { ip: string | null }[] = await database.client`
			select host(ip) as ip from site_reservations
			where site = 'back' and mac = ${mac(n)}::macaddr`;
		return row?.ip;
	}

	test("sync.every-site: router edits made while the site was observed are imported when it is managed again, deletes included, with no conflict", async () => {
		await database.client`insert into sites (id, lan_cidr, manage, mode)
			values ('back', '10.93.0.0/24', 'observe', 'log')`;
		await setSiteManage(db(), "back", "manage", ADMIN);
		const same = [host(3, "12"), host(4, "13"), host(6, "14"), host(7, "15")];
		const first = [host(1, "10"), host(2, "11"), ...same];
		await applyReport(db(), "back", report({ hosts: first }));
		expect(await ipOf(1)).toBe("10.93.0.10");

		await setSiteManage(db(), "back", "observe", ADMIN);
		// While observed: 1 moves, 2 is deleted, and a new device takes 2's address.
		const edited = [host(1, "20"), host(5, "11"), ...same];
		await applyReport(db(), "back", report({ hosts: edited }));
		await setSiteManage(db(), "back", "manage", ADMIN);
		await applyReport(db(), "back", report({ hosts: edited }));

		expect(await ipOf(1)).toBe("10.93.0.20");
		expect(await ipOf(2)).toBeUndefined();
		expect(await ipOf(5)).toBe("10.93.0.11");
		expect(await ipOf(3)).toBe("10.93.0.12");
		const open: { kind: string }[] = await database.client`
			select kind::text as kind from sync_conflicts where site = 'back'`;
		expect(open).toEqual([]);
	});
});
