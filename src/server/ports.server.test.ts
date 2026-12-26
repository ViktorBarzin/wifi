/**
 * Open ports (spec 001, User Story 8). The probe runs against fakes; the
 * real connect and fetch run against loopback listeners only, never a LAN
 * address. The database tests use their own migrated database
 * (TEST_DATABASE_URL) and their own MACs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import * as schema from "./db/schema.server";
import {
	CHECK_EVERY_MS,
	CHECK_PORTS,
	CONNECT_TIMEOUT_MS,
	type Connect,
	dueChecks,
	extractTitle,
	type Fetcher,
	probeDevice,
	ROUTER_PORT,
	recordPortCheck,
	runPass,
	SEEN_WITHIN_MS,
	startPortChecks,
	TITLE_MAX,
	tcpConnect,
	webAnswer,
} from "./ports.server";
import {
	type Actor,
	deleteDevice,
	listKnownDevices,
	recordSighting,
} from "./registry.server";

// ------------------------------------------------------------- fakes

const html = (body: string) =>
	new Response(body, { headers: { "content-type": "text/html" } });

interface FakeNet {
	connect: Connect;
	fetch: Fetcher;
	/** Every connect: ip, port and timeout. */
	connects: { ip: string; port: number; timeoutMs: number }[];
	/** Every fetch URL, with whether it accepted any certificate. */
	fetches: { url: string; anyCert: boolean; redirect: string | undefined }[];
	/** The most connections (connects and fetches) open at once. */
	maxOpen: number;
}

/**
 * A network where `open` ports accept a connection, other ports refuse it,
 * and `web` URLs answer; every other URL fails like a reset connection. A
 * host for which `silent` is true answers nothing, like an unreachable one.
 */
function fakeNet(
	open: readonly number[],
	web: Record<string, () => Response> = {},
	silent: (ip: string) => boolean = () => false,
): FakeNet {
	let openNow = 0;
	const net: FakeNet = {
		connects: [],
		fetches: [],
		maxOpen: 0,
		connect: async (ip, port, timeoutMs) => {
			openNow++;
			net.maxOpen = Math.max(net.maxOpen, openNow);
			net.connects.push({ ip, port, timeoutMs });
			await Bun.sleep(1);
			openNow--;
			if (silent(ip)) return "silent";
			return open.includes(port) ? "open" : "refused";
		},
		fetch: async (url, init) => {
			openNow++;
			net.maxOpen = Math.max(net.maxOpen, openNow);
			const tls = init.tls;
			net.fetches.push({
				url,
				anyCert: tls?.rejectUnauthorized === false,
				redirect: init.redirect,
			});
			await Bun.sleep(1);
			openNow--;
			const answer = web[url];
			if (!answer) throw new Error("ECONNRESET");
			return answer();
		},
	};
	return net;
}

// ---------------------------------------------------------- titles

describe("extractTitle", () => {
	test("ports.web-title: the first title, entities decoded, whitespace collapsed", () => {
		expect(
			extractTitle(
				"<html><head><TITLE lang=en>\n  Printer &amp; Scanner &#8211; &#x48;P\t</TITLE><title>second</title>",
			),
		).toBe("Printer & Scanner \u2013 HP");
		expect(
			extractTitle("<title>&lt;b&gt; &quot;x&quot; &#39;y&#39;</title>"),
		).toBe("<b> \"x\" 'y'");
	});

	test("ports.web-title: no title, or an empty one, is null", () => {
		expect(extractTitle("<html><body>hi</body></html>")).toBeNull();
		expect(extractTitle("<title>   </title>")).toBeNull();
	});

	test("ports.web-title: a long title is capped", () => {
		const title = extractTitle(`<title>${"x".repeat(500)}</title>`);
		expect(title?.length).toBe(TITLE_MAX);
	});

	test("ports.web-title: control characters, NULs included, are dropped, so Postgres text accepts the title", () => {
		expect(extractTitle("<title>Router\0\0\0</title>")).toBe("Router");
		expect(
			extractTitle("<title>A\u0001B\u007fC\u0085D&#0;&#1;&#x9f;E</title>"),
		).toBe("ABCD&#0;E");
	});

	test("ports.web-title: bidi overrides are dropped, so a title cannot reverse its label", () => {
		expect(
			extractTitle(
				"<title>\u202egnp.exe\u202c \u2066x\u2069\u200f&#x202E;</title>",
			),
		).toBe("gnp.exe x");
	});

	test("ports.web-title: the cap never splits a character in two", () => {
		const title = extractTitle(`<title>${"x".repeat(119)}\u{1F5A8}z</title>`);
		expect(title).toBe(`${"x".repeat(119)}\u{1F5A8}`);
		expect(extractTitle("<title>a&#xD800;b</title>")).toBe("a&#xD800;b");
	});
});

