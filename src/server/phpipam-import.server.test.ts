/**
 * The phpIPAM import trigger (inventory.import-on-change) against a fake
 * Kubernetes API behind the injected fetch and a real Postgres
 * (TEST_DATABASE_URL). Nothing here reaches a real cluster.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import * as schema from "./db/schema.server";
import type { KubeSettings } from "./env.server";
import {
	type Fetch,
	JOB_PREFIX,
	JOB_TTL_SECONDS,
	type PhpipamImportState,
	runPhpipamTrigger,
	startPhpipamTrigger,
} from "./phpipam-import.server";
import { recordSighting } from "./registry.server";

// ------------------------------------------------------------- the fake

const SETTINGS: KubeSettings = {
	apiUrl: "https://k8s.test",
	token: "sa-token",
	ca: null,
};

const TEMPLATE_SPEC = {
	backoffLimit: 0,
	activeDeadlineSeconds: 900,
	template: {
		spec: {
			restartPolicy: "Never",
			containers: [{ name: "import", image: "job-runtime:latest" }],
		},
	},
};

interface Call {
	method: string;
	path: string;
	auth: string | null;
	body: Record<string, unknown> | null;
}

interface FakeKube {
	fetch: Fetch;
	calls: Call[];
	/** The Jobs the list answers with. */
	jobs: { metadata: { name: string }; status?: object }[];
	/** Answer every call with this status instead. */
	status: number | null;
}

function fakeKube(): FakeKube {
	let made = 0;
	const kube: FakeKube = {
		calls: [],
		jobs: [],
		status: null,
		fetch: async (url, init) => {
			const u = new URL(url);
			const method = init.method ?? "GET";
			kube.calls.push({
				method,
				path: `${u.pathname}${u.search}`,
				auth: new Headers(init.headers).get("authorization"),
				body:
					typeof init.body === "string"
						? (JSON.parse(init.body) as Record<string, unknown>)
						: null,
			});
			if (kube.status !== null)
				return new Response("{}", { status: kube.status });
			const base = "/apis/batch/v1/namespaces/phpipam";
			if (method === "GET" && u.pathname === `${base}/jobs`)
				return Response.json({ items: kube.jobs });
			if (method === "GET" && u.pathname === `${base}/cronjobs/phpipam-import`)
				return Response.json({
					spec: {
						schedule: "17 4 * * *",
						jobTemplate: {
							metadata: { labels: { app: "phpipam-import" } },
							spec: TEMPLATE_SPEC,
						},
					},
				});
			if (method === "POST" && u.pathname === `${base}/jobs`) {
				made += 1;
				return Response.json(
					{ metadata: { name: `${JOB_PREFIX}${made}` } },
					{ status: 201 },
				);
			}
			return new Response("{}", { status: 404 });
		},
	};
	return kube;
}

const posts = (kube: FakeKube) => kube.calls.filter((c) => c.method === "POST");

// ------------------------------------------------------------- the database

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_phpipam_import",
	});
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const now = new Date("2026-12-28T10:00:00Z");

/** Every test starts from no sightings and a fresh trigger row. */
beforeEach(async () => {
	if (!adminUrl) return;
	await database.client`delete from known_devices`;
	await database.client`
		update phpipam_import_sync set last_fingerprint = null, last_started_at = null,
			last_job = null, last_error = null, last_error_at = null
		where id = 1`;
});

async function state(): Promise<PhpipamImportState> {
	const [row] = await db().select().from(schema.phpipamImportSync);
	if (!row) throw new Error("no phpipam_import_sync row");
	return row;
}

const seen = (mac: string, ip: string, hostname: string | null = null) =>
	recordSighting(db(), "london", { mac, ip, hostname, at: now });

const run = (kube: FakeKube, settings: KubeSettings = SETTINGS) =>
	runPhpipamTrigger(db(), {
		fetch: kube.fetch,
		now: () => now,
		settings: () => settings,
	});

