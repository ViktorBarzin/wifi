/**
 * The tailnet policy push (role.tailnet, device.tailnet-link,
 * outcome.role-applies-in-5min) against a fake Headscale behind the injected
 * fetch and a real Postgres (TEST_DATABASE_URL). Nothing here reaches a
 * real Headscale.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import { buildTailnetPolicy } from "#/lib/tailnet-policy";
import * as schema from "./db/schema.server";
import type { TailnetSettings } from "./env.server";
import {
	type Actor,
	listKnownDevices,
	recordSighting,
} from "./registry.server";
import {
	type Fetcher,
	readTailnetStatus,
	runTailnetSync,
	startTailnetSync,
	type TailnetSyncState,
} from "./tailnet.server";

// ------------------------------------------------------------- the fake

const KEY = "hskey-api-10qio0Sb--gY-s3cr3tpart";
const BASE = JSON.stringify({
	acls: [{ action: "accept", src: ["group:admin"], dst: ["0.0.0.0/0:*"] }],
	groups: { "group:admin": ["vbarzin@gmail.com"] },
	hosts: { "k8s-master": "10.0.20.100/32" },
});
const SEEDED = `// Headscale ACL policy\n${BASE}\n`;

interface FakeHeadscale {
	fetch: Fetcher;
	/** The stored policy text. */
	policy: string;
	nodes: { id: string; ipAddresses: string[] }[];
	apiKeys: { id: string; prefix: string; expiration: string | null }[];
	/** Every call as `<METHOD> <path>`. */
	calls: string[];
	/** The check answers 400 with this message when set. */
	refuse: string | null;
	/** Every call answers this status when set. */
	status: number | null;
	/** Every call fails like an unreachable host when true. */
	down: boolean;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function fakeHeadscale(): FakeHeadscale {
	const hs: FakeHeadscale = {
		policy: SEEDED,
		nodes: [
			{ id: "9", ipAddresses: ["fd7a:115c:a1e0::6", "100.64.0.6"] },
			{ id: "599", ipAddresses: ["100.64.0.20", "fd7a:115c:a1e0::14"] },
		],
		apiKeys: [
			{
				id: "1",
				prefix: "hskey-api-aaaaaaaaaaaa-***",
				expiration: "2036-07-10T00:00:00Z",
			},
			{
				id: "5",
				prefix: "hskey-api-10qio0Sb--gY-***",
				expiration: "2027-12-27T10:00:00Z",
			},
		],
		calls: [],
		refuse: null,
		status: null,
		down: false,
		fetch: async (url, init) => {
			const path = new URL(url).pathname;
			const method = init.method ?? "GET";
			hs.calls.push(`${method} ${path}`);
			if (hs.down) throw new TypeError("fetch failed: ECONNREFUSED");
			const auth = new Headers(init.headers).get("authorization");
			if (auth !== `Bearer ${KEY}`)
				return json({ code: 16, message: "Unauthorized" }, 401);
			if (hs.status !== null)
				return json({ code: 2, message: "boom" }, hs.status);
			const body = () =>
				JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
					policy: string;
				};
			if (method === "GET" && path === "/api/v1/node")
				return json({ nodes: hs.nodes });
			if (method === "GET" && path === "/api/v1/apikey")
				return json({ apiKeys: hs.apiKeys });
			if (method === "GET" && path === "/api/v1/policy")
				return json({ policy: hs.policy, updatedAt: "2026-12-27T09:00:00Z" });
			if (method === "POST" && path === "/api/v1/policy/check") {
				body();
				return hs.refuse === null
					? json({})
					: json({ code: 3, message: hs.refuse }, 400);
			}
			if (method === "PUT" && path === "/api/v1/policy") {
				hs.policy = body().policy;
				return json({ policy: hs.policy, updatedAt: "2026-12-27T10:00:00Z" });
			}
			return json({ code: 5, message: "Not Found" }, 404);
		},
	};
	return hs;
}

const SETTINGS: TailnetSettings = {
	apiUrl: "http://headscale.test:8080",
	apiKey: KEY,
	basePolicy: BASE,
};

// ------------------------------------------------------- the database

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_tailnet",
	});
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const now = new Date("2026-12-27T10:00:00Z");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Every test starts from no links and a fresh sync row. */
beforeEach(async () => {
	if (!adminUrl) return;
	await database.client`update known_devices set tailnet_node_id = null`;
	await database.client`
		update tailnet_sync set last_pushed_sha = null, last_pushed_at = null,
			last_in_sync_at = null, last_error = null, last_error_at = null,
			drift_count = 0, missing_node_ids = '{}', api_key_expires_at = null
		where id = 1`;
});

async function state(): Promise<TailnetSyncState> {
	const [row] = await db().select().from(schema.tailnetSync);
	if (!row) throw new Error("no tailnet_sync row");
	return row;
}

