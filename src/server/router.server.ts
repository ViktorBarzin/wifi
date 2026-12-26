/**
 * The site routers' long polls. A router sends the version it holds; the
 * answer comes at once when the version differs, else when a write's NOTIFY
 * arrives on the app's one LISTEN connection, else at the timeout. Nothing
 * polls the database in a loop: the wait reads the version once, then again
 * only after each realtime event.
 *
 * format 1 and 2 (`/api/router/roles`) serve London's london-roles agent and
 * stay as the rollback path; format 3 (`/api/router/state`,
 * contracts/router-api.md) serves site-agent at every site.
 */
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { EVERYONE_GRANTS, grantSpec, ROLE_GRANTS, ROLES } from "#/lib/roles";
import {
	deviceMacs,
	knownDevices,
	people,
	type SiteRow,
	siteReservations,
	sites,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import { realtime } from "./realtime.server";
import { setHash, storedHosts } from "./report.server";
import {
	listRoles,
	listRouterEntries,
	markRouterPoll,
	readSyncState,
	type SyncState,
} from "./wifi.server";

/** The realtime topic of held router polls; role writes publish to every topic. */
const ROUTER_TOPIC = "wifi:router";

/** A text/plain answer for the router. `null` body: no detail (the 401). */
export function plainText(status: number, body: string | null): Response {
	return new Response(body, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

/** The event types of an SSE stream, one per frame that names one. */
async function* sseEventTypes(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		buffer += decoder.decode(value, { stream: true });
		for (
			let end = buffer.indexOf("\n\n");
			end >= 0;
			end = buffer.indexOf("\n\n")
		) {
			const frame = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const type = /^event: ?(.+)$/m.exec(frame)?.[1];
			if (type) yield type;
		}
	}
}

function whenAborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/**
 * The value `read` gives once `done` holds for it, or at `timeoutMs`, or
 * when `signal` aborts (the router hung up) or the stream closes (the pod is
 * shutting down), whichever comes first. It waits on the app's one LISTEN
 * connection: nothing polls the database in a loop.
 */
async function waitUntil<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<T> {
	const stop = new AbortController();
	const abort = () => stop.abort();
	const timer = setTimeout(abort, timeoutMs);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	// Subscribe before the first read, so a write between the read and the
	// wait still wakes us. The stream closes when `stop` aborts.
	const stream = realtime.subscribe(
		new Request("http://wifi.invalid/router-poll", { signal: stop.signal }),
		ROUTER_TOPIC,
	).body;
	const reader = stream?.getReader() ?? null;
	try {
		// The first poll after boot may come before LISTEN is up.
		await Promise.race([
			realtime.start().catch(() => {}),
			whenAborted(stop.signal),
		]);
		let value = await read();
		if (reader === null) return value;
		const events = sseEventTypes(reader);
		// Any event (a write, or a resync after LISTEN reconnected) means
		// "read again".
		while (!done(value) && !stop.signal.aborted) {
			if ((await events.next()).done) break;
			value = await read();
		}
		return value;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		stop.abort();
		await reader?.cancel().catch(() => {});
	}
}

/**
 * The sync state once its version differs from `since`, or at `timeoutMs`,
 * or when `signal` aborts or the stream closes (waitUntil).
 */
export function waitForRoles(
	db: Db | Tx,
	since: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<SyncState> {
	return waitUntil(
		() => readSyncState(db),
		(state) => state.rolesVersion !== since,
		timeoutMs,
		signal,
	);
}

export interface PollOptions {
	/** The role-list version the router holds. */
	since: number;
	/** SHA-256 hex of the router's lease table. */
	leases: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** 1: `<mac> <role>` for devices with a role. 2: `<mac> <role|guest> <name|-> <fixed ip|->` for devices with a role or a name. */
	format?: 1 | 2;
}

/**
 * The poll's text/plain body: `version <N>` and the full list (see
 * PollOptions.format), or
 * `unchanged <N>`; then `leases needed` or `leases ok`. Every line ends in
 * `\n`, so busybox `read` sees the last one.
 */
export async function pollRoles(
	db: Db | Tx,
	opts: PollOptions,
): Promise<string> {
	await markRouterPoll(db);
	const state = await waitForRoles(db, opts.since, opts.timeoutMs, opts.signal);
	const changed = state.rolesVersion !== opts.since;
	const lines = [
		`${changed ? "version" : "unchanged"} ${state.rolesVersion}`,
		opts.leases.toLowerCase() === state.leasesHash
			? "leases ok"
			: "leases needed",
	];
	if (changed && opts.format === 2)
		for (const e of await listRouterEntries(db))
			lines.push(
				`${e.mac} ${e.role ?? "guest"} ${e.name ?? "-"} ${e.fixedIp ?? "-"}`,
			);
	else if (changed)
		for (const { mac, role } of await listRoles(db))
			lines.push(`${mac} ${role}`);
	return lines.map((line) => `${line}\n`).join("");
}

/** What a format-3 poll sends: the version the router holds and its reservation set's hash. */
export interface StateOptions {
	since: number;
	/** SHA-256 hex of the router's host set (report.server.ts setHash), or "unreadable". */
	set: string;
	/** false: answer at once (`&wait=0`). */
	wait: boolean;
	timeoutMs: number;
	signal?: AbortSignal;
}

async function readSite(db: Db | Tx, id: string): Promise<SiteRow | null> {
	const [site] = await db.select().from(sites).where(eq(sites.id, id));
	return site ?? null;
}

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The router's set is the one the registry last stored; "unreadable" and a site that never reported are not. */
function setMatches(site: SiteRow, set: string): boolean {
	const stored = storedHosts(site.lastRouterSet);
	return stored !== null && setHash(stored) === set.toLowerCase();
}

/** `dev <mac> <role>`: every MAC of every device with a role, whatever site it was seen at. */
async function devLines(db: Db | Tx): Promise<string[]> {
	const rows = await db
		.select({ mac: deviceMacs.mac, role: knownDevices.role })
		.from(deviceMacs)
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.where(isNotNull(knownDevices.role));
	return rows
		.filter((r) => r.role !== null)
		.sort((a, b) => byteOrder(a.mac, b.mac))
		.map((r) => `dev ${r.mac} ${r.role}`);
}

/** `host <mac> <ip> <name|->`: every reservation at the site that has an address. */
async function hostLines(db: Db | Tx, siteId: string): Promise<string[]> {
	const rows = await db
		.select({
			mac: siteReservations.mac,
			ip: sql<string>`host(${siteReservations.ip})`,
			name: knownDevices.name,
		})
		.from(siteReservations)
		.innerJoin(deviceMacs, eq(deviceMacs.mac, siteReservations.mac))
		.innerJoin(knownDevices, eq(knownDevices.id, deviceMacs.deviceId))
		.where(
			and(eq(siteReservations.site, siteId), isNotNull(siteReservations.ip)),
		);
	return rows
		.sort((a, b) => byteOrder(a.mac, b.mac))
		.map((r) => `host ${r.mac} ${r.ip} ${r.name ?? "-"}`);
}

/**
 * The owner field of an `own` line: one token, the person's name with
 * whitespace (and the quote and backslash the agent refuses) as `_`.
 */
export function ownerToken(name: string): string {
	return name.trim().replace(/[\s"\\]+/g, "_");
}

/** `own <device-id> <name|-> <owner> <mac>,...`: every owned device, for presence (R6). */
async function ownLines(db: Db | Tx): Promise<string[]> {
	const rows = await db
		.select({
			id: knownDevices.id,
			name: knownDevices.name,
			owner: people.name,
			mac: deviceMacs.mac,
		})
		.from(knownDevices)
		.innerJoin(people, eq(people.id, knownDevices.ownerId))
		.innerJoin(deviceMacs, eq(deviceMacs.deviceId, knownDevices.id));
	const devices = new Map<
		string,
		{ name: string | null; owner: string; macs: string[] }
	>();
	for (const r of rows) {
		const d = devices.get(r.id) ?? { name: r.name, owner: r.owner, macs: [] };
		d.macs.push(r.mac);
		devices.set(r.id, d);
	}
	return [...devices]
		.sort(([a], [b]) => byteOrder(a, b))
		.map(
			([id, d]) =>
				`own ${id} ${d.name ?? "-"} ${ownerToken(d.owner)} ${d.macs.sort(byteOrder).join(",")}`,
		);
}

/**
 * The format-3 body for `siteId` (contracts/router-api.md), or null when no
 * such site exists. Held until the site's version differs from `since`
 * (unless `wait` is false), then `unchanged <N>` when the router is current
 * and its set matches, else the whole body: `version`, `mode`, `set ok|needed`;
 * at a managed site the `all`, `role`, `dev` and `host` lines; at a presence
 * site the `own` lines. An observed site gets no rules and no reservations
 * (site.observe-only). `since=0` is a router with no state, which always
 * gets the whole body. A poll whose `since` is the site's current version
 * stamps the site's last sync (sync.site-status); a router stuck behind
 * never does.
 */
export async function pollState(
	db: Db | Tx,
	siteId: string,
	opts: StateOptions,
): Promise<string | null> {
	// Stamp only a router that holds the current version: one that keeps
	// re-polling with an older one (it refused a body) is not syncing.
	const current = await db
		.update(sites)
		.set({ lastSyncAt: sql`now()` })
		.where(and(eq(sites.id, siteId), eq(sites.version, opts.since)))
		.returning({ id: sites.id });
	if (current.length === 0 && (await readSite(db, siteId)) === null)
		return null;
	const read = async () => {
		const site = await readSite(db, siteId);
		if (!site) throw new Error(`site ${siteId} vanished`);
		return site;
	};
	const site = opts.wait
		? await waitUntil(
				read,
				(s) => s.version !== opts.since,
				opts.timeoutMs,
				opts.signal,
			)
		: await read();
	const setOk = setMatches(site, opts.set);
	if (site.version === opts.since && opts.since !== 0 && setOk)
		return `unchanged ${site.version}\n`;
	const lines = [
		`version ${site.version}`,
		`mode ${site.mode}`,
		`set ${setOk ? "ok" : "needed"}`,
	];
	if (site.manage === "manage") {
		for (const grant of EVERYONE_GRANTS) lines.push(`all ${grantSpec(grant)}`);
		for (const role of ROLES)
			for (const grant of ROLE_GRANTS[role])
				lines.push(`role ${role} ${grantSpec(grant)}`);
		lines.push(...(await devLines(db)), ...(await hostLines(db, site.id)));
	}
	if (site.haSite) lines.push(...(await ownLines(db)));
	return lines.map((line) => `${line}\n`).join("");
}
