/**
 * What other systems read from the registry (contracts/consumers.md): the
 * names phpipam-import publishes to DNS, and the MAC table behind
 * ClickHouse's `devices_by_mac` dictionary. Both are TSV with a header line;
 * each endpoint takes only its own consumer's bearer token
 * (consumer.cluster-only).
 */
import { and, eq, isNotNull, or, sql } from "drizzle-orm";

import {
	deviceMacs,
	knownDevices,
	people,
	sightings,
	siteReservations,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";

type Conn = Db | Tx;

/** A TSV answer for a consumer. */
export function tsv(body: string): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"content-type": "text/tab-separated-values; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

/** A field with no tab or line break in it. */
const field = (value: string | null) => (value ?? "").replace(/[\t\r\n]/g, " ");

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function table(header: readonly string[], rows: readonly string[][]): string {
	return [header, ...rows].map((r) => `${r.join("\t")}\n`).join("");
}

/**
 * `GET /api/registry/names`: `name site ip macs`, one row per named Known
 * device at the site it was seen at last (inventory.names-from-registry).
 * The address is the device's reservation there (of its most recently seen
 * MAC that has one), else its newest sighting there
 * (name.resolves-last-seen); a device with neither is left out. Sorted by
 * name.
 */
export async function registryNames(db: Conn): Promise<string> {
	const rows = await db
		.select({
			name: knownDevices.name,
			site: knownDevices.lastSite,
			ip: sql<string | null>`coalesce(
				(select host(r.ip) from ${siteReservations} r
					join ${deviceMacs} m on m.mac = r.mac
					left join ${sightings} s on s.mac = r.mac and s.site = r.site
					where m.device_id = ${knownDevices.id} and r.site = ${knownDevices.lastSite}
						and r.ip is not null
					order by s.last_seen_at desc nulls last, r.mac limit 1),
				(select host(s.ip) from ${sightings} s
					join ${deviceMacs} m on m.mac = s.mac
					where m.device_id = ${knownDevices.id} and s.site = ${knownDevices.lastSite}
					order by s.last_seen_at desc, s.mac limit 1))`,
			macs: sql<string>`(select string_agg(m.mac::text, ',' order by m.mac)
				from ${deviceMacs} m where m.device_id = ${knownDevices.id})`,
		})
		.from(knownDevices)
		.where(and(isNotNull(knownDevices.name), isNotNull(knownDevices.lastSite)));
	const out: string[][] = [];
	for (const r of rows)
		if (r.name !== null && r.site !== null && r.ip !== null)
			out.push([field(r.name), field(r.site), r.ip, field(r.macs)]);
	out.sort((a, b) => byteOrder(a[0] ?? "", b[0] ?? ""));
	return table(["name", "site", "ip", "macs"], out);
}

/**
 * `GET /api/registry/macs.tsv`: `mac device owner`, one row per MAC of a
 * Known device that has a name or an owner, empty fields where it has
 * neither; sorted by MAC (logs.resolve-at-query).
 */
export async function macsTsv(db: Conn): Promise<string> {
	const rows = await db
		.select({
			mac: deviceMacs.mac,
			device: knownDevices.name,
			owner: people.name,
		})
		.from(deviceMacs)
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.leftJoin(people, eq(people.id, knownDevices.ownerId))
		.where(or(isNotNull(knownDevices.name), isNotNull(knownDevices.ownerId)));
	const out = rows
		.map((r) => [r.mac, field(r.device), field(r.owner)])
		.sort((a, b) => byteOrder(a[0] ?? "", b[0] ?? ""));
	return table(["mac", "device", "owner"], out);
}
