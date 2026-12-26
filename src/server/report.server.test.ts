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
import { bumpSites } from "./registry.server";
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

		// Someone moves .61 to .70 in the router's UI.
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
			ip: "10.98.0.61",
		});
		const [kept] = await database.client`
			select host(ip) as ip from site_reservations
			where mac = '02:00:00:00:03:02' and site = 'lab'`;
		expect(kept?.ip).toBe("10.98.0.61");
	});

	test("sync.registry-wins-ties: a router that has not applied a registry change yet is not a conflict", async () => {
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
			// Off the main LAN: not part of the set.
			{ macs: ["02:00:00:00:04:02"], ip: "10.97.9.5", name: null },
		];
		await applyReport(db(), "obs", report({ hosts: set }));
		expect(await lastSet("obs")).toEqual(canonicalHosts(set.slice(0, 1)));
		expect(await conflicts("obs", "overwritten")).toEqual([]);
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
