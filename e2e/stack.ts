/**
 * The e2e stack, run by Playwright's webServer with Bun: a migrated throwaway
 * database (TEST_DATABASE_URL), the mock Authentik, the built server on
 * E2E_PORT, and a control API on E2E_CONTROL_PORT that the specs (which run
 * under Node) use to drive the mock and the database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMockAuthentik } from "@viktorbarzin/auth/testing";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";

import { app } from "../src/app.config";

const APP_DIR = resolve(import.meta.dir, "..");
const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl)
	throw new Error("TEST_DATABASE_URL must point at a Postgres for e2e");
const port = Number(process.env.E2E_PORT);
const controlPort = Number(process.env.E2E_CONTROL_PORT);
const origin = `http://127.0.0.1:${port}`;
// Mail goes to this file, one JSON line per mail (MAIL_OUTBOX, test mode only).
const tempDir = mkdtempSync(join(tmpdir(), "wifi-e2e-"));
const outbox = join(tempDir, "outbox.jsonl");
await writeFile(outbox, "");

const database = await migratedTestDatabase({
	adminUrl,
	migrationsFolder: resolve(APP_DIR, "drizzle"),
	lockKey: app.migrationLockKey,
	prefix: "e2e_test",
});
const mock = await startMockAuthentik({
	clientId: app.slug,
	usersGroup: app.usersGroup,
});
mock.addUser({ username: "guest", email: null, groups: ["Public Guests"] });

// This stack runs the Authentik mode: no Cloud variables from the shell.
const inherited: Record<string, string | undefined> = { ...process.env };
for (const key of Object.keys(inherited))
	if (key.startsWith("CLOUD_")) delete inherited[key];
const server = Bun.spawn(
	[process.execPath, resolve(APP_DIR, ".output/server/index.mjs")],
	{
		cwd: APP_DIR,
		env: {
			...inherited,
			NODE_ENV: "test",
			HOST: "127.0.0.1",
			PORT: String(port),
			METRICS_PORT: "0",
			PUBLIC_ORIGINS: origin,
			DATABASE_URL: database.url,
			OIDC_DISCOVERY_URL: mock.discoveryUrl,
			OIDC_CLIENT_ID: mock.clientId,
			OIDC_CLIENT_SECRET: mock.clientSecret,
			BETTER_AUTH_SECRET: "e2e-secret-0123456789abcdef0123456789abcdef",
			AUTHENTIK_API_URL: mock.apiUrl,
			AUTHENTIK_READER_TOKEN: mock.readerToken,
			AUTHENTIK_APPROVER_TOKEN: mock.approverToken,
			// Role request mail lands in the outbox; the network read stays
			// off in test (NETWORK_READ unset), the role expiry loop on.
			MAIL_OUTBOX: outbox,
			ADMIN_EMAILS: "boss@example.com",
		},
		stdout: "inherit",
		stderr: "inherit",
	},
);

async function listenPid(): Promise<number | null> {
	const rows = await database.client`
		select pid from pg_stat_activity
		where datname = current_database() and query ilike ${`listen%${app.realtimeChannel}%`}`;
	return (rows[0] as { pid: number } | undefined)?.pid ?? null;
}

const control = Bun.serve({
	hostname: "127.0.0.1",
	port: controlPort,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		const body =
			request.method === "POST"
				? ((await request.json()) as Record<string, unknown>)
				: {};
		if (pathname === "/user") {
			const user = mock.addUser({
				username: String(body.username),
				groups: (body.groups as string[] | undefined) ?? [],
			});
			return Response.json({ uid: user.uid });
		}
		if (pathname === "/login-as") {
			mock.session = null;
			mock.loginAs = String(body.username);
			return Response.json({ ok: true });
		}
		if (pathname === "/device") {
			// A MAC a site router reported, as a lease report records it: a
			// sighting at the site whose main LAN holds the address, and a new
			// unnamed Known device for a MAC nobody owns.
			const mac = String(body.mac);
			const ip = String(body.ip);
			const hostname =
				body.hostname === undefined ? null : String(body.hostname);
			const [site] = (await database.client`
				select id from sites where lan_cidr >>= ${ip}::inet
				order by masklen(lan_cidr) desc limit 1`) as { id: string }[];
			if (!site)
				return new Response(`${ip} is on no main LAN`, { status: 422 });
			await database.client.begin(async (tx) => {
				const [owned] = (await tx`
					select device_id from device_macs where mac = ${mac}::macaddr`) as {
					device_id: string;
				}[];
				let deviceId = owned?.device_id;
				if (!deviceId) {
					const [created] = (await tx`
						insert into known_devices default values returning id`) as {
						id: string;
					}[];
					if (!created)
						throw new Error("known_devices insert returned nothing");
					deviceId = created.id;
					await tx`insert into device_macs (mac, device_id) values (${mac}::macaddr, ${deviceId})`;
				}
				await tx`
					insert into sightings (mac, site, ip, hostname, last_seen_at)
					values (${mac}::macaddr, ${site.id}, ${ip}::inet, ${hostname}, now())
					on conflict (mac, site) do update
					set ip = excluded.ip, hostname = excluded.hostname, last_seen_at = now()`;
				await tx`
					update known_devices set last_site = ${site.id}, last_seen_at = now()
					where id = ${deviceId}`;
			});
			return Response.json({ ok: true, site: site.id });
		}
		if (pathname === "/silent-role") {
			// A role written without NOTIFY: only a resync can show it.
			await database.client`
				update known_devices set role = ${body.role === null ? null : String(body.role)}::device_role
				where id = (select device_id from device_macs where mac = ${String(body.mac)}::macaddr)`;
			return Response.json({ ok: true });
		}
		if (pathname === "/suggest") {
			// A merge suggestion, as the suggestion pass writes it.
			await database.client`
				insert into merge_suggestions (device_id, target_id, evidence)
				values (
					(select device_id from device_macs where mac = ${String(body.mac)}::macaddr),
					(select device_id from device_macs where mac = ${String(body.target)}::macaddr),
					array[${String(body.evidence)}]::text[])
				on conflict do nothing`;
			return Response.json({ ok: true });
		}
		if (pathname === "/site-sync") {
			// A site's last sync, minutes ago; null: never synced.
			const ago = body.minutesAgo;
			await database.client`
				update sites set last_sync_at = ${
					typeof ago === "number"
						? new Date(Date.now() - ago * 60_000).toISOString()
						: null
				}::timestamptz
				where id = ${String(body.site)}`;
			return Response.json({ ok: true });
		}
		if (pathname === "/conflict") {
			// A router edit the registry overwrote.
			await database.client`
				insert into sync_conflicts (site, device_id, kind, router_value, registry_value)
				values (
					${String(body.site)},
					(select device_id from device_macs where mac = ${String(body.mac)}::macaddr),
					${String(body.kind)}::conflict_kind,
					${JSON.stringify(body.router ?? null)}::jsonb,
					${JSON.stringify(body.registry ?? null)}::jsonb)`;
			return Response.json({ ok: true });
		}
		if (pathname === "/would-block") {
			// An unsampled log-mode count from a router report.
			await database.client`
				insert into would_block (site, mac, dst, port, count)
				values (${String(body.site)}, ${String(body.mac)}::macaddr, ${String(body.dst)}::inet,
					${String(body.port)}, ${Number(body.count)})`;
			return Response.json({ ok: true });
		}
		if (pathname === "/port-check") {
			// A port check result, as a check pass records it: the MAC's
			// check at its address, replacing its open ports.
			const mac = String(body.mac);
			const ip = String(body.ip);
			const open = body.open as {
				port: number;
				scheme: string | null;
				title: string | null;
			}[];
			const checkedAt = new Date(
				Date.now() - Number(body.minutesAgo ?? 0) * 60_000,
			).toISOString();
			await database.client.begin(async (tx) => {
				await tx`
					insert into port_checks (mac, site, ip, checked_at)
					values (${mac}::macaddr,
						(select id from sites where lan_cidr >>= ${ip}::inet
							order by masklen(lan_cidr) desc limit 1),
						${ip}::inet, ${checkedAt}::timestamptz)
					on conflict (mac) do update
					set site = excluded.site, ip = excluded.ip, checked_at = excluded.checked_at`;
				await tx`delete from open_ports where mac = ${mac}::macaddr`;
				for (const p of open)
					await tx`
						insert into open_ports (mac, port, scheme, title)
						values (${mac}::macaddr, ${p.port}, ${p.scheme}, ${p.title})`;
			});
			return Response.json({ ok: true });
		}
		if (pathname === "/reservation") {
			// A Site reservation; ip null: pending.
			await database.client`
				insert into site_reservations (mac, site, ip, source)
				values (${String(body.mac)}::macaddr, ${String(body.site)},
					${body.ip === null ? null : String(body.ip)}::inet, 'registry')`;
			return Response.json({ ok: true });
		}
		if (pathname === "/name") {
			// A device name an admin gave earlier.
			await database.client`
				update known_devices set name = ${String(body.name)}
				where id = (select device_id from device_macs where mac = ${String(body.mac)}::macaddr)`;
			return Response.json({ ok: true });
		}
		if (pathname === "/device-id") {
			const [row] = (await database.client`
				select device_id from device_macs where mac = ${String(body.mac)}::macaddr`) as {
				device_id: string;
			}[];
			if (!row) return new Response("no such MAC", { status: 404 });
			return Response.json({ id: row.device_id });
		}
		if (pathname === "/end-date-passed") {
			// A temporary role whose end date has just passed (role.end-date).
			const rows = await database.client`
				update known_devices set role_ends_at = now() - interval '1 second'
				where role_ends_at is not null
					and id = (select device_id from device_macs where mac = ${String(body.mac)}::macaddr)
				returning id`;
			if (rows.length === 0)
				return new Response("no temporary role", { status: 409 });
			return Response.json({ ok: true });
		}
		if (pathname === "/mail") {
			// Every mail sent so far, oldest first.
			const text = await readFile(outbox, "utf8");
			return Response.json(
				text
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map((line) => JSON.parse(line)),
			);
		}
		if (pathname === "/mail-clear") {
			await writeFile(outbox, "");
			return Response.json({ ok: true });
		}
		if (pathname === "/site-networks") {
			// The networks a read of the address inventory left, as the read
			// pass writes them; `error` set: the last read failed after that.
			const rows = (body.rows ?? []) as {
				id: number;
				siteName: string | null;
				cidr: string;
				kind: string;
				vlan: number | null;
				description?: string;
			}[];
			const readAt =
				body.readAt === undefined || body.readAt === null
					? null
					: String(body.readAt);
			const error =
				body.error === undefined || body.error === null
					? null
					: String(body.error);
			await database.client.begin(async (tx) => {
				await tx`delete from site_networks`;
				for (const r of rows)
					await tx`
						insert into site_networks
							(phpipam_subnet_id, site_name, cidr, kind, vlan, description, read_at)
						values (${r.id}, ${r.siteName}, ${r.cidr}::cidr, ${r.kind}::network_kind,
							${r.vlan}, ${r.description ?? ""},
							coalesce(${readAt}::timestamptz, now()))`;
				await tx`
					insert into network_sync (id, last_read_at, last_error, last_error_at)
					values (1, ${readAt}::timestamptz, ${error},
						case when ${error}::text is null then null else now() end)
					on conflict (id) do update
					set last_read_at = excluded.last_read_at,
						last_error = excluded.last_error,
						last_error_at = excluded.last_error_at`;
			});
			return Response.json({ ok: true });
		}
		if (pathname === "/kill-listen") {
			const pid = await listenPid();
			if (pid === null) return new Response("no LISTEN", { status: 409 });
			await database.client`select pg_terminate_backend(${pid})`;
			return Response.json({ pid });
		}
		if (pathname === "/listen-pid")
			return Response.json({ pid: await listenPid() });
		return new Response("not found", { status: 404 });
	},
});

let stopping = false;
async function stop() {
	if (stopping) return;
	stopping = true;
	server.kill("SIGTERM");
	await Promise.race([server.exited, Bun.sleep(3_000)]);
	server.kill(9);
	await control.stop(true);
	await mock.stop();
	await database.drop();
	rmSync(tempDir, { recursive: true, force: true });
	process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
void server.exited.then((code) => {
	if (!stopping) {
		console.error(`server exited with ${code}`);
		void stop();
	}
});
