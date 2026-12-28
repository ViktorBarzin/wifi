/**
 * The built server over HTTP (`bun run build` first) with a real Postgres
 * (TEST_DATABASE_URL) and the mock Authentik from @viktorbarzin/auth/testing:
 * health and metrics ports, the auth wall, CSRF, the sign-in flow, request +
 * approve, the guest retry, the router API (format 2 for London's
 * london-roles agent, format 3 for site-agent), the registry's consumer
 * endpoints, the device page and a prompt exit on SIGTERM. The full approval
 * through the admin page runs in e2e/auth.spec.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
	type BuiltServer,
	CookieJar,
	follow,
	type MockAuthentik,
	startBuiltServer,
	startMockAuthentik,
} from "@viktorbarzin/auth/testing";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import { EVERYONE_GRANTS, ROLE_GRANTS, ROLES } from "#/lib/roles";
import * as schema from "./db/schema.server";
import { bumpSites } from "./registry.server";
import { setHash } from "./report.server";
import { sha256Hex } from "./wifi.server";

const APP_DIR = resolve(import.meta.dir, "../..");
const ENTRY = resolve(APP_DIR, ".output/server/index.mjs");
const adminUrl = process.env.TEST_DATABASE_URL;
const ready = Boolean(adminUrl) && existsSync(ENTRY);

let database: Awaited<ReturnType<typeof migratedTestDatabase>>;
let mock: MockAuthentik;
let server: BuiltServer;

const ROUTER_TOKEN = "router-token-0123456789abcdef0123456789";
const ROUTER = { authorization: `Bearer ${ROUTER_TOKEN}` };
const LONDON = { authorization: "Bearer london-token-0123456789abcdef0123" };
const SOFIA = { authorization: "Bearer sofia-token-0123456789abcdef01234" };
const PHPIPAM = { authorization: "Bearer phpipam-token-0123456789abcdef012" };
const CLICKHOUSE = {
	authorization: "Bearer clickhouse-token-0123456789abcdef",
};
const token = (headers: { authorization: string }) =>
	headers.authorization.replace("Bearer ", "");
const POLL_MS = 1_500;

beforeAll(async () => {
	if (!ready) return;
	database = await migratedTestDatabase({
		adminUrl: adminUrl as string,
		migrationsFolder: resolve(APP_DIR, "drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "http_test",
	});
	mock = await startMockAuthentik({
		clientId: app.slug,
		usersGroup: app.usersGroup,
	});
	mock.addUser({ username: "guest", email: null, groups: ["Public Guests"] });
	server = await startBuiltServer({
		entry: ENTRY,
		cwd: APP_DIR,
		env: {
			DATABASE_URL: database.url,
			OIDC_DISCOVERY_URL: mock.discoveryUrl,
			OIDC_CLIENT_ID: mock.clientId,
			OIDC_CLIENT_SECRET: mock.clientSecret,
			BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
			AUTHENTIK_API_URL: mock.apiUrl,
			AUTHENTIK_READER_TOKEN: mock.readerToken,
			AUTHENTIK_APPROVER_TOKEN: mock.approverToken,
			ROUTER_TOKEN,
			ROUTER_TOKEN_LONDON: token(LONDON),
			ROUTER_TOKEN_SOFIA: token(SOFIA),
			REGISTRY_TOKEN_PHPIPAM: token(PHPIPAM),
			REGISTRY_TOKEN_CLICKHOUSE: token(CLICKHOUSE),
			ROUTER_POLL_TIMEOUT_MS: String(POLL_MS),
		},
		origin: (port) => ({ PUBLIC_ORIGINS: `http://127.0.0.1:${port}` }),
	});
}, 60_000);

afterAll(async () => {
	if (!ready) return;
	await server?.stop();
	await mock?.stop();
	await database?.drop();
});

async function signIn(username: string, path = "/api/auth/start?return=%2F") {
	mock.session = null;
	mock.loginAs = username;
	const jar = new CookieJar();
	const result = await follow(`${server.origin}${path}`, jar, server.origin);
	return { jar, ...result };
}

function get(
	path: string,
	jar: CookieJar | null,
	headers: Record<string, string> = {},
) {
	return fetch(`${server.origin}${path}`, {
		redirect: "manual",
		headers: { ...(jar ? { cookie: jar.header() } : {}), ...headers },
	});
}

/**
 * The href of the page's own sign-in link (in main, not the header's), or
 * null when there is none. The link holds an icon before its text.
 */