// ------------------------------------------------------- the probe

describe("webAnswer", () => {
	test("ports.web-title: plain HTTP first on 80, and HTTPS is not tried when HTTP answers", async () => {
		const net = fakeNet([80], {
			"http://10.0.0.5:80/": () => html("<title>Printer Setup</title>"),
		});
		expect(await webAnswer("10.0.0.5", 80, net)).toEqual({
			scheme: "http",
			title: "Printer Setup",
		});
		expect(net.fetches.map((f) => f.url)).toEqual(["http://10.0.0.5:80/"]);
	});

	test("ports.web-title: HTTPS first on 443 and 8443", async () => {
		for (const port of [443, 8443]) {
			const net = fakeNet([port], {
				[`https://10.0.0.5:${port}/`]: () => html("<title>Router</title>"),
			});
			expect(await webAnswer("10.0.0.5", port, net)).toEqual({
				scheme: "https",
				title: "Router",
			});
			expect(net.fetches.map((f) => f.url)).toEqual([
				`https://10.0.0.5:${port}/`,
			]);
		}
	});

	test("ports.web-title: the other scheme is tried once when the first gets no response", async () => {
		const net = fakeNet([8080], {
			"https://10.0.0.5:8080/": () => html("<title>Camera</title>"),
		});
		expect(await webAnswer("10.0.0.5", 8080, net)).toEqual({
			scheme: "https",
			title: "Camera",
		});
		expect(net.fetches.map((f) => f.url)).toEqual([
			"http://10.0.0.5:8080/",
			"https://10.0.0.5:8080/",
		]);
	});

	test("ports.web-title: no answer on either scheme records the port with no scheme", async () => {
		const net = fakeNet([22]);
		expect(await webAnswer("10.0.0.5", 22, net)).toEqual({
			scheme: null,
			title: null,
		});
		expect(net.fetches).toHaveLength(2);
	});

	test("ports.web-title: a self-signed certificate is accepted, so HTTPS and its title still record", async () => {
		const net = fakeNet([443], {
			"https://10.0.0.5:443/": () => html("<title>NAS</title>"),
		});
		expect(await webAnswer("10.0.0.5", 443, net)).toEqual({
			scheme: "https",
			title: "NAS",
		});
		expect(net.fetches[0]?.anyCert).toBe(true);
	});

	test("ports.web-title: a redirect is an answer, not followed, and has no title", async () => {
		const net = fakeNet([80], {
			"http://10.0.0.5:80/": () =>
				new Response(null, {
					status: 302,
					headers: { location: "/login" },
				}),
		});
		expect(await webAnswer("10.0.0.5", 80, net)).toEqual({
			scheme: "http",
			title: null,
		});
		expect(net.fetches.map((f) => f.redirect)).toEqual(["manual"]);
	});

	test("ports.web-title: a non-HTML answer records the scheme with no title", async () => {
		const net = fakeNet([1883], {
			"http://10.0.0.5:1883/": () =>
				new Response("<title>not html</title>", {
					headers: { "content-type": "application/json" },
				}),
		});
		expect(await webAnswer("10.0.0.5", 1883, net)).toEqual({
			scheme: "http",
			title: null,
		});
	});
});