const until = async (what: string, ok: () => boolean, ms = 3000) => {
	const end = Date.now() + ms;
	while (!ok()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
};

describe.skipIf(!adminUrl)("phpIPAM import trigger", () => {
	test("inventory.import-on-change: a first pass starts one Job copied from the CronJob's template", async () => {
		await seen("c0:00:00:00:01:01", "192.168.8.21");
		const kube = fakeKube();
		expect(await run(kube)).toBe("started");
		expect(kube.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"GET /apis/batch/v1/namespaces/phpipam/jobs?labelSelector=app%3Dphpipam-import",
			"GET /apis/batch/v1/namespaces/phpipam/cronjobs/phpipam-import",
			"POST /apis/batch/v1/namespaces/phpipam/jobs",
		]);
		expect(kube.calls.every((c) => c.auth === "Bearer sa-token")).toBe(true);
		expect(posts(kube)[0]?.body).toEqual({
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: {
				generateName: JOB_PREFIX,
				namespace: "phpipam",
				labels: { app: "phpipam-import" },
			},
			spec: { ...TEMPLATE_SPEC, ttlSecondsAfterFinished: JOB_TTL_SECONDS },
		});
		const s = await state();
		expect(s.lastJob).toBe(`${JOB_PREFIX}1`);
		expect(s.lastStartedAt).toEqual(now);
		expect(s.lastFingerprint).toMatch(/^[0-9a-f]{64}$/);
	});

	test("inventory.import-on-change: with nothing changed, a pass starts nothing", async () => {
		await seen("c0:00:00:00:01:02", "192.168.8.22");
		const kube = fakeKube();
		await run(kube);
		kube.calls = [];
		// A report that only refreshes the last-seen time is no change.
		await recordSighting(db(), "london", {
			mac: "c0:00:00:00:01:02",
			ip: "192.168.8.22",
			hostname: null,
			at: new Date(now.getTime() + 60_000),
		});
		expect(await run(kube)).toBe("unchanged");
		expect(kube.calls).toEqual([]);
	});

	test("inventory.import-on-change: a new address, a new hostname or a new name each start a run", async () => {
		await seen("c0:00:00:00:01:03", "192.168.8.23");
		const kube = fakeKube();
		await run(kube);
		await seen("c0:00:00:00:01:03", "192.168.8.24");
		expect(await run(kube)).toBe("started");
		await seen("c0:00:00:00:01:03", "192.168.8.24", "tv");
		expect(await run(kube)).toBe("started");
		await database.client`
			update known_devices set name = 'living-room-tv'
			where id = (select device_id from device_macs where mac = 'c0:00:00:00:01:03')`;
		expect(await run(kube)).toBe("started");
		expect(posts(kube)).toHaveLength(4);
	});

	test("inventory.import-on-change: while an import runs, the pass waits and keeps the change for later", async () => {
		await seen("c0:00:00:00:01:04", "192.168.8.25");
		const kube = fakeKube();
		kube.jobs = [
			{
				metadata: { name: "phpipam-import-29001234" },
				status: { conditions: [{ type: "Complete", status: "True" }] },
			},
			{ metadata: { name: "phpipam-import-registry-abcde" }, status: {} },
		];
		expect(await run(kube)).toBe("busy");
		expect(posts(kube)).toEqual([]);
		expect((await state()).lastFingerprint).toBeNull();
		kube.jobs = kube.jobs.slice(0, 1);
		expect(await run(kube)).toBe("started");
	});

	test("inventory.import-on-change: a refused call is recorded, and the next good pass clears it", async () => {
		await seen("c0:00:00:00:01:05", "192.168.8.26");
		const kube = fakeKube();
		kube.status = 403;
		expect(await run(kube)).toBe("failed");
		let s = await state();
		expect(s.lastError).toBe(
			"kubernetes 403 on GET /apis/batch/v1/namespaces/phpipam/jobs",
		);
		expect(s.lastErrorAt).toEqual(now);
		expect(s.lastFingerprint).toBeNull();
		kube.status = null;
		expect(await run(kube)).toBe("started");
		s = await state();
		expect(s.lastError).toBeNull();
		expect(s.lastErrorAt).toBeNull();
	});

	test("inventory.import-on-change: without a service account the pass records why and calls nothing", async () => {
		const kube = fakeKube();
		expect(await run(kube, { apiUrl: null, token: null, ca: null })).toBe(
			"failed",
		);
		expect(kube.calls).toEqual([]);
		expect((await state()).lastError).toBe(
			"not configured: no Kubernetes service account",
		);
	});

	test("inventory.import-on-change: a burst of registry writes is one pass and one run", async () => {
		const kube = fakeKube();
		const trigger = startPhpipamTrigger({
			db,
			deps: { fetch: kube.fetch, now: () => now, settings: () => SETTINGS },
			firstDelayMs: 60_000,
			// Longer than the three writes take, shorter than the first pass.
			settleMs: 1000,
		});
		try {
			// Sightings poke the trigger themselves (recordSightings).
			await seen("c0:00:00:00:01:06", "192.168.8.27");
			await seen("c0:00:00:00:01:07", "192.168.8.28");
			await seen("c0:00:00:00:01:08", "192.168.8.29");
			await until("a run", () => posts(kube).length === 1, 5000);
			await Bun.sleep(300);
			expect(posts(kube)).toHaveLength(1);
		} finally {
			await trigger.stop();
		}
	});

	test("inventory.import-on-change: a run still going is asked again until it ends, then one run starts", async () => {
		await seen("c0:00:00:00:01:09", "192.168.8.30");
		const kube = fakeKube();
		kube.jobs = [{ metadata: { name: "phpipam-import-29001235" } }];
		const trigger = startPhpipamTrigger({
			db,
			deps: { fetch: kube.fetch, now: () => now, settings: () => SETTINGS },
			firstDelayMs: 0,
			retryMs: 30,
		});
		try {
			await until(
				"two busy passes",
				() =>
					kube.calls.filter((c) => c.path.includes("labelSelector")).length >=
					2,
			);
			expect(posts(kube)).toEqual([]);
			kube.jobs = [];
			await until("a run", () => posts(kube).length === 1);
		} finally {
			await trigger.stop();
		}
	});
});