function signInHref(html: string): string | null {
	const main = html.slice(html.indexOf("<main"));
	return (
		/<a\b[^>]*\bhref="([^"]*)"[^>]*>(?:(?!<\/a>)[\s\S])*Sign in<\/a>/.exec(
			main,
		)?.[1] ?? null
	);
}

function putLeases(body: string, headers: Record<string, string> = ROUTER) {
	return fetch(`${server.origin}/api/router/leases`, {
		method: "PUT",
		headers: { "content-type": "text/plain", ...headers },
		body,
	});
}

function pollRoles(
	since: number,
	leases: string,
	headers: Record<string, string> = ROUTER,
) {
	return get(
		`/api/router/roles?since=${since}&leases=${leases}`,
		null,
		headers,
	);
}

function pollState(
	query: string,
	headers: Record<string, string> = LONDON,
): Promise<Response> {
	return get(`/api/router/state?${query}`, null, headers);
}

function putReport(
	body: string,
	headers: Record<string, string> = LONDON,
	format = "3",
) {
	return fetch(`${server.origin}/api/router/report?format=${format}`, {
		method: "PUT",
		headers: { "content-type": "text/plain", ...headers },
		body,
	});
}

function db() {
	return drizzle({ client: database.client, schema });
}

async function siteVersion(site: string): Promise<number> {
	const [row] =
		await database.client`select version from sites where id = ${site}`;
	return Number(row?.version);
}

const KIND_ORDER = ["dev", "host", "own"];
const order = (kind: string | undefined) => KIND_ORDER.indexOf(kind ?? "");

/** The role and grant lines every managed site gets (role.same-everywhere). */
function ruleLines(): string[] {
	return [
		...EVERYONE_GRANTS.map((g) =>
			g.proto === "any"
				? `all ${g.dst} any`
				: `all ${g.dst} ${g.proto}/${g.ports}`,
		),
		...ROLES.flatMap((role) =>
			ROLE_GRANTS[role].map((g) =>
				g.proto === "any"
					? `role ${role} ${g.dst} any`
					: `role ${role} ${g.dst} ${g.proto}/${g.ports}`,
			),
		),
	];
}

/** A Known device with a role, a name, an owner and a London reservation, written straight to the tables. */
async function seedDevice(opts: {
	macs: string[];
	name: string | null;
	role: string | null;
	owner: string | null;
	london: string | null;
}): Promise<string> {
	const sql = database.client;
	let ownerId: string | null = null;
	if (opts.owner !== null) {
		const [person] = await sql`
			insert into people (name) values (${opts.owner})
			on conflict (name) do update set name = excluded.name returning id`;
		ownerId = person?.id ?? null;
	}
	const [device] = await sql`
		insert into known_devices (name, role, owner_id)
		values (${opts.name}, ${opts.role}, ${ownerId}) returning id`;
	for (const mac of opts.macs)
		await sql`insert into device_macs (mac, device_id) values (${mac}, ${device?.id})`;
	const first = opts.macs[0];
	if (opts.london !== null && first)
		await sql`insert into site_reservations (mac, site, ip, source)
			values (${first}, 'london', ${opts.london}, 'registry')`;
	await db().transaction((tx) => bumpSites(tx, "all"));
	return device?.id as string;
}

/** The events stream, which needs a signed-in member. */
function events(jar: CookieJar | null, headers: Record<string, string> = {}) {
	return get("/api/events", jar, {
		"sec-fetch-site": "same-origin",
		...headers,
	});
}