describe("probeDevice", () => {
	test("ports.check-every-6h: every listed port is tried, in order", async () => {
		const net = fakeNet([]);
		expect(await probeDevice("10.0.0.5", net)).toEqual([]);
		expect(net.connects.map((c) => c.port)).toEqual([...CHECK_PORTS]);
		expect(CHECK_PORTS).toEqual([
			22, 80, 443, 445, 554, 1883, 5000, 8000, 8080, 8123, 8443, 9000,
		]);
	});

	test("ports.gentle: one connection at a time, each connect waiting at most 1.5 s", async () => {
		const net = fakeNet([22, 80, 443, 8123], {
			"http://10.0.0.5:80/": () => html("<title>a</title>"),
			"https://10.0.0.5:443/": () => html("<title>b</title>"),
		});
		await probeDevice("10.0.0.5", net);
		expect(net.maxOpen).toBe(1);
		expect(CONNECT_TIMEOUT_MS).toBe(1500);
		expect(new Set(net.connects.map((c) => c.timeoutMs))).toEqual(
			new Set([1500]),
		);
	});

	test("ports.web-title: only open ports get HTTP requests", async () => {
		const net = fakeNet([22, 8123], {
			"http://10.0.0.5:8123/": () => html("<title>Home Assistant</title>"),
		});
		expect(await probeDevice("10.0.0.5", net)).toEqual([
			{ port: 22, scheme: null, title: null },
			{ port: 8123, scheme: "http", title: "Home Assistant" },
		]);
		expect(net.fetches.map((f) => f.url)).toEqual([
			"http://10.0.0.5:22/",
			"https://10.0.0.5:22/",
			"http://10.0.0.5:8123/",
		]);
	});

	test("ports.replace-result: an aborted probe throws instead of returning a partial result", async () => {
		const net = fakeNet([22]);
		const controller = new AbortController();
		controller.abort();
		await expect(
			probeDevice("10.0.0.5", net, controller.signal),
		).rejects.toThrow();
		expect(net.connects).toHaveLength(0);
	});
});

// ----------------------------------------- the real connect and fetch

describe("loopback only", () => {
	test("ports.gentle: tcpConnect tells an open port from a refused one", async () => {
		const listener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		expect(await tcpConnect("127.0.0.1", listener.port, 1500)).toBe("open");
		const closedPort = listener.port;
		listener.stop(true);
		expect(await tcpConnect("127.0.0.1", closedPort, 1500)).toBe("refused");
	});

	test("ports.web-title: the real fetch reads a page title over loopback", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => html("<title>Loopback &amp; Co</title>"),
		});
		try {
			expect(
				await webAnswer("127.0.0.1", server.port ?? 0, {
					connect: tcpConnect,
					fetch,
				}),
			).toEqual({ scheme: "http", title: "Loopback & Co" });
		} finally {
			await server.stop(true);
		}
	});
});

