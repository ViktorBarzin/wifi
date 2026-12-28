/**
 * The Device registry domain against a real Postgres (TEST_DATABASE_URL),
 * migrated with the app's own migrations. Each test uses its own MACs; the
 * reservation tests use a small site of their own, so the addresses they
 * expect do not depend on the other tests.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import * as schema from "./db/schema.server";
import {
	type Actor,
	actorFor,
	applyRole,
	bumpSites,
	claim,
	createPerson,
	deleteDevice,
	deletePerson,
	dismissConflict,
	dismissSuggestion,
	expireUnnamed,
	findDeviceByIp,
	isGenericHostname,
	listConflicts,
	listKnownDevices,
	listPeople,
	listSites,
	listSuggestions,
	loadDevice,
	type ModelEvidence,
	merge,
	type NameChecker,
	personForUser,
	recordConflict,
	recordSighting,
	recordSightings,
	recordWouldBlock,
	registryNameChecker,
	setName,
	setOwner,
	setOwnRole,
	setReservation,
	setRole,
	setSiteManage,
	setSiteMode,
	setTailnetNode,
	suggestMerges,
	updatePerson,
} from "./registry.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_registry",
	});
	// A small managed site: hosts .1 to .14, the pool .8 to .14, so a
	// reservation outside the pool is .2 to .7.
	await database.client`insert into sites (id, lan_cidr, manage, mode, pool_start, pool_end)
		values ('tiny', '10.99.0.0/28', 'manage', 'log', '10.99.0.8', '10.99.0.14')`;
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const ADMIN: Actor = {
	by: "sub-admin",
	admin: true,
	personId: null,
	source: null,
};
const MIN = 60_000;
const t0 = new Date("2026-12-20T10:00:00Z");
const after = (minutes: number) => new Date(t0.getTime() + minutes * MIN);

async function deviceIdOf(mac: string): Promise<string> {
	const rows: { device_id: string }[] =
		await database.client`select device_id from device_macs where mac = ${mac}::macaddr`;
	const id = rows[0]?.device_id;
	if (!id) throw new Error(`${mac} has no device`);
	return id;
}

async function sightAt(
	site: string,
	mac: string,
	ip: string,
	at = t0,
	hostname: string | null = null,
): Promise<string> {
	await recordSighting(db(), site, { mac, ip, hostname, at });
	return deviceIdOf(mac);
}

async function deviceView(id: string) {
	const [view] = await listKnownDevices(db(), { ids: [id] });
	if (!view) throw new Error(`no device ${id}`);
	return view;
}

async function versions(): Promise<Record<string, number>> {
	return Object.fromEntries(
		(await listSites(db())).map((s) => [s.id, s.version]),
	);
}

const member = (sub: string) => ({
	sub,
	username: sub,
	member: true,
	admin: false,
});

describe.skipIf(!adminUrl)("Known devices and sightings", () => {
	test("device.auto-record-main-lan: an unknown MAC on a main LAN becomes one unnamed Known device", async () => {
		const result = await recordSighting(db(), "london", {
			mac: "a1:00:00:00:00:01",
			ip: "192.168.8.30",
			hostname: "laptop",
			at: t0,
		});
		expect(result).toMatchObject({ recorded: true, created: true });
		const again = await recordSighting(db(), "london", {
			mac: "a1:00:00:00:00:01",
			ip: "192.168.8.31",
			hostname: "laptop",
			at: after(1),
		});
		expect(again).toMatchObject({ recorded: true, created: false });
		const id = await deviceIdOf("a1:00:00:00:00:01");
		const view = await deviceView(id);
		expect(view).toMatchObject({
			name: null,
			owner: null,
			role: null,
			lastSite: "london",
			macs: [{ mac: "a1:00:00:00:00:01", extender: null }],
		});
		expect(view.sightings).toEqual([
			{
				mac: "a1:00:00:00:00:01",
				site: "london",
				ip: "192.168.8.31",
				hostname: "laptop",
				lastSeenAt: after(1).toISOString(),
			},
		]);
	});

	test("device.no-guest-network: a MAC seen only on a guest network is not recorded", async () => {
		const result = await recordSighting(db(), "london", {
			mac: "a1:00:00:00:00:02",
			ip: "192.168.9.40",
			hostname: "guest",
			at: t0,
		});
		expect(result).toEqual({ recorded: false });
		const rows: unknown[] =
			await database.client`select 1 from device_macs where mac = 'a1:00:00:00:00:02'`;
		expect(rows).toEqual([]);
	});

	test("device.sightings, device.last-seen-site: one sighting per MAC per site; last seen is the newest", async () => {
		const id = await sightAt("london", "a1:00:00:00:00:03", "192.168.8.33", t0);
		await sightAt("sofia", "a1:00:00:00:00:03", "192.168.1.33", after(10));
		// A report that arrives late about an older London sighting does not move it back.
		await sightAt("london", "a1:00:00:00:00:03", "192.168.8.33", after(5));
		const view = await deviceView(id);
		expect(view.lastSite).toBe("sofia");
		expect(view.lastSeenAt).toBe(after(10).toISOString());
		expect(view.sightings.map((s) => [s.site, s.ip])).toEqual([
			["sofia", "192.168.1.33"],
			["london", "192.168.8.33"],
		]);
	});

	test("findDeviceByIp: the site whose main LAN holds the address, then its newest sighting there", async () => {
		await sightAt("sofia", "a1:00:00:00:00:04", "192.168.1.44", t0);
		await sightAt("sofia", "a1:00:00:00:00:05", "192.168.1.44", after(3));
		const found = await findDeviceByIp(db(), "192.168.1.44");
		expect(found).toMatchObject({
			mac: "a1:00:00:00:00:05",
			site: "sofia",
			ip: "192.168.1.44",
		});
		expect(found?.device.id).toBe(await deviceIdOf("a1:00:00:00:00:05"));
		expect(await findDeviceByIp(db(), "192.168.9.40")).toBeNull();
		expect(await findDeviceByIp(db(), "192.168.1.250")).toBeNull();
		expect(await findDeviceByIp(db(), "not-an-ip")).toBeNull();
	});

	test("device.tailnet-link: an admin links and unlinks a tailnet node", async () => {
		const id = await sightAt("london", "a1:00:00:00:00:06", "192.168.8.36");
		await setTailnetNode(db(), id, 42, ADMIN);
		expect((await deviceView(id)).tailnetNodeId).toBe(42);
		await setTailnetNode(db(), id, null, ADMIN);
		expect((await deviceView(id)).tailnetNodeId).toBeNull();
		await expect(
			setTailnetNode(db(), id, 43, { ...ADMIN, admin: false }),
		).rejects.toMatchObject({ status: 403 });
	});
});

describe.skipIf(!adminUrl)("Site reservations", () => {
	test("reservation.unnamed-dynamic: an unnamed device gets no reservation", async () => {
		const id = await sightAt("tiny", "b1:00:00:00:00:01", "10.99.0.9");
		expect((await deviceView(id)).reservations).toEqual([]);
	});

	test("reservation.auto-for-named, reservation.outside-pool: naming reserves outside the pool, and the reservation stays", async () => {
		// Holds .9 (in the pool) and was unnamed: naming it picks .2, the first free host outside the pool.
		const id = await deviceIdOf("b1:00:00:00:00:01");
		const before = await versions();
		await setName(db(), id, "tiny-printer", ADMIN);
		expect((await deviceView(id)).reservations).toEqual([
			{
				mac: "b1:00:00:00:00:01",
				site: "tiny",
				ip: "10.99.0.2",
				source: "registry",
			},
		]);
		expect((await versions()).tiny).toBeGreaterThan(before.tiny ?? 0);
		// A later visit at another address keeps the reservation.
		await sightAt("tiny", "b1:00:00:00:00:01", "10.99.0.10", after(1));
		expect((await deviceView(id)).reservations.map((r) => r.ip)).toEqual([
			"10.99.0.2",
		]);
	});

	test("reservation.auto-for-named: a named device keeps its current address when it is outside the pool and free", async () => {
		const id = await sightAt("tiny", "b1:00:00:00:00:02", "10.99.0.5");
		await setName(db(), id, "tiny-tv", ADMIN);
		expect((await deviceView(id)).reservations.map((r) => r.ip)).toEqual([
			"10.99.0.5",
		]);
	});

	test("reservation.auto-for-named: a new MAC of a named device is reserved the first time it is seen there", async () => {
		const id = await deviceIdOf("b1:00:00:00:00:02");
		// .3 is free; .4 is in use by an unnamed device's sighting.
		await sightAt("tiny", "b1:00:00:00:00:04", "10.99.0.4");
		await database.client`insert into device_macs (mac, device_id) values ('b1:00:00:00:00:03', ${id})`;
		await sightAt("tiny", "b1:00:00:00:00:03", "10.99.0.4", after(2));
		const reserved = (await deviceView(id)).reservations;
		expect(reserved.map((r) => [r.mac, r.ip])).toEqual([
			["b1:00:00:00:00:02", "10.99.0.5"],
			["b1:00:00:00:00:03", "10.99.0.3"],
		]);
	});

	test("reservation.pending-when-full: no free address leaves the reservation pending, and a later sighting retries", async () => {
		// .2 .3 .5 are reserved and .4 is in use; fill .6 and .7 with sightings.
		await sightAt("tiny", "b1:00:00:00:00:06", "10.99.0.6");
		await sightAt("tiny", "b1:00:00:00:00:07", "10.99.0.7");
		const id = await sightAt("tiny", "b1:00:00:00:00:08", "10.99.0.11");
		await setName(db(), id, "tiny-lamp", ADMIN);
		expect((await deviceView(id)).reservations).toEqual([
			{
				mac: "b1:00:00:00:00:08",
				site: "tiny",
				ip: null,
				source: "registry",
			},
		]);
		// .7's device leaves the registry: its address is free again.
		await deleteDevice(db(), await deviceIdOf("b1:00:00:00:00:07"), ADMIN);
		await sightAt("tiny", "b1:00:00:00:00:08", "10.99.0.11", after(3));
		expect((await deviceView(id)).reservations.map((r) => r.ip)).toEqual([
			"10.99.0.7",
		]);
	});

	test("reservation.pending-when-full: a site whose pool is unknown gets pending reservations", async () => {
		await database.client`insert into sites (id, lan_cidr, manage, mode)
			values ('nopool', '10.98.0.0/24', 'manage', 'log')`;
		const id = await sightAt("nopool", "b1:00:00:00:00:09", "10.98.0.20");
		await setName(db(), id, "nopool-cam", ADMIN);
		expect((await deviceView(id)).reservations.map((r) => r.ip)).toEqual([
			null,
		]);
	});

	test("site.observe-only: a named device seen at an observed site gets no reservation there", async () => {
		const id = await sightAt("sofia", "b1:00:00:00:00:0a", "192.168.1.60");
		const before = (await versions()).sofia ?? 0;
		await setName(db(), id, "sofia-speaker", ADMIN);
		await sightAt("sofia", "b1:00:00:00:00:0a", "192.168.1.60", after(5));
		expect((await deviceView(id)).reservations).toEqual([]);
		// Every device write still bumps every site (the presence own lines may change).
		expect((await versions()).sofia).toBeGreaterThan(before);
	});

	test("reservation.one-per-mac-per-site: an admin sets a reservation; an address another MAC holds is refused", async () => {
		const id = await sightAt("tiny", "b1:00:00:00:00:0b", "10.99.0.12");
		await setName(db(), id, "tiny-hub", ADMIN);
		await expect(
			setReservation(db(), "b1:00:00:00:00:0b", "tiny", "10.99.0.2", ADMIN),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			setReservation(db(), "b1:00:00:00:00:0b", "tiny", "10.99.0.9", ADMIN),
		).rejects.toMatchObject({ status: 422 });
		await expect(
			setReservation(db(), "b1:00:00:00:00:0b", "sofia", "192.168.1.70", ADMIN),
		).rejects.toMatchObject({ status: 409 });
		await setReservation(db(), "b1:00:00:00:00:0b", "tiny", null, ADMIN);
		expect((await deviceView(id)).reservations).toEqual([]);
	});
});

describe.skipIf(!adminUrl)("Names", () => {
	test("name.unique: a name another device has or a reserved name is refused", async () => {
		const a = await sightAt("london", "c1:00:00:00:00:01", "192.168.8.41");
		const b = await sightAt("london", "c1:00:00:00:00:02", "192.168.8.42");
		expect(await setName(db(), a, "kitchen-tablet", ADMIN)).toEqual({
			changed: true,
		});
		expect(await setName(db(), a, "kitchen-tablet", ADMIN)).toEqual({
			changed: false,
		});
		await expect(
			setName(db(), b, "kitchen-tablet", ADMIN),
		).rejects.toMatchObject({ status: 409 });
		await expect(setName(db(), b, "wpad", ADMIN)).rejects.toMatchObject({
			status: 409,
		});
		await expect(setName(db(), b, "Tablet", ADMIN)).rejects.toMatchObject({
			status: 422,
		});
	});

	test("name.no-site-suffix: a name that names a site is stored as given", async () => {
		const id = await sightAt("london", "c1:00:00:00:00:04", "192.168.8.44");
		expect(await setName(db(), id, "tablet-london", ADMIN)).toEqual({
			changed: true,
		});
		expect((await deviceView(id)).name).toBe("tablet-london");
	});

	test("name.unique: the live zone check is injectable and refuses a name the zone holds", async () => {
		const b = await deviceIdOf("c1:00:00:00:00:02");
		const zone = { taken: async (name: string) => name === "nas" };
		const checker: NameChecker = registryNameChecker(zone);
		await expect(setName(db(), b, "nas", ADMIN, checker)).rejects.toMatchObject(
			{ status: 409 },
		);
		expect(await setName(db(), b, "nas-2", ADMIN, checker)).toEqual({
			changed: true,
		});
	});

	test("clearing a name removes the device's reservations", async () => {
		const id = await sightAt("tiny", "c1:00:00:00:00:03", "10.99.0.13");
		await deleteDevice(db(), await deviceIdOf("b1:00:00:00:00:06"), ADMIN);
		await setName(db(), id, "tiny-fan", ADMIN);
		expect((await deviceView(id)).reservations.map((r) => r.ip)).toEqual([
			"10.99.0.6",
		]);
		await setName(db(), id, null, ADMIN);
		expect(await deviceView(id)).toMatchObject({
			name: null,
			reservations: [],
		});
	});
});

describe.skipIf(!adminUrl)("People and editing", () => {
	test("owner.people-list: people are created, edited, listed and deleted; a user gets one person", async () => {
		const p = await createPerson(db(), { name: "Emil" }, ADMIN);
		await updatePerson(db(), p.id, { haPersonSofia: "person.emil" }, ADMIN);
		expect((await listPeople(db())).find((x) => x.id === p.id)).toEqual({
			id: p.id,
			name: "Emil",
			authSub: null,
			haPersonSofia: "person.emil",
			haPersonLondon: null,
			devices: 0,
		});
		await expect(
			createPerson(db(), { name: "Emil" }, ADMIN),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			createPerson(db(), { name: "Someone" }, { ...ADMIN, admin: false }),
		).rejects.toMatchObject({ status: 403 });
		const first = await personForUser(db(), "sub-emil", "Emil");
		expect(first.name).toBe("Emil-2");
		expect(await personForUser(db(), "sub-emil", "Emil")).toEqual(first);
		await deletePerson(db(), p.id, ADMIN);
		expect((await listPeople(db())).some((x) => x.id === p.id)).toBe(false);
	});

	test("edit.other-roles-admin-only, edit.admin-all: only an admin sets a role, an owner or a site's mode", async () => {
		const id = await sightAt("london", "d1:00:00:00:00:01", "192.168.8.51");
		const person = await createPerson(db(), { name: "Dora" }, ADMIN);
		const nonAdmin: Actor = {
			by: "sub-dora",
			admin: false,
			personId: person.id,
			source: null,
		};
		await expect(setRole(db(), id, "media", nonAdmin)).rejects.toMatchObject({
			status: 403,
		});
		await expect(setOwner(db(), id, person.id, nonAdmin)).rejects.toMatchObject(
			{ status: 403 },
		);
		await expect(
			setSiteMode(db(), "sofia", "enforce", nonAdmin),
		).rejects.toMatchObject({ status: 403 });
		expect(await setRole(db(), id, "media", ADMIN)).toEqual({ changed: true });
		expect(await setRole(db(), id, "media", ADMIN)).toEqual({ changed: false });
		await setOwner(db(), id, person.id, ADMIN);
		expect((await deviceView(id)).owner).toEqual({
			id: person.id,
			name: "Dora",
		});
	});

	test("role.site-mode, site.observe-only: an admin sets each site's mode and management on its own", async () => {
		const before = await versions();
		await setSiteMode(db(), "sofia", "enforce", ADMIN);
		await setSiteManage(db(), "sofia", "manage", ADMIN);
		const sites = await listSites(db());
		expect(sites.find((s) => s.id === "sofia")).toMatchObject({
			mode: "enforce",
			manage: "manage",
		});
		expect(sites.find((s) => s.id === "london")).toMatchObject({
			mode: "enforce",
			manage: "manage",
		});
		expect((await versions()).sofia).toBe((before.sofia ?? 0) + 2);
		await setSiteMode(db(), "sofia", "log", ADMIN);
		await setSiteManage(db(), "sofia", "observe", ADMIN);
	});

	test("edit.owner-names-merges: an owner renames their own device, not someone else's", async () => {
		const dora = await personForUser(db(), "sub-dora", "Dora");
		const doraActor = await actorFor(db(), member("sub-dora"), null);
		expect(doraActor.personId).toBe(dora.id);
		const mine = await sightAt("london", "d1:00:00:00:00:02", "192.168.8.52");
		const theirs = await deviceIdOf("d1:00:00:00:00:01");
		await setOwner(db(), mine, dora.id, ADMIN);
		await setName(db(), mine, "dora-phone", doraActor);
		expect((await deviceView(mine)).name).toBe("dora-phone");
		await expect(
			setName(db(), theirs, "dora-thing", doraActor),
		).rejects.toMatchObject({ status: 403 });
	});

	test("edit.claim-unowned: a person claims an unowned device with no role or their own role, nothing else", async () => {
		const free = await sightAt("london", "d1:00:00:00:00:03", "192.168.8.53");
		const ownRole = await sightAt(
			"london",
			"d1:00:00:00:00:04",
			"192.168.8.54",
		);
		const otherRole = await sightAt(
			"london",
			"d1:00:00:00:00:05",
			"192.168.8.55",
		);
		await setRole(db(), ownRole, "storage", ADMIN);
		await setRole(db(), otherRole, "media", ADMIN);
		const fay = member("sub-fay");
		await claim(db(), fay, free, null);
		await claim(db(), fay, ownRole, null);
		const fayPerson = await personForUser(db(), "sub-fay", "sub-fay");
		expect((await deviceView(free)).owner?.id).toBe(fayPerson.id);
		expect((await deviceView(ownRole)).owner?.id).toBe(fayPerson.id);
		await expect(claim(db(), fay, otherRole, null)).rejects.toMatchObject({
			status: 403,
		});
		// Already owned: someone else cannot claim it.
		await expect(
			claim(db(), member("sub-gus"), free, null),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			claim(
				db(),
				{ sub: "x", username: "x", member: false, admin: false },
				otherRole,
				null,
			),
		).rejects.toMatchObject({ status: 403 });
	});

	test("edit.own-role-self-service: at any site a person sets their own role or guest and becomes owner if none", async () => {
		const id = await sightAt("sofia", "d1:00:00:00:00:06", "192.168.1.56");
		const hal = member("sub-hal");
		await setOwnRole(db(), hal, id, "storage", null);
		const view = await deviceView(id);
		expect(view.role).toBe("storage");
		expect(view.owner?.name).toBe("sub-hal");
		await expect(
			setOwnRole(db(), hal, id, "admin", null),
		).rejects.toMatchObject({ status: 403 });
		await setOwnRole(db(), hal, id, null, null);
		expect((await deviceView(id)).role).toBeNull();
		// An owned device keeps its owner when someone else sets their role on it.
		await setOwnRole(db(), member("sub-ivy"), id, "storage", null);
		expect((await deviceView(id)).owner?.name).toBe("sub-hal");
	});
});

describe.skipIf(!adminUrl)("Merges", () => {
	test("merge.suggest: the same announced hostname suggests the named device, a generic one does not", async () => {
		const target = await sightAt(
			"london",
			"e1:00:00:00:00:01",
			"192.168.8.61",
			t0,
			"Viktors-iPhone",
		);
		await setName(db(), target, "viktor-iphone", ADMIN);
		const fresh = await sightAt(
			"sofia",
			"e1:00:00:00:00:02",
			"192.168.1.61",
			after(60),
			"viktors-iphone",
		);
		const suggestions = await listSuggestions(db());
		const mine = suggestions.filter((s) => s.device.id === fresh);
		expect(mine.map((s) => [s.target.id, s.evidence])).toEqual([
			[target, ['same hostname "viktors-iphone"']],
		]);
		expect(mine[0]?.target.name).toBe("viktor-iphone");

		expect(isGenericHostname("iPhone")).toBe(true);
		expect(isGenericHostname("android-3f2a")).toBe(true);
		expect(isGenericHostname("*")).toBe(true);
		expect(isGenericHostname("viktors-iphone")).toBe(false);
		const g1 = await sightAt(
			"london",
			"e1:00:00:00:00:03",
			"192.168.8.63",
			t0,
			"iPhone",
		);
		await setName(db(), g1, "some-iphone", ADMIN);
		const g2 = await sightAt(
			"london",
			"e1:00:00:00:00:04",
			"192.168.8.64",
			after(90),
			"iPhone",
		);
		expect(
			(await listSuggestions(db())).filter((s) => s.device.id === g2),
		).toEqual([]);
	});

	test("merge.suggest: the same announced hostname on a device nobody has named yet is suggested too", async () => {
		const first = await sightAt(
			"sofia",
			"e1:00:00:00:00:11",
			"192.168.1.65",
			t0,
			"emils-pixel",
		);
		const fresh = await sightAt(
			"london",
			"e1:00:00:00:00:12",
			"192.168.8.65",
			after(30),
			"Emils-Pixel",
		);
		const mine = (await listSuggestions(db())).filter(
			(s) => s.device.id === fresh,
		);
		expect(mine.map((s) => [s.target.id, s.evidence])).toEqual([
			[first, ['same hostname "Emils-Pixel"']],
		]);
	});

	test("merge.suggest: an owned device that stopped being seen here when the new one appeared is suggested", async () => {
		const owner = await createPerson(db(), { name: "Jo" }, ADMIN);
		const gone = await sightAt(
			"london",
			"e2:00:00:00:00:01",
			"192.168.8.71",
			after(200),
		);
		const stillHere = await sightAt(
			"london",
			"e2:00:00:00:00:02",
			"192.168.8.72",
			after(195),
		);
		const longGone = await sightAt(
			"london",
			"e2:00:00:00:00:03",
			"192.168.8.73",
			after(180),
		);
		for (const id of [gone, stillHere, longGone])
			await setOwner(db(), id, owner.id, ADMIN);
		// One report: the new MAC and stillHere (seen again in the same report).
		await recordSightings(db(), "london", [
			{
				mac: "e2:00:00:00:00:09",
				ip: "192.168.8.79",
				hostname: null,
				at: after(205),
			},
			{
				mac: "e2:00:00:00:00:02",
				ip: "192.168.8.72",
				hostname: null,
				at: after(205),
			},
		]);
		const fresh = await deviceIdOf("e2:00:00:00:00:09");
		const mine = (await listSuggestions(db())).filter(
			(s) => s.device.id === fresh,
		);
		expect(mine.map((s) => s.target.id)).toEqual([gone]);
		expect(mine[0]?.evidence).toEqual([
			"Jo's device stopped being seen here 5 min before this one appeared",
		]);
	});

	test("merge.suggest: Home Assistant model evidence is injectable (no HA tokens in the app: the default finds none)", async () => {
		const target = await sightAt("london", "e3:00:00:00:00:01", "192.168.8.81");
		await setName(db(), target, "robot-vacuum", ADMIN);
		const fresh = await sightAt(
			"london",
			"e3:00:00:00:00:02",
			"192.168.8.82",
			after(400),
		);
		expect(await suggestMerges(db(), fresh)).toBe(0);
		const models: ModelEvidence = {
			sameModel: async (macs) =>
				macs.includes("e3:00:00:00:00:02")
					? [{ mac: "e3:00:00:00:00:01", model: "Roborock S7" }]
					: [],
		};
		expect(await suggestMerges(db(), fresh, models)).toBe(1);
		const mine = (await listSuggestions(db())).filter(
			(s) => s.device.id === fresh,
		);
		expect(mine.map((s) => s.evidence)).toEqual([
			['same model "Roborock S7" in Home Assistant'],
		]);
	});

	test("merge.never-automatic: a suggestion leaves both devices apart; a dismissed one stays dismissed", async () => {
		const fresh = await deviceIdOf("e3:00:00:00:00:02");
		const target = await deviceIdOf("e3:00:00:00:00:01");
		expect(await deviceIdOf("e3:00:00:00:00:02")).not.toBe(target);
		await dismissSuggestion(db(), fresh, target, ADMIN);
		const models: ModelEvidence = {
			sameModel: async () => [
				{ mac: "e3:00:00:00:00:01", model: "Roborock S7" },
			],
		};
		await suggestMerges(db(), fresh, models);
		expect(
			(await listSuggestions(db())).filter((s) => s.device.id === fresh),
		).toEqual([]);
	});

	test("device.one-record-many-macs, merge.keeps-history, merge.choose-survivor, presence.follows-merge: an admin merge keeps every MAC and sighting", async () => {
		const owner = await createPerson(db(), { name: "Kim" }, ADMIN);
		const target = await sightAt(
			"london",
			"e4:00:00:00:00:01",
			"192.168.8.91",
			t0,
			"kims-laptop",
		);
		await setOwner(db(), target, owner.id, ADMIN);
		await setRole(db(), target, "admin", ADMIN);
		const source = await sightAt(
			"sofia",
			"e4:00:00:00:00:02",
			"192.168.1.91",
			after(30),
			"kims-laptop",
		);
		await setName(db(), source, "kim-laptop", ADMIN);
		const before = await versions();
		const merged = await merge(
			db(),
			source,
			target,
			{ name: "kim-laptop", ownerId: owner.id, role: "storage" },
			ADMIN,
		);
		expect(merged).toEqual({ deviceId: target });
		const view = await deviceView(target);
		expect(view).toMatchObject({
			name: "kim-laptop",
			owner: { id: owner.id, name: "Kim" },
			role: "storage",
			lastSite: "sofia",
			lastSeenAt: after(30).toISOString(),
		});
		expect(view.macs.map((m) => m.mac)).toEqual([
			"e4:00:00:00:00:01",
			"e4:00:00:00:00:02",
		]);
		expect(view.sightings.map((s) => s.site)).toEqual(["sofia", "london"]);
		// The merged-away device is gone, so no site lists its tracker.
		expect(await listKnownDevices(db(), { ids: [source] })).toEqual([]);
		const now = await versions();
		for (const site of Object.keys(before))
			expect(now[site]).toBeGreaterThan(before[site] ?? 0);
		// The named survivor gets its London reservation.
		expect(view.reservations.map((r) => r.site)).toEqual(["london"]);
	});

	test("merge.choose-survivor: the name and owner come from one of the two devices", async () => {
		const a = await sightAt("london", "e5:00:00:00:00:01", "192.168.8.95");
		const b = await sightAt("london", "e5:00:00:00:00:02", "192.168.8.96");
		await expect(
			merge(db(), a, b, { name: "invented", ownerId: null }, ADMIN),
		).rejects.toMatchObject({ status: 422 });
		await expect(
			merge(db(), a, a, { name: null, ownerId: null }, ADMIN),
		).rejects.toMatchObject({ status: 422 });
	});

	test("merge.no-role-gain, edit.owner-names-merges: a non-admin merges only their own devices and gains no role", async () => {
		const lee = await personForUser(db(), "sub-lee", "Lee");
		const leeActor = await actorFor(db(), member("sub-lee"), null);
		const phone = await sightAt("london", "e6:00:00:00:00:01", "192.168.8.101");
		const projector = await sightAt(
			"london",
			"e6:00:00:00:00:02",
			"192.168.8.102",
		);
		const tablet = await sightAt(
			"london",
			"e6:00:00:00:00:03",
			"192.168.8.103",
		);
		const notLees = await sightAt(
			"london",
			"e6:00:00:00:00:04",
			"192.168.8.104",
		);
		for (const id of [phone, projector, tablet])
			await setOwner(db(), id, lee.id, ADMIN);
		await setRole(db(), projector, "media", ADMIN);
		await setRole(db(), phone, "storage", ADMIN);
		await setRole(db(), tablet, "storage", ADMIN);

		await expect(
			merge(db(), notLees, phone, { name: null, ownerId: lee.id }, leeActor),
		).rejects.toMatchObject({ status: 403 });

		// Different roles: none survives, whatever the person asks for.
		await merge(
			db(),
			phone,
			projector,
			{ name: null, ownerId: lee.id, role: "media" },
			leeActor,
		);
		expect((await deviceView(projector)).role).toBeNull();
		// The same role on both: it stays.
		await setRole(db(), projector, "storage", ADMIN);
		await merge(
			db(),
			tablet,
			projector,
			{ name: null, ownerId: lee.id },
			leeActor,
		);
		expect((await deviceView(projector)).role).toBe("storage");
	});
});

describe.skipIf(!adminUrl)("Retention, counts, conflicts and sites", () => {
	test("retention.unnamed-30-days, retention.keep-curated: only an unnamed, unowned, roleless, unreserved device expires", async () => {
		const old = new Date("2026-10-01T00:00:00Z");
		const now = new Date("2026-11-15T00:00:00Z");
		const plain = await sightAt(
			"london",
			"f1:00:00:00:00:01",
			"192.168.8.111",
			old,
		);
		const named = await sightAt(
			"london",
			"f1:00:00:00:00:02",
			"192.168.8.112",
			old,
		);
		const roled = await sightAt(
			"london",
			"f1:00:00:00:00:03",
			"192.168.8.113",
			old,
		);
		const reserved = await sightAt(
			"london",
			"f1:00:00:00:00:04",
			"192.168.8.114",
			old,
		);
		const recent = await sightAt(
			"london",
			"f1:00:00:00:00:05",
			"192.168.8.115",
			new Date("2026-11-01T00:00:00Z"),
		);
		await setName(db(), named, "old-named", ADMIN);
		await setRole(db(), roled, "iot", ADMIN);
		await setReservation(
			db(),
			"f1:00:00:00:00:04",
			"london",
			"192.168.8.14",
			ADMIN,
		);
		expect(await expireUnnamed(db(), now)).toBeGreaterThanOrEqual(1);
		const left = new Set((await listKnownDevices(db())).map((d) => d.id));
		expect(left.has(plain)).toBe(false);
		for (const id of [named, roled, reserved, recent])
			expect(left.has(id)).toBe(true);
	});

	test("role.log-would-block: counts add up per device, destination and port", async () => {
		const id = await sightAt("london", "f2:00:00:00:00:01", "192.168.8.121");
		await recordWouldBlock(db(), "london", [
			{
				mac: "f2:00:00:00:00:01",
				dst: "10.0.20.200",
				port: "tcp/443",
				count: 3,
			},
			{
				mac: "f2:00:00:00:00:01",
				dst: "10.0.20.201",
				port: "udp/53",
				count: 1,
			},
			{
				mac: "f2:00:00:00:00:99",
				dst: "10.0.20.200",
				port: "tcp/22",
				count: 2,
			},
		]);
		await recordWouldBlock(db(), "london", [
			{
				mac: "f2:00:00:00:00:01",
				dst: "10.0.20.200",
				port: "tcp/443",
				count: 4,
			},
		]);
		expect(
			(await deviceView(id)).wouldBlock.map((w) => [w.dst, w.port, w.count]),
		).toEqual([
			["10.0.20.200", "tcp/443", 7],
			["10.0.20.201", "udp/53", 1],
		]);
	});

	test("sync.registry-wins-ties: a conflict is recorded, listed and dismissed", async () => {
		const id = await deviceIdOf("f2:00:00:00:00:01");
		const conflictId = await recordConflict(db(), "london", {
			kind: "overwritten",
			deviceId: id,
			routerValue: { ip: "192.168.8.30" },
			registryValue: { ip: "192.168.8.31" },
		});
		const open = await listConflicts(db());
		expect(open.find((c) => c.id === conflictId)).toMatchObject({
			site: "london",
			deviceId: id,
			kind: "overwritten",
			routerValue: '{"ip":"192.168.8.30"}',
			dismissedAt: null,
		});
		await dismissConflict(db(), conflictId, ADMIN);
		expect((await listConflicts(db())).some((c) => c.id === conflictId)).toBe(
			false,
		);
		expect(
			(await listConflicts(db(), { includeDismissed: true })).some(
				(c) => c.id === conflictId,
			),
		).toBe(true);
	});

	test("sync.site-status: a site that never synced or synced over 10 minutes ago is stale", async () => {
		const now = new Date("2026-12-26T12:00:00Z");
		await database.client`update sites set last_sync_at = ${new Date(now.getTime() - 5 * MIN)} where id = 'london'`;
		await database.client`update sites set last_sync_at = ${new Date(now.getTime() - 11 * MIN)} where id = 'tiny'`;
		const sites = await listSites(db(), now);
		expect(sites.find((s) => s.id === "london")?.stale).toBe(false);
		expect(sites.find((s) => s.id === "tiny")?.stale).toBe(true);
		expect(sites.find((s) => s.id === "sofia")).toMatchObject({
			stale: true,
			lastSyncAt: null,
			lanCidr: "192.168.1.0/24",
			haSite: true,
		});
	});

	test("bumpSites: a rolled-back write bumps nothing", async () => {
		const before = await versions();
		await expect(
			db().transaction(async (tx) => {
				await bumpSites(tx, "all");
				throw new Error("roll back");
			}),
		).rejects.toThrow("roll back");
		expect(await versions()).toEqual(before);
		await db().transaction((tx) => bumpSites(tx, ["london"]));
		const after = await versions();
		expect(after.london).toBe((before.london ?? 0) + 1);
		expect(after.sofia).toBe(before.sofia);
	});
});

describe.skipIf(!adminUrl)("Two MACs on one address (Sofia log)", () => {
	beforeAll(async () => {
		if (!adminUrl) return;
		// A managed site of its own: the pool is .100 to .199.
		await database.client`insert into sites (id, lan_cidr, manage, mode, pool_start, pool_end)
			values ('pair', '10.96.0.0/24', 'manage', 'log', '10.96.0.100', '10.96.0.199'),
			       ('flip', '10.95.0.0/24', 'observe', 'log', null, null)`;
	});

	test("reservation.auto-for-named: a named device's new MAC seen at its sibling's reserved address joins that reservation", async () => {
		const id = await sightAt("pair", "d7:51:00:00:00:01", "10.96.0.20");
		await setName(db(), id, "pair-extender", ADMIN);
		await database.client`insert into device_macs (mac, device_id) values ('d7:51:00:00:00:02', ${id})`;
		await sightAt("pair", "d7:51:00:00:00:02", "10.96.0.20", after(1));
		const reserved = (await deviceView(id)).reservations;
		expect(reserved.map((r) => [r.mac, r.ip])).toEqual([
			["d7:51:00:00:00:01", "10.96.0.20"],
			["d7:51:00:00:00:02", "10.96.0.20"],
		]);
	});

	test("reservation.one-per-mac-per-site: an address another device holds or leases is refused; one a MAC of the same device holds or leases is not", async () => {
		const id = await deviceIdOf("d7:51:00:00:00:01");
		const now = new Date();
		await database.client`insert into device_macs (mac, device_id) values ('d7:51:00:00:00:03', ${id})`;
		// A sibling MAC leased .21 just now.
		await recordSighting(db(), "pair", {
			mac: "d7:51:00:00:00:03",
			ip: "10.96.0.21",
			hostname: null,
			at: now,
		});
		await setReservation(db(), "d7:51:00:00:00:03", "pair", null, ADMIN);
		await setReservation(
			db(),
			"d7:51:00:00:00:02",
			"pair",
			"10.96.0.21",
			ADMIN,
		);
		await setReservation(
			db(),
			"d7:51:00:00:00:03",
			"pair",
			"10.96.0.21",
			ADMIN,
		);
		expect(
			(await deviceView(id)).reservations.map((r) => [r.mac, r.ip]),
		).toEqual([
			["d7:51:00:00:00:01", "10.96.0.20"],
			["d7:51:00:00:00:02", "10.96.0.21"],
			["d7:51:00:00:00:03", "10.96.0.21"],
		]);
		// Another device: its MAC may not take .20 (reserved) or .22 (leased).
		const other = await sightAt("pair", "d7:51:00:00:00:04", "10.96.0.150");
		await setName(db(), other, "pair-lamp", ADMIN);
		await recordSighting(db(), "pair", {
			mac: "d7:51:00:00:00:05",
			ip: "10.96.0.22",
			hostname: null,
			at: now,
		});
		for (const ip of ["10.96.0.20", "10.96.0.21", "10.96.0.22"])
			await expect(
				setReservation(db(), "d7:51:00:00:00:04", "pair", ip, ADMIN),
			).rejects.toMatchObject({ status: 409 });
	});

	test("migrate.router-reservations: switching a site from observe to manage sets its last router set to what the registry reserves there, so its next report imports every router edit since", async () => {
		await database.client`update sites set last_router_set = '[{"macs":["c1:00:00:00:00:09"],"ip":"10.95.0.9","name":null}]'::jsonb where id = 'flip'`;
		const before = (await versions()).flip ?? 0;
		await setSiteManage(db(), "flip", "manage", ADMIN);
		const [site] = await database.client`
			select last_router_set, manage::text as manage from sites where id = 'flip'`;
		// No reservation there yet: the first managed report imports every section.
		expect(site).toEqual({ last_router_set: [], manage: "manage" });
		expect((await versions()).flip).toBe(before + 1);
		// A site the registry already holds reservations for, switched back
		// and forth: one line per reserved address, its MACs together.
		await setSiteManage(db(), "flip", "observe", ADMIN);
		const [tv]: { id: string }[] =
			await database.client`insert into known_devices (name) values ('flip-tv') returning id`;
		const [cam]: { id: string }[] =
			await database.client`insert into known_devices (name) values (null) returning id`;
		if (!tv || !cam) throw new Error("insert returned nothing");
		await database.client`insert into device_macs (mac, device_id) values
			('c1:00:00:00:00:0b', ${tv.id}), ('c1:00:00:00:00:0a', ${tv.id}),
			('c1:00:00:00:00:0c', ${cam.id})`;
		await database.client`insert into site_reservations (mac, site, ip, source, device_id) values
			('c1:00:00:00:00:0b', 'flip', '10.95.0.19', 'router', ${tv.id}),
			('c1:00:00:00:00:0a', 'flip', '10.95.0.19', 'router', ${tv.id}),
			('c1:00:00:00:00:0c', 'flip', '10.95.0.20', 'router', ${cam.id})`;
		await setSiteManage(db(), "flip", "manage", ADMIN);
		const [again] = await database.client`
			select last_router_set from sites where id = 'flip'`;
		expect(again?.last_router_set).toEqual([
			{
				macs: ["c1:00:00:00:00:0a", "c1:00:00:00:00:0b"],
				ip: "10.95.0.19",
				name: "flip-tv",
			},
			{ macs: ["c1:00:00:00:00:0c"], ip: "10.95.0.20", name: null },
		]);
		// Back to observe keeps whatever set the router reports from then on.
		await database.client`update sites set last_router_set = '[]'::jsonb where id = 'flip'`;
		await setSiteManage(db(), "flip", "observe", ADMIN);
		const [back] = await database.client`
			select last_router_set from sites where id = 'flip'`;
		expect(back?.last_router_set).toEqual([]);
	});

	test("merge.keeps-history: merging a device whose two MACs share one reserved address moves both to the target", async () => {
		const [source]: { id: string }[] =
			await database.client`insert into known_devices (name) values (null) returning id`;
		if (!source) throw new Error("insert returned nothing");
		await database.client`insert into device_macs (mac, device_id) values
			('d7:52:00:00:00:01', ${source.id}), ('d7:52:00:00:00:02', ${source.id})`;
		await database.client`insert into site_reservations (mac, site, ip, source, device_id) values
			('d7:52:00:00:00:01', 'pair', '10.96.0.30', 'router', ${source.id}),
			('d7:52:00:00:00:02', 'pair', '10.96.0.30', 'router', ${source.id})`;
		const target = await sightAt("pair", "d7:52:00:00:00:03", "10.96.0.31");
		await setName(db(), target, "pair-laptop", ADMIN);
		await merge(
			db(),
			source.id,
			target,
			{ name: "pair-laptop", ownerId: null },
			ADMIN,
		);
		expect(
			(await deviceView(target)).reservations.map((r) => [r.mac, r.ip]),
		).toEqual([
			["d7:52:00:00:00:01", "10.96.0.30"],
			["d7:52:00:00:00:02", "10.96.0.30"],
			["d7:52:00:00:00:03", "10.96.0.31"],
		]);
	});
});

// ---------------------------------------- temporary roles and requests

/** Approve-style write: a role until `endsAt`, falling back to `fallback`. */
async function setTemporary(
	id: string,
	role: "storage" | "media",
	endsAt: Date,
	fallback: "iot" | null,
): Promise<void> {
	await db().transaction(async (tx) => {
		await applyRole(tx, await loadDevice(tx, id), role, ADMIN, {
			temporary: { endsAt, fallback },
		});
	});
}