/** A Known device, sighted once in London, with this name, role and node. */
async function device(
	mac: string,
	name: string,
	role: schema.KnownDeviceRow["role"],
	nodeId: number | null,
): Promise<string> {
	await recordSighting(db(), "london", {
		mac,
		ip: `192.168.8.${Number.parseInt(mac.slice(-2), 16)}`,
		hostname: null,
		at: now,
	});
	const rows: { device_id: string }[] =
		await database.client`select device_id from device_macs where mac = ${mac}::macaddr`;
	const id = rows[0]?.device_id;
	if (!id) throw new Error(`${mac} has no device`);
	await database.client`
		update known_devices set name = ${name}, role = ${role}, tailnet_node_id = ${nodeId}
		where id = ${id}`;
	return id;
}

const run = (
	hs: FakeHeadscale,
	settings: TailnetSettings = SETTINGS,
	at: Date = now,
) =>
	runTailnetSync(db(), {
		fetch: hs.fetch,
		now: () => at,
		settings: () => settings,
	});
const later = new Date(now.getTime() + 60_000);

const pushes = (hs: FakeHeadscale) =>
	hs.calls.filter((c) => c === "PUT /api/v1/policy");

const ADMIN: Actor = {
	by: "sub-admin",
	admin: true,
	personId: null,
	source: null,
};