// ------------------------------------------------------- the database

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_ports",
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
	by: "sub-admin",
	admin: true,
	personId: null,
	source: null,
};
const MIN = 60_000;
const HOUR = 60 * MIN;
const now = new Date("2026-12-20T10:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

async function sight(
	mac: string,
	ip: string,
	at: Date,
	site = ip.startsWith("192.168.1.") ? "sofia" : "london",
): Promise<string> {
	await recordSighting(db(), site, { mac, ip, hostname: null, at });
	const rows: { device_id: string }[] =
		await database.client`select device_id from device_macs where mac = ${mac}::macaddr`;
	const id = rows[0]?.device_id;
	if (!id) throw new Error(`${mac} has no device`);
	return id;
}

async function deviceView(id: string) {
	const [view] = await listKnownDevices(db(), { ids: [id] });
	if (!view) throw new Error(`no device ${id}`);
	return view;
}

async function dueMacs(at: Date = now): Promise<string[]> {
	return (await dueChecks(db(), at)).map((d) => d.mac);
}

/** A site of its own, so its devices are the only ones there. */
async function addSite(id: string, lanCidr: string, checkPorts: boolean) {
	await database.client`
		insert into sites (id, lan_cidr, check_ports)
		values (${id}, ${lanCidr}::cidr, ${checkPorts})`;
}

async function checkedAt(mac: string): Promise<string | undefined> {
	const rows: { checked_at: Date }[] =
		await database.client`select checked_at from port_checks where mac = ${mac}::macaddr`;
	return rows[0]?.checked_at.toISOString();
}

async function openRows(mac: string) {
	return (await database.client`
		select port, scheme, title from open_ports where mac = ${mac}::macaddr order by port`) as {
		port: number;
		scheme: string | null;
		title: string | null;
	}[];
}

describe.skipIf(!adminUrl)("port checks in the registry", () => {
	test("ports.check-every-6h: a device seen in the last hour and never checked is due, at its current address", async () => {
		await sight("b8:00:00:00:00:01", "192.168.8.201", ago(30 * MIN));
		const due = await dueChecks(db(), now);
		expect(due).toContainEqual({
			mac: "b8:00:00:00:00:01",
			site: "london",
			ip: "192.168.8.201",
		});
	});

	test("ports.check-every-6h: a check under 6 h old is not due; an older one is", async () => {
		await sight("b8:00:00:00:00:02", "192.168.8.202", ago(10 * MIN));
		await recordPortCheck(db(), {
			mac: "b8:00:00:00:00:02",
			site: "london",
			ip: "192.168.8.202",
			checkedAt: ago(5 * HOUR),
			open: [],
		});
		expect(await dueMacs()).not.toContain("b8:00:00:00:00:02");
		const later = new Date(ago(5 * HOUR).getTime() + CHECK_EVERY_MS + MIN);
		await sight(
			"b8:00:00:00:00:02",
			"192.168.8.202",
			new Date(later.getTime() - 5 * MIN),
		);
		expect(await dueMacs(later)).toContain("b8:00:00:00:00:02");
		expect(await dueMacs(new Date(later.getTime() - 2 * MIN))).not.toContain(
			"b8:00:00:00:00:02",
		);
	});

	test("ports.check-every-6h: a device whose address changed since its check is due at the new address", async () => {
		await sight("b8:00:00:00:00:03", "192.168.8.203", ago(10 * MIN));
		await recordPortCheck(db(), {
			mac: "b8:00:00:00:00:03",
			site: "london",
			ip: "192.168.8.199",
			checkedAt: ago(1 * HOUR),
			open: [],
		});
		const due = await dueChecks(db(), now);
		expect(due).toContainEqual({
			mac: "b8:00:00:00:00:03",
			site: "london",
			ip: "192.168.8.203",
		});
	});

	test("ports.check-every-6h: the latest sighting picks the site and address", async () => {
		await sight("b8:00:00:00:00:04", "192.168.8.204", ago(50 * MIN));
		await sight("b8:00:00:00:00:04", "192.168.1.204", ago(5 * MIN));
		const due = (await dueChecks(db(), now)).filter(
			(d) => d.mac === "b8:00:00:00:00:04",
		);
		expect(due).toEqual([
			{ mac: "b8:00:00:00:00:04", site: "sofia", ip: "192.168.1.204" },
		]);
	});

	test("A device that is away: not seen in the last hour, it is not checked and keeps its last result", async () => {
		const id = await sight("b8:00:00:00:00:05", "192.168.8.205", ago(2 * HOUR));
		expect(await dueMacs()).not.toContain("b8:00:00:00:00:05");
		expect(SEEN_WITHIN_MS).toBe(HOUR);
		expect((await deviceView(id)).ports).toEqual([]);
		await recordPortCheck(db(), {
			mac: "b8:00:00:00:00:05",
			site: "london",
			ip: "192.168.8.205",
			checkedAt: ago(30 * HOUR),
			open: [{ port: 80, scheme: "http", title: "Old" }],
		});
		expect(await dueMacs()).not.toContain("b8:00:00:00:00:05");
		const view = await deviceView(id);
		expect(view.ports).toEqual([
			{
				mac: "b8:00:00:00:00:05",
				site: "london",
				ip: "192.168.8.205",
				checkedAt: ago(30 * HOUR).toISOString(),
				open: [{ port: 80, scheme: "http", title: "Old" }],
			},
		]);
	});

	test("ports.replace-result: a new check replaces the open ports, and one with nothing open clears them", async () => {
		const mac = "b8:00:00:00:00:06";
		const id = await sight(mac, "192.168.8.206", ago(5 * MIN));
		await recordPortCheck(db(), {
			mac,
			site: "london",
			ip: "192.168.8.206",
			checkedAt: ago(4 * MIN),
			open: [
				{ port: 22, scheme: null, title: null },
				{ port: 80, scheme: "http", title: "Printer Setup" },
			],
		});
		expect(await openRows(mac)).toEqual([
			{ port: 22, scheme: null, title: null },
			{ port: 80, scheme: "http", title: "Printer Setup" },
		]);
		await recordPortCheck(db(), {
			mac,
			site: "london",
			ip: "192.168.8.206",
			checkedAt: ago(3 * MIN),
			open: [{ port: 443, scheme: "https", title: null }],
		});
		expect(await openRows(mac)).toEqual([
			{ port: 443, scheme: "https", title: null },
		]);
		await recordPortCheck(db(), {
			mac,
			site: "london",
			ip: "192.168.8.206",
			checkedAt: ago(2 * MIN),
			open: [],
		});
		expect(await openRows(mac)).toEqual([]);
		const view = await deviceView(id);
		expect(view.ports).toEqual([
			{
				mac,
				site: "london",
				ip: "192.168.8.206",
				checkedAt: ago(2 * MIN).toISOString(),
				open: [],
			},
		]);
	});

	test("ports.replace-result: a check tells open pages only when what they show changes", async () => {
		const mac = "b8:00:00:00:00:07";
		await sight(mac, "192.168.8.207", ago(5 * MIN));
		const check = (at: Date, port: number) =>
			recordPortCheck(db(), {
				mac,
				site: "london",
				ip: "192.168.8.207",
				checkedAt: at,
				open: [{ port, scheme: null, title: null }],
			});
		expect(await check(ago(4 * MIN), 22)).toBe(true);
		expect(await check(ago(3 * MIN), 22)).toBe(false);
		expect(await check(ago(2 * MIN), 554)).toBe(true);
	});

	test("ports.check-every-6h: a pass probes each due device and records its open ports with the probe's start time", async () => {
		const mac = "b8:00:00:00:00:08";
		const id = await sight(mac, "192.168.8.208", ago(5 * MIN));
		const net = fakeNet([80, 9000], {
			"http://192.168.8.208:80/": () => html("<title>Printer Setup</title>"),
		});
		const result = await runPass(db(), net, { now: () => now });
		expect(result.checked).toBeGreaterThanOrEqual(1);
		expect(result.failed).toBe(0);
		expect(net.maxOpen).toBe(1);
		const view = await deviceView(id);
		expect(view.ports).toEqual([
			{
				mac,
				site: "london",
				ip: "192.168.8.208",
				checkedAt: now.toISOString(),
				open: [
					{ port: 80, scheme: "http", title: "Printer Setup" },
					{ port: 9000, scheme: null, title: null },
				],
			},
		]);
		expect(await dueMacs()).not.toContain(mac);
	});

	test("ports.replace-result: a pass stopped part-way leaves the cut-off device's last result", async () => {
		const mac = "b8:00:00:00:00:09";
		await sight(mac, "192.168.8.209", ago(5 * MIN));
		await recordPortCheck(db(), {
			mac,
			site: "london",
			ip: "192.168.8.209",
			checkedAt: ago(7 * HOUR),
			open: [{ port: 22, scheme: null, title: null }],
		});
		const controller = new AbortController();
		const net = fakeNet([80]);
		const connect = net.connect;
		net.connect = async (ip, port, timeoutMs, signal) => {
			if (ip === "192.168.8.209" && port === 443) controller.abort();
			return connect(ip, port, timeoutMs, signal);
		};
		await runPass(db(), net, { now: () => now, signal: controller.signal });
		expect(await openRows(mac)).toEqual([
			{ port: 22, scheme: null, title: null },
		]);
	});

	test("ports.check-every-6h: a failing device is logged and the pass goes on", async () => {
		await sight("b8:00:00:00:00:0a", "192.168.8.210", ago(5 * MIN));
		await sight("b8:00:00:00:00:0b", "192.168.8.211", ago(5 * MIN));
		const net = fakeNet([]);
		const connect = net.connect;
		net.connect = async (ip, port, timeoutMs, signal) => {
			if (ip === "192.168.8.210") throw new Error("boom");
			return connect(ip, port, timeoutMs, signal);
		};
		const result = await runPass(db(), net, { now: () => now });
		expect(result.failed).toBe(1);
		expect(await dueMacs()).not.toContain("b8:00:00:00:00:0b");
		expect(await dueMacs()).toContain("b8:00:00:00:00:0a");
	});

	test("ports.check-every-6h: a site the cluster cannot reach, check_ports off, gets no checks", async () => {
		await addSite("farsite", "10.77.0.0/24", false);
		await sight("b8:00:00:00:00:10", "10.77.0.10", ago(5 * MIN), "farsite");
		expect(await dueMacs()).not.toContain("b8:00:00:00:00:10");
		const sites: { id: string; check_ports: boolean }[] =
			await database.client`select id, check_ports from sites where id in ('london', 'sofia') order by id`;
		expect(sites).toEqual([
			{ id: "london", check_ports: true },
			{ id: "sofia", check_ports: true },
		]);
	});

	test("ports.replace-result: when a site's router does not answer, its devices are skipped and keep their last result", async () => {
		await addSite("cutoff", "10.78.0.0/24", true);
		const printer = "b8:00:00:00:00:12";
		await sight(printer, "10.78.0.12", ago(2 * MIN), "cutoff");
		await recordPortCheck(db(), {
			mac: printer,
			site: "cutoff",
			ip: "10.78.0.12",
			checkedAt: ago(7 * HOUR),
			open: [{ port: 80, scheme: "http", title: "Printer Setup" }],
		});
		await sight("b8:00:00:00:00:13", "10.78.0.13", ago(3 * MIN), "cutoff");
		const net = fakeNet([], {}, (ip) => ip.startsWith("10.78."));
		const result = await runPass(db(), net, { now: () => now });
		expect(await openRows(printer)).toEqual([
			{ port: 80, scheme: "http", title: "Printer Setup" },
		]);
		expect(await checkedAt(printer)).toBe(ago(7 * HOUR).toISOString());
		expect(await checkedAt("b8:00:00:00:00:13")).toBeUndefined();
		// Only the router, once: no device there is probed.
		expect(net.connects.filter((c) => c.ip.startsWith("10.78."))).toEqual([
			{ ip: "10.78.0.1", port: ROUTER_PORT, timeoutMs: CONNECT_TIMEOUT_MS },
		]);
		expect(result.unanswered).toBe(2);
	});

	test("ports.replace-result: a device that answers nothing at a site whose router answers has nothing open", async () => {
		await addSite("quiet", "10.81.0.0/24", true);
		const desktop = "b8:00:00:00:00:14";
		await sight(desktop, "10.81.0.14", ago(2 * MIN), "quiet");
		await recordPortCheck(db(), {
			mac: desktop,
			site: "quiet",
			ip: "10.81.0.14",
			checkedAt: ago(7 * HOUR),
			open: [{ port: 22, scheme: null, title: null }],
		});
		const net = fakeNet([443], {}, (ip) => ip === "10.81.0.14");
		await runPass(db(), net, { now: () => now });
		expect(net.connects.filter((c) => c.ip === "10.81.0.1")).toEqual([
			{ ip: "10.81.0.1", port: ROUTER_PORT, timeoutMs: CONNECT_TIMEOUT_MS },
		]);
		expect(await openRows(desktop)).toEqual([]);
		expect(await checkedAt(desktop)).toBe(now.toISOString());
		// So a device that drops everything waits 6 hours, not one tick, for its next probe.
		expect(await dueMacs()).not.toContain(desktop);
		expect(net.maxOpen).toBe(1);
	});

	test("ports.replace-result: deleting a device deletes its checks and open ports", async () => {
		const mac = "b8:00:00:00:00:0c";
		const id = await sight(mac, "192.168.8.212", ago(5 * MIN));
		await recordPortCheck(db(), {
			mac,
			site: "london",
			ip: "192.168.8.212",
			checkedAt: ago(1 * MIN),
			open: [{ port: 80, scheme: "http", title: "x" }],
		});
		await deleteDevice(db(), id, ADMIN);
		const checks =
			await database.client`select 1 from port_checks where mac = ${mac}::macaddr`;
		expect(checks).toHaveLength(0);
		expect(await openRows(mac)).toEqual([]);
	});

	test("ports.check-every-6h: the loop runs a pass after its first delay, and stop() ends it", async () => {
		const mac = "b8:00:00:00:00:0d";
		await sight(mac, "192.168.8.213", new Date(Date.now() - 5 * MIN));
		const net = fakeNet([5000]);
		const loop = startPortChecks({
			db: () => db(),
			deps: net,
			tickMs: 5,
			firstDelayMs: 1,
		});
		const deadline = Date.now() + 5_000;
		while ((await openRows(mac)).length === 0 && Date.now() < deadline)
			await Bun.sleep(10);
		await loop.stop();
		expect(await openRows(mac)).toEqual([
			{ port: 5000, scheme: null, title: null },
		]);
	});
});