async function temporaryOf(id: string) {
	const v = await deviceView(id);
	return { role: v.role, endsAt: v.roleEndsAt, fallback: v.roleFallback };
}

async function openRequest(
	deviceId: string,
	role = "storage",
): Promise<number> {
	const [row]: { id: string }[] = await database.client`
		insert into role_requests (device_id, device_name, requester_sub, requester_name, role)
		values (${deviceId}, 'device', 'sub-asker', 'Asker', ${role}) returning id::text as id`;
	if (!row) throw new Error("insert returned nothing");
	return Number(row.id);
}

async function requestRow(id: number) {
	const [row]: {
		device_id: string | null;
		status: string;
		decided_by: string | null;
		note: string | null;
	}[] = await database.client`
		select device_id, status::text as status, decided_by, note from role_requests where id = ${id}`;
	return row;
}

describe.skipIf(!adminUrl)("Temporary roles and open requests", () => {
	const ENDS = new Date("2027-01-05T10:00:00Z");

	test("US9.6 role.hand-change-cancels-end: an admin's role change before the end date cancels the fallback", async () => {
		const id = await sightAt("london", "c9:00:00:00:00:01", "192.168.8.151");
		await setTemporary(id, "storage", ENDS, "iot");
		expect(await temporaryOf(id)).toEqual({
			role: "storage",
			endsAt: ENDS.toISOString(),
			fallback: "iot",
		});
		await setRole(db(), id, "media", ADMIN);
		expect(await temporaryOf(id)).toEqual({
			role: "media",
			endsAt: null,
			fallback: null,
		});
	});

	test("US9.6 role.hand-change-cancels-end: setting the same role by hand makes it permanent", async () => {
		const id = await sightAt("london", "c9:00:00:00:00:02", "192.168.8.152");
		await setTemporary(id, "storage", ENDS, null);
		const before = await versions();
		const result = await setRole(db(), id, "storage", ADMIN);
		expect(result).toEqual({ changed: false });
		expect(await temporaryOf(id)).toEqual({
			role: "storage",
			endsAt: null,
			fallback: null,
		});
		// The routers hear of it, as of any role write.
		expect((await versions()).london).toBeGreaterThan(before.london ?? 0);
	});

	test("US9.6 role.hand-change-cancels-end: the owner giving their own role or guest cancels the fallback", async () => {
		const sub = "sub-temp-owner";
		const person = await personForUser(db(), sub, "Tempo");
		const id = await sightAt("london", "c9:00:00:00:00:03", "192.168.8.153");
		await setOwner(db(), id, person.id, ADMIN);
		await setTemporary(id, "media", ENDS, "iot");
		await setOwnRole(db(), member(sub), id, null, null);
		expect(await temporaryOf(id)).toEqual({
			role: null,
			endsAt: null,
			fallback: null,
		});
	});

	test("role.hand-change-cancels-end: a write with no role change on a permanent device writes nothing", async () => {
		const id = await sightAt("london", "c9:00:00:00:00:04", "192.168.8.154");
		await setRole(db(), id, "media", ADMIN);
		const before = await versions();
		expect(await setRole(db(), id, "media", ADMIN)).toEqual({ changed: false });
		expect(await versions()).toEqual(before);
	});

	test("role.hand-change-cancels-end: a merge keeps the survivor's end date only when its role survives", async () => {
		const keep = await sightAt("london", "c9:00:00:00:00:05", "192.168.8.155");
		const gone = await sightAt("london", "c9:00:00:00:00:06", "192.168.8.156");
		await setTemporary(keep, "storage", ENDS, "iot");
		await merge(db(), gone, keep, { name: null, ownerId: null }, ADMIN);
		expect(await temporaryOf(keep)).toEqual({
			role: "storage",
			endsAt: ENDS.toISOString(),
			fallback: "iot",
		});
		const other = await sightAt("london", "c9:00:00:00:00:07", "192.168.8.157");
		await merge(
			db(),
			other,
			keep,
			{ name: null, ownerId: null, role: "media" },
			ADMIN,
		);
		expect(await temporaryOf(keep)).toEqual({
			role: "media",
			endsAt: null,
			fallback: null,
		});
	});

	test("role.hand-change-cancels-end: a merge with a device that holds the same role for good leaves the role permanent", async () => {
		const keep = await sightAt("london", "c9:00:00:00:00:10", "192.168.8.166");
		const gone = await sightAt("london", "c9:00:00:00:00:11", "192.168.8.167");
		await setTemporary(keep, "storage", ENDS, "iot");
		await setRole(db(), gone, "storage", ADMIN);
		await merge(db(), gone, keep, { name: null, ownerId: null }, ADMIN);
		expect(await temporaryOf(keep)).toEqual({
			role: "storage",
			endsAt: null,
			fallback: null,
		});
	});

	test("edit.own-role-self-service: giving a device your own role cancels its open request for that role, and only that one", async () => {
		const sub = "sub-shortcut";
		const id = await sightAt("london", "c9:00:00:00:00:12", "192.168.8.168");
		const other = await openRequest(id, "media");
		await setOwnRole(db(), member(sub), id, "storage", null);
		expect(await requestRow(other)).toMatchObject({ status: "open" });
		await database.client`update role_requests set status = 'replaced' where id = ${other}`;
		const same = await openRequest(id, "storage");
		await setOwnRole(db(), member(sub), id, null, null);
		expect(await requestRow(same)).toMatchObject({ status: "open" });
		await setOwnRole(db(), member(sub), id, "storage", null);
		expect(await requestRow(same)).toEqual({
			device_id: id,
			status: "cancelled",
			decided_by: "system",
			note: "sub-shortcut gave the device storage with no end date",
		});
		expect((await deviceView(id)).openRequest).toBeNull();
	});

	test("request.one-open-per-device: a merge keeps the survivor's open request and cancels the other", async () => {
		const target = await sightAt(
			"london",
			"c9:00:00:00:00:08",
			"192.168.8.158",
		);
		const source = await sightAt(
			"london",
			"c9:00:00:00:00:09",
			"192.168.8.159",
		);
		const kept = await openRequest(target);
		const dropped = await openRequest(source, "media");
		await merge(db(), source, target, { name: null, ownerId: null }, ADMIN);
		expect(await requestRow(kept)).toMatchObject({
			device_id: target,
			status: "open",
		});
		expect(await requestRow(dropped)).toMatchObject({
			device_id: target,
			status: "cancelled",
			decided_by: "system",
		});
		expect((await deviceView(target)).openRequest?.id).toBe(kept);
	});

	test("request.one-open-per-device: a merge moves the merged-away device's open request when the survivor has none", async () => {
		const target = await sightAt(
			"london",
			"c9:00:00:00:00:0a",
			"192.168.8.160",
		);
		const source = await sightAt(
			"london",
			"c9:00:00:00:00:0b",
			"192.168.8.161",
		);
		const moved = await openRequest(source);
		await merge(db(), source, target, { name: null, ownerId: null }, ADMIN);
		expect(await requestRow(moved)).toMatchObject({
			device_id: target,
			status: "open",
		});
		expect((await deviceView(target)).openRequest).toMatchObject({
			id: moved,
			role: "storage",
			endsAt: null,
		});
	});

	test("request.one-open-per-device: deleting a device cancels its open request and keeps the history", async () => {
		const id = await sightAt("london", "c9:00:00:00:00:0c", "192.168.8.162");
		const req = await openRequest(id);
		await deleteDevice(db(), id, ADMIN);
		expect(await requestRow(req)).toEqual({
			device_id: null,
			status: "cancelled",
			decided_by: "system",
			note: "the device was deleted",
		});
	});

	test("retention.unnamed-30-days: an expired device's open request is cancelled with it", async () => {
		const old = new Date("2026-09-01T00:00:00Z");
		const id = await sightAt(
			"london",
			"c9:00:00:00:00:0d",
			"192.168.8.163",
			old,
		);
		const req = await openRequest(id);
		expect(await expireUnnamed(db(), new Date("2026-10-15T00:00:00Z"))).toBe(1);
		expect(await requestRow(req)).toMatchObject({
			device_id: null,
			status: "cancelled",
			decided_by: "system",
		});
	});
});