describe.skipIf(!adminUrl)("tailnet policy push", () => {
	test("role.tailnet: a live policy that differs is checked, then set, and its hash kept", async () => {
		await device("c0:00:00:00:00:01", "phone-one", "admin", 9);
		const hs = fakeHeadscale();
		await run(hs);
		const desired = buildTailnetPolicy(
			BASE,
			[{ deviceId: "x", name: "phone-one", role: "admin", nodeId: 9 }],
			new Map([[9, "100.64.0.6"]]),
		).policy;
		expect(hs.policy).toBe(desired);
		expect(hs.calls.indexOf("POST /api/v1/policy/check")).toBeLessThan(
			hs.calls.indexOf("PUT /api/v1/policy"),
		);
		const s = await state();
		expect(s.lastPushedSha).toBe(sha(desired));
		expect(s.lastPushedAt).toEqual(now);
		expect(s.lastInSyncAt).toEqual(now);
		expect(s.lastError).toBeNull();
	});

	test("role.tailnet: a live policy equal to the one built is not set again", async () => {
		await device("c0:00:00:00:00:02", "laptop-two", "storage", 599);
		const hs = fakeHeadscale();
		await run(hs);
		hs.calls = [];
		await run(hs);
		expect(hs.calls).not.toContain("POST /api/v1/policy/check");
		expect(pushes(hs)).toEqual([]);
		expect((await state()).lastInSyncAt).toEqual(now);
	});

	test("role.tailnet: the first push over the seeded base is not drift", async () => {
		const hs = fakeHeadscale();
		await run(hs);
		expect(hs.policy).toBe(JSON.stringify(JSON.parse(BASE), null, 2));
		expect(pushes(hs)).toHaveLength(1);
		expect((await state()).driftCount).toBe(0);
	});

	test("role.tailnet: an out-of-band policy is counted as drift and put back", async () => {
		await device("c0:00:00:00:00:03", "phone-three", "admin", 9);
		const hs = fakeHeadscale();
		await run(hs);
		const good = hs.policy;
		hs.policy = SEEDED;
		await run(hs);
		expect(hs.policy).toBe(good);
		expect((await state()).driftCount).toBe(1);
		await run(hs);
		expect((await state()).driftCount).toBe(1);
	});

	test("role.tailnet: a policy the check refuses is not set, the error is kept, the last good policy stays", async () => {
		const hs = fakeHeadscale();
		await run(hs);
		const good = hs.policy;
		await device("c0:00:00:00:00:04", "phone-four", "admin", 9);
		hs.refuse =
			'test(s) failed: "kd-phone-four" should not reach 10.0.20.100:6443';
		hs.calls = [];
		await run(hs, SETTINGS, later);
		expect(hs.calls).toContain("POST /api/v1/policy/check");
		expect(pushes(hs)).toEqual([]);
		expect(hs.policy).toBe(good);
		const s = await state();
		expect(s.lastError).toBe(`refused: ${hs.refuse}`);
		expect(s.lastErrorAt).toEqual(later);
		expect(s.lastInSyncAt).toEqual(now);
		expect(s.driftCount).toBe(0);
	});

	test("role.tailnet: a refused push is reported to admins with its reason, and clears on the next good pass", async () => {
		const hs = fakeHeadscale();
		await run(hs);
		expect(await readTailnetStatus(db())).toEqual({
			lastError: null,
			lastErrorAt: null,
			lastInSyncAt: now.toISOString(),
		});
		await device("c0:00:00:00:00:09", "phone-nine", "admin", 9);
		hs.refuse =
			'test(s) failed: "kd-phone-nine" should not reach 10.0.20.100:22';
		await run(hs, SETTINGS, later);
		expect(await readTailnetStatus(db())).toEqual({
			lastError: `refused: ${hs.refuse}`,
			lastErrorAt: later.toISOString(),
			lastInSyncAt: now.toISOString(),
		});
		hs.refuse = null;
		await run(hs, SETTINGS, later);
		expect((await readTailnetStatus(db())).lastError).toBeNull();
	});

	test("role.tailnet: a rejected key is recorded as unauthorized, an unreachable Headscale as unreachable", async () => {
		const hs = fakeHeadscale();
		await run(hs, { ...SETTINGS, apiKey: "hskey-api-wrongwrongwr-x" });
		expect((await state()).lastError).toBe("unauthorized");
		hs.down = true;
		await run(hs);
		expect((await state()).lastError).toBe("unreachable");
		hs.down = false;
		hs.status = 503;
		await run(hs);
		expect((await state()).lastError).toBe("headscale 503");
		hs.status = null;
		await run(hs);
		const s = await state();
		expect(s.lastError).toBeNull();
		expect(s.lastInSyncAt).toEqual(now);
	});

	test("outcome.role-applies-in-5min: a role or link change is pushed on the next pass", async () => {
		const id = await device("c0:00:00:00:00:05", "laptop-five", "storage", 599);
		const hs = fakeHeadscale();
		await run(hs);
		expect(hs.policy).toContain('"192.168.1.13/32"');
		await database.client`update known_devices set role = 'infra-k8s' where id = ${id}`;
		await run(hs);
		expect(hs.policy).toContain('"10.0.20.0/24"');
		expect(hs.policy).not.toContain('"192.168.1.13/32"');
		await database.client`update known_devices set tailnet_node_id = null where id = ${id}`;
		await run(hs);
		expect(hs.policy).not.toContain("kd-laptop-five");
		expect((await state()).driftCount).toBe(0);
	});

	test("device.tailnet-link: a linked node Headscale no longer lists is stored and flagged on the device", async () => {
		const gone = await device(
			"c0:00:00:00:00:06",
			"old-phone",
			"storage",
			4242,
		);
		const here = await device("c0:00:00:00:00:07", "phone-seven", "admin", 9);
		const hs = fakeHeadscale();
		await run(hs);
		expect((await state()).missingNodeIds).toEqual([4242]);
		expect(hs.policy).not.toContain("kd-old-phone");
		const views = await listKnownDevices(db(), { ids: [gone, here] });
		const missing = Object.fromEntries(
			views.map((v) => [v.id, v.tailnetMissing]),
		);
		expect(missing).toEqual({ [gone]: true, [here]: false });
	});

	test("role.tailnet: the key's expiry is found by its 22-character prefix, a '-' in it too", async () => {
		const hs = fakeHeadscale();
		await run(hs);
		expect((await state()).apiKeyExpiresAt).toEqual(
			new Date("2027-12-27T10:00:00Z"),
		);
		expect(hs.calls.filter((c) => c === "GET /api/v1/apikey")).toHaveLength(1);
	});

	test("role.tailnet: the key list is read at most hourly", async () => {
		const hs = fakeHeadscale();
		let at = now;
		const deps = { fetch: hs.fetch, now: () => at, settings: () => SETTINGS };
		const sync = startTailnetSync({
			db: () => db(),
			deps,
			tickMs: 5,
			firstDelayMs: 1,
		});
		try {
			const deadline = Date.now() + 5_000;
			while (hs.calls.filter((c) => c === "GET /api/v1/node").length < 3) {
				if (Date.now() > deadline) throw new Error("the loop did not run");
				await Bun.sleep(5);
			}
			expect(hs.calls.filter((c) => c === "GET /api/v1/apikey")).toHaveLength(
				1,
			);
			at = new Date(now.getTime() + 61 * 60_000);
			const nodes = hs.calls.filter((c) => c === "GET /api/v1/node").length;
			while (
				hs.calls.filter((c) => c === "GET /api/v1/node").length <
				nodes + 2
			) {
				if (Date.now() > deadline) throw new Error("the loop stopped");
				await Bun.sleep(5);
			}
		} finally {
			await sync.stop();
		}
		expect(hs.calls.filter((c) => c === "GET /api/v1/apikey")).toHaveLength(2);
	});

	test("role.tailnet: a missing key, base or URL is a recorded error, not a crash", async () => {
		const hs = fakeHeadscale();
		await run(hs, { ...SETTINGS, apiKey: null });
		expect((await state()).lastError).toBe("not configured: HEADSCALE_API_KEY");
		await run(hs, { apiUrl: null, apiKey: KEY, basePolicy: null });
		expect((await state()).lastError).toBe(
			"not configured: HEADSCALE_API_URL, HEADSCALE_BASE_POLICY",
		);
		expect(hs.calls).toEqual([]);
		await run(hs, { ...SETTINGS, basePolicy: "{ broken" });
		expect((await state()).lastError).toStartWith("base policy: ");
		expect(pushes(hs)).toEqual([]);
	});

	test("device.tailnet-link: an admin's link is pushed through the registry's own write", async () => {
		const id = await device("c0:00:00:00:00:08", "ipad", "media", null);
		const { setTailnetNode } = await import("./registry.server");
		await setTailnetNode(db(), id, 9, ADMIN);
		const hs = fakeHeadscale();
		await run(hs);
		expect(JSON.parse(hs.policy).hosts["kd-ipad"]).toBe("100.64.0.6/32");
	});
});