describe.skipIf(!ready)("the built server", () => {
	test("/healthz answers ok", async () => {
		const res = await get("/healthz", null);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "ok" });
	});

	test("/favicon.ico answers with an icon, signed in or not (round 7)", async () => {
		const res = await get("/favicon.ico", null);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type") ?? "").toContain("icon");
		expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
	});

	test("/metrics is served on METRICS_PORT only", async () => {
		await get("/healthz", null);
		const metrics = await fetch(`${server.metricsOrigin}/metrics`);
		expect(metrics.status).toBe(200);
		const text = await metrics.text();
		expect(text).toContain("process_cpu_user_seconds_total");
		expect(text).toMatch(
			/^http_requests_total\{method="GET",handler="\/healthz",status="2xx"\} [1-9]/m,
		);
		const publicRes = await get("/metrics", null);
		expect(publicRes.status).toBe(404);
		expect(await publicRes.text()).not.toContain(
			"process_cpu_user_seconds_total",
		);
	});

	test("the LISTEN connection opens at boot", async () => {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const rows = await database.client`
				select pid from pg_stat_activity
				where datname = current_database() and query ilike ${`listen%${app.realtimeChannel}%`}`;
			const text = await (
				await fetch(`${server.metricsOrigin}/metrics`)
			).text();
			if (rows.length === 1 && /^realtime_listen_connected 1$/m.test(text))
				break;
			if (Date.now() > deadline) throw new Error("no LISTEN at boot");
			await Bun.sleep(100);
		}
	});

	test("/api/events is 401 without a session, and a forged forward-auth header changes nothing", async () => {
		for (const headers of [{}, { "x-authentik-username": "admin" }] as Record<
			string,
			string
		>[]) {
			const res = await events(null, headers);
			expect(res.status).toBe(401);
			expect((await res.json()).error.code).toBe("unauthorized");
		}
	});

	test("the router API is 401 with no body for a missing or wrong token, and format 2 only for a London token", async () => {
		for (const headers of [
			{},
			{ authorization: "Bearer wrong" },
			SOFIA,
			PHPIPAM,
		] as Record<string, string>[]) {
			const poll = await pollRoles(0, "0".repeat(64), headers);
			expect(poll.status).toBe(401);
			expect(await poll.text()).toBe("");
			const put = await putLeases(
				"aa:00:00:00:01:01 192.168.8.70 x\n",
				headers,
			);
			expect(put.status).toBe(401);
			expect(await put.text()).toBe("");
		}
	});

	test("lease PUT: 204 and stored; a bad line is 400; the poll says whether it needs the table", async () => {
		const table =
			"aa:00:00:00:01:01 192.168.8.70 laptop\naa:00:00:00:01:02 192.168.8.71 *\n";
		const put = await putLeases(table);
		expect(put.status).toBe(204);
		const rows = await database.client`
			select mac::text, host(ip) as ip, hostname from sightings
			where site = 'london' and mac::text like 'aa:00:00:00:01:%' order by mac`;
		expect(rows).toEqual([
			{ mac: "aa:00:00:00:01:01", ip: "192.168.8.70", hostname: "laptop" },
			{ mac: "aa:00:00:00:01:02", ip: "192.168.8.71", hostname: null },
		]);
		const bad = await putLeases("aa:00:00:00:01:03 192.168.8.72 x\nnonsense\n");
		expect(bad.status).toBe(400);
		expect(await bad.text()).toContain("line 2");

		// The format-2 list's version is London's site version.
		const version = await siteVersion("london");
		const started = Date.now();
		const same = await pollRoles(
			Number(version),
			sha256Hex(new TextEncoder().encode(table)),
		);
		expect(same.status).toBe(200);
		expect(same.headers.get("content-type")).toContain("text/plain");
		expect(await same.text()).toBe(`unchanged ${version}\nleases ok\n`);
		expect(Date.now() - started).toBeGreaterThanOrEqual(POLL_MS - 100);
		const other = await pollRoles(Number(version), "f".repeat(64));
		expect(await other.text()).toBe(`unchanged ${version}\nleases needed\n`);
		const [{ last_router_poll: polled }] =
			await database.client`select last_router_poll from sync_state`;
		expect(Date.now() - polled.getTime()).toBeLessThan(10_000);
	});

	test("the poll answers at once with the full list when the router is behind", async () => {
		const res = await pollRoles(999_999, "0".repeat(64));
		// The format-2 list's version is London's site version.
		const version = await siteVersion("london");
		expect((await res.text()).split("\n").slice(0, 2)).toEqual([
			`version ${version}`,
			"leases needed",
		]);
	});

	test("a malformed poll query is 400", async () => {
		for (const query of [
			`since=x&leases=${"0".repeat(64)}`,
			"since=1&leases=abc",
			"since=1",
		]) {
			const res = await get(`/api/router/roles?${query}`, null, ROUTER);
			expect(res.status).toBe(400);
		}
	});

	test("migrate.london-data: format 2 serves London's agent from the registry, the same with either London token", async () => {
		await seedDevice({
			macs: ["aa:00:00:00:09:01"],
			name: "f2-camera",
			role: "iot",
			owner: null,
			london: "192.168.8.209",
		});
		const legacy = await get(
			`/api/router/roles?since=999999&leases=${"0".repeat(64)}&format=2`,
			null,
			ROUTER,
		);
		const london = await get(
			`/api/router/roles?since=999999&leases=${"0".repeat(64)}&format=2`,
			null,
			LONDON,
		);
		expect(legacy.status).toBe(200);
		const body = await legacy.text();
		expect(await london.text()).toBe(body);
		const lines = body.split("\n");
		expect(lines[0]).toBe(`version ${await siteVersion("london")}`);
		expect(lines).toContain("aa:00:00:00:09:01 iot f2-camera 192.168.8.209");
		expect(body.endsWith("\n")).toBe(true);
	});

	let phoneId = "";

	test("sync.every-site: format 3 gives a managed site its rules, roles, reservations and owned devices; no flush lines", async () => {
		phoneId = await seedDevice({
			macs: ["aa:00:00:00:0a:01", "aa:00:00:00:0a:02"],
			name: "f3-phone",
			role: "admin",
			owner: "Viktor Barzin",
			london: "192.168.8.199",
		});
		const res = await pollState(
			`format=3&since=0&set=${"0".repeat(64)}&wait=0`,
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/plain");
		const body = await res.text();
		expect(body.endsWith("\n")).toBe(true);
		const lines = body.slice(0, -1).split("\n");
		expect(lines.slice(0, 3)).toEqual([
			`version ${await siteVersion("london")}`,
			"mode enforce",
			"set needed",
		]);
		const rules = ruleLines();
		expect(lines.slice(3, 3 + rules.length)).toEqual(rules);
		const kinds = lines.map((line) => line.split(" ")[0]);
		const rest = kinds.slice(3 + rules.length);
		// dev lines, then host lines, then own lines.
		expect(rest).toEqual([...rest].sort((a, b) => order(a) - order(b)));
		expect(lines).toContain("dev aa:00:00:00:0a:01 admin");
		expect(lines).toContain("dev aa:00:00:00:0a:02 admin");
		expect(lines).toContain("host aa:00:00:00:0a:01 192.168.8.199 f3-phone");
		expect(lines).toContain(
			`own ${phoneId} f3-phone Viktor_Barzin aa:00:00:00:0a:01,aa:00:00:00:0a:02`,
		);
		expect(kinds).not.toContain("flush");
		const devs = lines.filter((l) => l.startsWith("dev "));
		expect(devs).toEqual([...devs].sort());
	});

	test("site.observe-only: Sofia's body has no rules, roles or reservations, only its presence lines", async () => {
		const res = await pollState(
			`format=3&since=0&set=${"0".repeat(64)}&wait=0`,
			SOFIA,
		);
		expect(res.status).toBe(200);
		const lines = (await res.text()).slice(0, -1).split("\n");
		expect(lines.slice(0, 3)).toEqual([
			`version ${await siteVersion("sofia")}`,
			"mode log",
			"set needed",
		]);
		expect(lines.slice(3).every((l) => l.startsWith("own "))).toBe(true);
		expect(lines).toContain(
			`own ${phoneId} f3-phone Viktor_Barzin aa:00:00:00:0a:01,aa:00:00:00:0a:02`,
		);
	});

	test("reservation.one-per-mac-per-site: two MACs of one device on one address are one host line, as one router section", async () => {
		const id = await seedDevice({
			macs: ["aa:00:00:00:0a:12", "aa:00:00:00:0a:11"],
			name: "f3-tv",
			role: null,
			owner: null,
			london: "192.168.8.198",
		});
		await database.client`insert into site_reservations (mac, site, ip, source, device_id)
			values ('aa:00:00:00:0a:11', 'london', '192.168.8.198', 'router', ${id})`;
		await db().transaction((tx) => bumpSites(tx, "all"));
		try {
			const res = await pollState(
				`format=3&since=0&set=${"0".repeat(64)}&wait=0`,
			);
			const lines = (await res.text()).slice(0, -1).split("\n");
			const hosts = lines.filter((l) => l.startsWith("host "));
			expect(hosts).toContain(
				"host aa:00:00:00:0a:11,aa:00:00:00:0a:12 192.168.8.198 f3-tv",
			);
			expect(hosts.filter((l) => l.includes("192.168.8.198"))).toHaveLength(1);
			// Sorted by their first MAC.
			expect(hosts).toEqual([...hosts].sort());
		} finally {
			await database.client`delete from known_devices where id = ${id}`;
			await db().transaction((tx) => bumpSites(tx, "all"));
		}
	});

	test("site.observe-only: an observed body has no all line, which the agent reads as observe", async () => {
		const res = await pollState(
			`format=3&since=0&set=${"0".repeat(64)}&wait=0`,
			SOFIA,
		);
		const kinds = (await res.text())
			.slice(0, -1)
			.split("\n")
			.map((l) => l.split(" ")[0]);
		expect(kinds).not.toContain("all");
		expect(kinds).not.toContain("host");
	});

	test("sync.site-status: a report answers ok <version>; the poll then answers unchanged only while the router's set matches", async () => {
		const hosts = "host aa:00:00:00:0a:01 192.168.8.199 f3-phone\n";
		const put = await putReport(
			`pool 192.168.8.100 192.168.8.249\n${hosts}lease aa:00:00:00:0a:01 192.168.8.199 Viktors-iPhone\n`,
		);
		expect(put.status).toBe(200);
		const version = await siteVersion("london");
		expect(await put.text()).toBe(`ok ${version}\n`);
		const hash = setHash([
			{ macs: ["aa:00:00:00:0a:01"], ip: "192.168.8.199", name: "f3-phone" },
		]);

		const started = Date.now();
		const same = await pollState(`format=3&since=${version}&set=${hash}`);
		expect(await same.text()).toBe(`unchanged ${version}\n`);
		expect(Date.now() - started).toBeGreaterThanOrEqual(POLL_MS - 100);

		for (const set of ["f".repeat(64), "unreadable"]) {
			const other = await pollState(
				`format=3&since=${version}&set=${set}&wait=0`,
			);
			const lines = (await other.text()).split("\n");
			expect(lines.slice(0, 3)).toEqual([
				`version ${version}`,
				"mode enforce",
				"set needed",
			]);
		}
		const [site] =
			await database.client`select last_sync_at from sites where id = 'london'`;
		const synced: Date = site?.last_sync_at;
		expect(Date.now() - synced.getTime()).toBeLessThan(10_000);
	});

	test("sync.cycle-bound: a held format-3 poll wakes on a registry write's NOTIFY, well before its timeout", async () => {
		const version = await siteVersion("london");
		const hash = setHash([
			{ macs: ["aa:00:00:00:0a:01"], ip: "192.168.8.199", name: "f3-phone" },
		]);
		const started = Date.now();
		const poll = pollState(`format=3&since=${version}&set=${hash}`);
		await Bun.sleep(300);
		await db().transaction((tx) => bumpSites(tx, ["london"]));
		const body = await (await poll).text();
		expect(Date.now() - started).toBeLessThan(POLL_MS - 200);
		expect(body.split("\n").slice(0, 3)).toEqual([
			`version ${version + 1}`,
			"mode enforce",
			"set ok",
		]);
	});

	test("the format-3 endpoints: 401 with no body for a bad token, 409 format for another format, 400 for a bad query, 422 naming a bad line", async () => {
		for (const headers of [
			{},
			{ authorization: "Bearer wrong" },
			PHPIPAM,
		] as Record<string, string>[]) {
			const poll = await pollState(
				`format=3&since=0&set=${"0".repeat(64)}&wait=0`,
				headers,
			);
			expect(poll.status).toBe(401);
			expect(await poll.text()).toBe("");
			const put = await putReport(
				"pool 192.168.8.100 192.168.8.249\n",
				headers,
			);
			expect(put.status).toBe(401);
			expect(await put.text()).toBe("");
		}
		const poll2 = await pollState(`format=2&since=0&set=${"0".repeat(64)}`);
		expect(poll2.status).toBe(409);
		expect(await poll2.text()).toBe("format\n");
		const put2 = await putReport(
			"pool 192.168.8.100 192.168.8.249\n",
			LONDON,
			"2",
		);
		expect(put2.status).toBe(409);
		expect(await put2.text()).toBe("format\n");
		for (const query of [
			"format=3&since=x&set=unreadable",
			"format=3&since=1&set=abc",
			"format=3&since=1",
			`format=3&since=1&set=${"0".repeat(64)}&wait=2`,
		])
			expect((await pollState(query)).status).toBe(400);
		const bad = await putReport(
			"pool 192.168.8.100 192.168.8.249\nflush aa:00:00:00:0a:01\n",
		);
		expect(bad.status).toBe(422);
		expect(await bad.text()).toBe("flush aa:00:00:00:0a:01\n");
	});

	test("device.no-guest-network: Sofia's report records main-LAN sightings at Sofia and never its guest network", async () => {
		const put = await putReport(
			"lease aa:00:00:00:0a:02 192.168.1.150 Viktors-iPhone\nlease aa:00:00:00:0b:01 192.168.11.20 visitor\nblock aa:00:00:00:0a:02 10.0.20.100 tcp/6443 3\n",
			SOFIA,
		);
		expect(put.status).toBe(200);
		expect(await put.text()).toBe(`ok ${await siteVersion("sofia")}\n`);
		const rows = await database.client`
			select mac::text, host(ip) as ip from sightings
			where site = 'sofia' and mac::text like 'aa:00:00:00:0_:0_' order by mac`;
		expect(rows).toEqual([{ mac: "aa:00:00:00:0a:02", ip: "192.168.1.150" }]);
		const [device] = await database.client`
			select last_site from known_devices where id = ${phoneId}`;
		expect(device?.last_site).toBe("sofia");
	});

	test("sync.site-status: only a poll at the site's current version stamps its last sync; a router stuck behind, or its reports, never do", async () => {
		await database.client`update sites set last_sync_at = null where id = 'sofia'`;
		const lastSync = async () => {
			const [row] =
				await database.client`select last_sync_at from sites where id = 'sofia'`;
			return row?.last_sync_at ?? null;
		};
		const metric = async () =>
			/^wifi_site_last_sync_timestamp_seconds\{site="sofia"\} /m.test(
				await (await fetch(`${server.metricsOrigin}/metrics`)).text(),
			);
		const version = await siteVersion("sofia");
		const set = `set=${"0".repeat(64)}&wait=0`;
		// A router that refused the body keeps polling with its old version and reporting.
		for (const since of [0, version - 1]) {
			const res = await pollState(`format=3&since=${since}&${set}`, SOFIA);
			expect(res.status).toBe(200);
			await res.text();
		}
		const put = await putReport(
			"lease aa:00:00:00:0a:02 192.168.1.150 Viktors-iPhone\n",
			SOFIA,
		);
		expect(put.status).toBe(200);
		expect(await lastSync()).toBeNull();
		expect(await metric()).toBe(false);

		const res = await pollState(`format=3&since=${version}&${set}`, SOFIA);
		expect(res.status).toBe(200);
		await res.text();
		const synced: Date | null = await lastSync();
		expect(Date.now() - (synced?.getTime() ?? 0)).toBeLessThan(10_000);
		expect(await metric()).toBe(true);
	});

	test("consumer.cluster-only: each registry endpoint takes only its own consumer's token", async () => {
		for (const [path, own, others] of [
			["/api/registry/names", PHPIPAM, [CLICKHOUSE, LONDON, ROUTER]],
			["/api/registry/macs.tsv", CLICKHOUSE, [PHPIPAM, LONDON, SOFIA]],
		] as const) {
			for (const headers of [{}, ...others] as Record<string, string>[]) {
				const res = await get(path, null, headers);
				expect(res.status).toBe(401);
				expect(await res.text()).toBe("");
			}
			const res = await get(path, null, own);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain(
				"text/tab-separated-values",
			);
		}
	});

	test("inventory.names-from-registry: names lists a named device once, at the site it was seen at last (name.resolves-last-seen)", async () => {
		const text = await (await get("/api/registry/names", null, PHPIPAM)).text();
		const lines = text.split("\n");
		expect(lines[0]).toBe("name\tsite\tip\tmacs");
		expect(lines.filter((l) => l.startsWith("f3-phone\t"))).toEqual([
			"f3-phone\tsofia\t192.168.1.150\taa:00:00:00:0a:01,aa:00:00:00:0a:02",
		]);
		// Never seen anywhere: no address to publish.
		expect(text).not.toContain("f2-camera");
	});

	test("logs.resolve-at-query: macs.tsv gives each MAC its device and owner", async () => {
		const text = await (
			await get("/api/registry/macs.tsv", null, CLICKHOUSE)
		).text();
		const lines = text.split("\n");
		expect(lines[0]).toBe("mac\tdevice\towner");
		expect(lines).toContain("aa:00:00:00:0a:01\tf3-phone\tViktor Barzin");
		expect(lines).toContain("aa:00:00:00:0a:02\tf3-phone\tViktor Barzin");
		expect(lines).toContain("aa:00:00:00:09:01\tf2-camera\t");
	});

	test("/metrics has the router's last poll time and the role change counter", async () => {
		await pollRoles(999_999, "0".repeat(64));
		const text = await (await fetch(`${server.metricsOrigin}/metrics`)).text();
		const seconds = Number(
			/^wifi_router_last_poll_timestamp_seconds (\S+)$/m.exec(text)?.[1],
		);
		expect(Math.abs(Date.now() / 1000 - seconds)).toBeLessThan(30);
		expect(text).toMatch(/^wifi_role_changes_total \d+$/m);
		// sync.site-status: one gauge per site that has synced.
		for (const site of ["london", "sofia"]) {
			const at = Number(
				new RegExp(
					`^wifi_site_last_sync_timestamp_seconds\\{site="${site}"\\} (\\S+)$`,
					"m",
				).exec(text)?.[1],
			);
			expect(Math.abs(Date.now() / 1000 - at)).toBeLessThan(60);
		}
	});

	test("the home page shows a signed-out visitor a sign-in link, with 200", async () => {
		const res = await get("/", null);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain(app.displayName);
		expect(signInHref(html)).toBe("/api/auth/start?return=%2F");
		expect(html).not.toContain('data-testid="username"');
	});

	test("the home page finds this device by X-Real-IP, and explains when it cannot", async () => {
		await putLeases("aa:00:00:00:02:01 192.168.8.80 tv\n");
		await database.client`
			update known_devices set role = 'iot'
			where id = (select device_id from device_macs where mac = 'aa:00:00:00:02:01')`;
		const html = await (
			await get("/", null, { "x-real-ip": "192.168.8.80" })
		).text();
		expect(html).toContain("aa:00:00:00:02:01");
		expect(html).toMatch(
			/data-testid="device-role"[^>]*><span\b[^>]*\bdata-role="iot"[^>]*>(?:(?!<\/span>)[\s\S])*iot<\/span>/,
		);
		const away = await (
			await get("/", null, { "x-real-ip": "10.9.9.9" })
		).text();
		expect(away).toContain('data-testid="device-unknown"');
		expect(away).toContain("Devices");
	});

	test("pages and redirects refuse to be framed", async () => {
		for (const path of [
			"/pending",
			"/healthz",
			"/api/router/roles",
			"/api/auth/finish?return=/",
		]) {
			const res = await get(path, null);
			expect(res.headers.get("content-security-policy")).toBe(
				"frame-ancestors 'none'",
			);
			expect(res.headers.get("x-frame-options")).toBe("DENY");
		}
	});

	test("a cross-origin POST is refused before it reaches a handler", async () => {
		for (const path of ["/_serverFn/anything", "/api/router/leases"]) {
			const res = await fetch(`${server.origin}${path}`, {
				method: "PUT",
				headers: {
					origin: "https://evil.example",
					cookie: `__Host-${app.slug}.session_token=x`,
				},
			});
			expect(res.status).toBe(403);
			expect((await res.json()).error.code).toBe("forbidden");
		}
	});

	test("a member signs in and gets a __Host- session cookie", async () => {
		mock.addUser({ username: "member@example.com", groups: [app.usersGroup] });
		const { jar, hops, response } = await signIn("member@example.com");
		expect(hops.at(-1)?.url).toBe(`${server.origin}/`);
		expect(response.status).toBe(200);
		const session = jar.raw.find((c) =>
			c.startsWith(`__Host-${app.slug}.session_token=`),
		);
		expect(session?.toLowerCase()).toContain("httponly");
		expect(session?.toLowerCase()).not.toContain("domain=");
		expect(await response.text()).toContain("member@example.com");
		const stream = await events(jar);
		expect(stream.status).toBe(200);
		await stream.body?.cancel();
	});

	test("a non-member gets 403 access_pending and an access request; approval lets them in", async () => {
		const user = mock.addUser({ username: "stranger@example.com", groups: [] });
		const { jar, hops } = await signIn("stranger@example.com");
		expect(hops.at(-1)?.url).toBe(`${server.origin}/`);
		const res = await events(jar);
		expect(res.status).toBe(403);
		expect((await res.json()).error.code).toBe("access_pending");
		const rows =
			await database.client`select status from access_requests where sub = ${user.uid}`;
		expect(rows).toEqual([{ status: "pending" }]);

		// An admin approves (here at the provider; e2e/auth.spec.ts goes through
		// the admin page). The next re-check lets the person in.
		user.groups.push(app.usersGroup);
		await database.client`update member_checks set checked_at = now() - interval '16 minutes' where sub = ${user.uid}`;
		const stream = await events(jar);
		expect(stream.status).toBe(200);
		await stream.body?.cancel();
	});

	test("the admin page is for the admins group: every device, and a link to access requests", async () => {
		await putLeases("aa:00:00:00:03:01 192.168.8.90 printer\n");
		mock.addUser({ username: "chief@example.com", groups: [app.adminsGroup] });
		const admin = await signIn(
			"chief@example.com",
			"/api/auth/start?return=%2Fadmin",
		);
		expect(admin.hops.at(-1)?.url).toBe(`${server.origin}/admin`);
		const html = await admin.response.text();
		expect(html).toContain('data-testid="admin-home"');
		expect(html).toContain('data-mac="aa:00:00:00:03:01"');
		expect(html).toContain('href="/admin/requests"');
		mock.addUser({ username: "worker@example.com", groups: [app.usersGroup] });
		const member = await signIn(
			"worker@example.com",
			"/api/auth/start?return=%2Fadmin",
		);
		const refused = await member.response.text();
		expect(refused).toContain("admins only");
		expect(refused).not.toContain('data-testid="admin-home"');
		expect(refused).not.toContain("aa:00:00:00:03:01");
	});

	test("bearer tokens work for /api/events, and a bad one does not fall back to the cookie", async () => {
		const user = mock.addUser({
			username: "cli@example.com",
			groups: [app.usersGroup],
		});
		const token = await mock.mintAccessToken({
			sub: user.uid,
			preferred_username: user.username,
			groups: user.groups,
		});
		const ok = await events(null, { authorization: `Bearer ${token}` });
		expect(ok.status).toBe(200);
		await ok.body?.cancel();
		const { jar } = await signIn("cli@example.com");
		expect(
			(await events(jar, { authorization: "Bearer not-a-jwt" })).status,
		).toBe(401);
	});

	test("the anonymous guest gets prompt=login once", async () => {
		mock.addUser({ username: "real@example.com", groups: [app.usersGroup] });
		mock.session = "guest";
		mock.loginAs = "real@example.com";
		mock.authorizations.length = 0;
		const jar = new CookieJar();
		const { hops } = await follow(
			`${server.origin}/api/auth/start?return=%2F`,
			jar,
			server.origin,
		);
		expect(mock.authorizations.map((a) => [a.prompt, a.user])).toEqual([
			[null, "guest"],
			["login", "real@example.com"],
		]);
		expect(hops.at(-1)?.url).toBe(`${server.origin}/`);
	});

	test("every log line is JSON", async () => {
		await fetch(`${server.origin}/_serverFn/garbage`, {
			method: "POST",
			headers: { origin: server.origin, "content-type": "application/json" },
			body: "{}",
		});
		await Bun.sleep(200);
		const notJson = server.logs.filter((line) => {
			try {
				const record = JSON.parse(line) as Record<string, unknown>;
				return !(
					record.timestamp &&
					record.severity_text &&
					record["logger.name"] &&
					"body" in record
				);
			} catch {
				return true;
			}
		});
		expect(notJson).toEqual([]);
	});

	test("SIGTERM exits 0 within the drain window, even with an SSE stream open", async () => {
		mock.addUser({
			username: "streamer@example.com",
			groups: [app.usersGroup],
		});
		const { jar } = await signIn("streamer@example.com");
		const controller = new AbortController();
		const events = await fetch(`${server.origin}/api/events`, {
			signal: controller.signal,
			headers: {
				cookie: jar.header(),
				accept: "text/event-stream",
				"sec-fetch-site": "same-origin",
			},
		});
		expect(events.status).toBe(200);
		await events.body?.getReader().read();
		const started = Date.now();
		server.kill("SIGTERM");
		const code = await Promise.race([
			server.exited,
			Bun.sleep(8_000).then(() => "still running"),
		]);
		expect(code).toBe(0);
		expect(Date.now() - started).toBeLessThan(6_000);
		controller.abort();
	}, 15_000);
});
