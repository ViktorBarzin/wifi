/**
 * Temporary roles falling back (role.end-date, role.hand-change-cancels-end,
 * outcome.role-ends-on-time) against a real Postgres (TEST_DATABASE_URL).
 * Each pass is run with a chosen `now`, so no test waits for the 60 s tick.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import type { Role } from "#/lib/roles";
import * as schema from "./db/schema.server";
import {
	type Actor,
	applyRole,
	findDeviceByIp,
	listKnownDevices,
	listSites,
	loadDevice,
	personForUser,
	recordSighting,
	setOwner,
	setOwnRole,
	setRole,
} from "./registry.server";
import { approveRequest, askForRole } from "./requests.server";
import { runRoleExpiry, startRoleExpiry } from "./role-expiry.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_expiry",
	});
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const ADMIN: Actor = {
	by: "sub-boss",
	admin: true,
	personId: null,
	source: null,
};
const NOW = new Date("2026-12-28T10:00:00Z");
const HOUR = 60 * 60_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const quiet = {
	notify: { requestMade: () => {}, requestDecided: () => {} },
	approveAccess: async () => {},
};

let host = 10;
/** A device in London, given `role`, then asked for and approved as `temporary` until `ends`. */
async function approvedUntil(
	mac: string,
	role: Role | null,
	temporary: Role,
	ends: Date,
): Promise<string> {
	const ip = `192.168.8.${host++}`;
	await recordSighting(db(), "london", { mac, ip, hostname: null, at: NOW });
	const here = await findDeviceByIp(db(), ip);
	if (!here) throw new Error("not found");
	if (role !== null) await setRole(db(), here.device.id, role, ADMIN);
	const asked = await askForRole(
		db(),
		{
			key: `sub-${mac}`,
			sub: `sub-${mac}`,
			username: mac,
			member: true,
			admin: false,
			source: null,
		},
		here,
		{ deviceId: here.device.id, role: temporary, reason: null, endsAt: ends },
		quiet,
		NOW,
	);
	await approveRequest(
		db(),
		ADMIN,
		"boss",
		{ requestId: asked.id, role: temporary, endsAt: ends, note: null },
		quiet,
		NOW,
	);
	return here.device.id;
}

async function state(id: string) {
	const [v] = await listKnownDevices(db(), { ids: [id] });
	return { role: v?.role, endsAt: v?.roleEndsAt, fallback: v?.roleFallback };
}

describe.skipIf(!adminUrl)("temporary roles", () => {
	test("US9.5 role.end-date: when the date passes the device goes back to the role it had before the approval", async () => {
		const id = await approvedUntil(
			"b9:00:00:00:00:01",
			"iot",
			"storage",
			at(1),
		);
		expect(await runRoleExpiry(db(), at(0.5))).toBe(0);
		expect(await state(id)).toEqual({
			role: "storage",
			endsAt: at(1).toISOString(),
			fallback: "iot",
		});
		const before = await listSites(db());
		expect(await runRoleExpiry(db(), at(1))).toBe(1);
		expect(await state(id)).toEqual({
			role: "iot",
			endsAt: null,
			fallback: null,
		});
		// Every site's router hears of it, within one sync cycle.
		for (const s of await listSites(db()))
			expect(s.version).toBeGreaterThan(
				before.find((b) => b.id === s.id)?.version ?? 0,
			);
		expect(await runRoleExpiry(db(), at(2))).toBe(0);
	});

	test("US9.5 role.end-date: a device that was a guest goes back to guest", async () => {
		const id = await approvedUntil("b9:00:00:00:00:02", null, "media", at(1));
		expect(await state(id)).toMatchObject({ role: "media", fallback: null });
		await runRoleExpiry(db(), at(1));
		expect(await state(id)).toEqual({
			role: null,
			endsAt: null,
			fallback: null,
		});
	});

	test("US9.5 role.end-date: an end date that passed while the registry was down applies at the first pass", async () => {
		const id = await approvedUntil(
			"b9:00:00:00:00:03",
			"iot",
			"storage",
			at(1),
		);
		// The first pass after a week down.
		expect(await runRoleExpiry(db(), at(24 * 7))).toBeGreaterThanOrEqual(1);
		expect((await state(id)).role).toBe("iot");
	});

	test("US9.6 role.hand-change-cancels-end: an admin's change before the end date means no fallback", async () => {
		const id = await approvedUntil(
			"b9:00:00:00:00:04",
			"iot",
			"storage",
			at(1),
		);
		await setRole(db(), id, "media", ADMIN);
		await runRoleExpiry(db(), at(2));
		expect(await state(id)).toEqual({
			role: "media",
			endsAt: null,
			fallback: null,
		});
	});

	test("US9.6 role.hand-change-cancels-end: the owner making it a guest before the end date means no fallback", async () => {
		const id = await approvedUntil(
			"b9:00:00:00:00:05",
			"iot",
			"storage",
			at(1),
		);
		const owner = await personForUser(db(), "sub-b9-owner", "B9");
		await setOwner(db(), id, owner.id, ADMIN);
		await setOwnRole(
			db(),
			{ sub: "sub-b9-owner", username: "b9", member: true, admin: false },
			id,
			null,
			null,
		);
		await runRoleExpiry(db(), at(2));
		expect(await state(id)).toEqual({
			role: null,
			endsAt: null,
			fallback: null,
		});
	});

	test("outcome.role-ends-on-time: the loop's first pass applies a passed end date", async () => {
		await recordSighting(db(), "london", {
			mac: "b9:00:00:00:00:06",
			ip: "192.168.8.200",
			hostname: null,
			at: NOW,
		});
		const here = await findDeviceByIp(db(), "192.168.8.200");
		if (!here) throw new Error("not found");
		const id = here.device.id;
		await db().transaction(async (tx) => {
			await applyRole(tx, await loadDevice(tx, id), "storage", ADMIN, {
				temporary: { endsAt: new Date(Date.now() - 1000), fallback: "iot" },
			});
		});
		const loop = startRoleExpiry({ db, firstDelayMs: 0, tickMs: 20 });
		try {
			const deadline = Date.now() + 5000;
			while ((await state(id)).role !== "iot" && Date.now() < deadline)
				await Bun.sleep(20);
		} finally {
			await loop.stop();
		}
		expect(await state(id)).toEqual({
			role: "iot",
			endsAt: null,
			fallback: null,
		});
	});
});
