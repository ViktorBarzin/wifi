/**
 * Open ports (specs/001-device-registry, User Story 8, ports.*): a
 * background loop that, every 6 hours, tries a short list of TCP ports on
 * the current address of each MAC seen in the last hour, asks each open
 * port for a web page and keeps its title. The admin device list shows the
 * result (listKnownDevices `ports`).
 *
 * Gentle on purpose (ports.gentle): one connection at a time, 1.5 s per
 * connect, the next only after the last one closed, because the Sofia
 * firewall's intrusion detection may read a fast sweep as a scan.
 *
 * Only sites with `sites.check_ports` on are checked: the ones the cluster
 * reaches. Before a site's first device in a pass, its router (the first
 * address of the site's main LAN) is tried once on ROUTER_PORT. A router
 * that does not answer means the tunnel or the site is down, not that every
 * device there closed every port, so that site's devices are skipped for
 * the pass and keep their last result. At a site whose router answers, a
 * device that answers nothing is recorded with nothing open.
 *
 * One pass at a time is an in-process guard: each pass is awaited before
 * the loop sleeps, so passes never overlap. No Postgres advisory lock: the
 * Deployment runs 1 replica with the Recreate strategy, so two pods never
 * run the loop at once, and a lock would hold one of the pool's 4
 * connections (a session lock) or an open transaction for a whole pass,
 * about 30 minutes. A restart loses nothing: the next pod reads what is
 * due from `port_checks.checked_at`.
 */
import { connect as netConnect } from "node:net";
import { getLogger } from "@viktorbarzin/log";
import { and, asc, desc, eq, gte, isNull, lt, or, sql } from "drizzle-orm";

import type { WebScheme } from "#/lib/ports";
import type { OpenPortView } from "#/lib/registry";
import { openPorts, portChecks, sightings, sites } from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import { publish } from "./registry.server";

type Conn = Db | Tx;

const log = getLogger("wifi.ports");

const MINUTE_MS = 60 * 1000;
/** The ports each check tries, in this order (ports.check-every-6h). */
export const CHECK_PORTS = [
	22, 80, 443, 445, 554, 1883, 5000, 8000, 8080, 8123, 8443, 9000,
] as const;
/** A MAC's check is due again this long after the last one. */
export const CHECK_EVERY_MS = 6 * 60 * MINUTE_MS;
/** Only MACs seen this recently are checked; an away device keeps its last result. */
export const SEEN_WITHIN_MS = 60 * MINUTE_MS;
/** The longest a connect waits (ports.gentle). */
export const CONNECT_TIMEOUT_MS = 1500;
/** The longest one HTTP request, body included, may take. */
export const HTTP_TIMEOUT_MS = 3000;
/** The most of a page read to find its title. */
export const BODY_LIMIT = 64 * 1024;
/** A longer title is cut to this many characters. */
export const TITLE_MAX = 120;
/** How often the loop looks for due checks. */
export const TICK_MS = 10 * MINUTE_MS;
/** The wait after boot before the first pass. */
export const FIRST_PASS_DELAY_MS = 60 * 1000;
/** The port each site's router is tried on before its devices; both routers serve their admin page there. */
export const ROUTER_PORT = 443;

/**
 * How a host answered a TCP connect: it accepted, it refused (so it is up
 * with that port closed), or nothing came back within the timeout.
 */
export type ConnectResult = "open" | "refused" | "silent";
/** Try `ip:port` for at most `timeoutMs`; the socket is closed before it resolves. */
export type Connect = (
	ip: string,
	port: number,
	timeoutMs: number,
	signal?: AbortSignal,
) => Promise<ConnectResult>;
export type Fetcher = (
	url: string,
	init: BunFetchRequestInit,
) => Promise<Response>;
export interface ProbeDeps {
	connect: Connect;
	fetch: Fetcher;
}
export type OpenPort = OpenPortView;

// ------------------------------------------------------------ probing

/**
 * The real connect, through node:net: its socket timeout ends a connect
 * that gets no answer and `destroy()` drops it. A Bun.connect raced against
 * a timer leaves the socket in SYN-SENT, still resending, so the next
 * port's connect would overlap it.
 */
export const tcpConnect: Connect = (ip, port, timeoutMs, signal) =>
	new Promise((resolve) => {
		if (signal?.aborted) {
			resolve("silent");
			return;
		}
		const socket = netConnect({ host: ip, port });
		let settled = false;
		const finish = (result: ConnectResult) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onAbort = () => finish("silent");
		signal?.addEventListener("abort", onAbort, { once: true });
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish("open"));
		socket.once("timeout", () => finish("silent"));
		// Unreachable host or network is as good as no answer.
		socket.on("error", (err: ErrnoException) =>
			finish(err.code === "ECONNREFUSED" ? "refused" : "silent"),
		);
	});

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function decodeEntities(text: string): string {
	return text.replace(
		/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi,
		(whole, name: string) => {
			if (name.startsWith("#")) {
				const code =
					name[1] === "x" || name[1] === "X"
						? Number.parseInt(name.slice(2), 16)
						: Number.parseInt(name.slice(1), 10);
				const surrogate = code >= 0xd800 && code <= 0xdfff;
				return code > 0 && code <= 0x10ffff && !surrogate
					? String.fromCodePoint(code)
					: whole;
			}
			return ENTITIES[name.toLowerCase()] ?? whole;
		},
	);
}

/**
 * C0 and C1 controls (Cc), NUL included, which Postgres text rejects, and
 * the bidi marks, embeddings, overrides and isolates (Bidi_Control) that
 * could reorder the admin label. Whitespace among them is collapsed to a
 * space first.
 */
const UNSHOWN = /[\p{Cc}\p{Bidi_Control}]/gu;

/**
 * The first `<title>` of a page, decoded, cleaned of characters that cannot
 * be stored or shown, whitespace collapsed and capped at TITLE_MAX
 * characters; null when there is none or it is empty. The page comes from
 * any device on the LAN, so nothing in it is trusted.
 */
export function extractTitle(html: string): string | null {
	const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
	if (!match?.[1]) return null;
	const title = decodeEntities(match[1])
		.replace(/\s+/g, " ")
		.replace(UNSHOWN, "")
		.replace(/ {2,}/g, " ")
		.trim();
	return title === "" ? null : Array.from(title).slice(0, TITLE_MAX).join("");
}

/** At most BODY_LIMIT bytes of a response body, as UTF-8; the rest is not read. */
async function readHead(response: Response): Promise<string> {
	const body = response.body;
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size < BODY_LIMIT) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8").decode(bytes.subarray(0, BODY_LIMIT));
}

/** A page with no content type may still be HTML (embedded devices often send none). */
function isHtml(response: Response): boolean {
	const type = response.headers.get("content-type");
	return type === null || /html/i.test(type);
}

/**
 * One HTTP request per scheme, HTTPS first on 443 and 8443 and plain HTTP
 * first elsewhere; the other scheme only when the first got no response
 * (ports.web-title). Any response is an answer, a redirect too; the title
 * is kept when it is an HTML page. Any certificate is accepted.
 */
export async function webAnswer(
	ip: string,
	port: number,
	deps: ProbeDeps,
	signal?: AbortSignal,
): Promise<{ scheme: WebScheme | null; title: string | null }> {
	const order: WebScheme[] =
		port === 443 || port === 8443 ? ["https", "http"] : ["http", "https"];
	for (const scheme of order) {
		signal?.throwIfAborted();
		const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
		let response: Response;
		try {
			response = await deps.fetch(`${scheme}://${ip}:${port}/`, {
				tls: { rejectUnauthorized: false },
				redirect: "manual",
				keepalive: false,
				proxy: false,
				signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
			});
		} catch {
			signal?.throwIfAborted();
			continue;
		}
		let title: string | null = null;
		try {
			if (isHtml(response)) title = extractTitle(await readHead(response));
			else await response.body?.cancel();
		} catch {
			// The answer counts even when its body stalls or breaks.
			signal?.throwIfAborted();
		}
		return { scheme, title };
	}
	return { scheme: null, title: null };
}

/**
 * Try every listed port on `ip`, one connection at a time: each connect is
 * closed before its port's HTTP request starts (ports.gentle). Throws when
 * `signal` aborts, so a cut-off probe records nothing.
 */
export async function probeDevice(
	ip: string,
	deps: ProbeDeps,
	signal?: AbortSignal,
): Promise<OpenPort[]> {
	const open: OpenPort[] = [];
	for (const port of CHECK_PORTS) {
		signal?.throwIfAborted();
		const result = await deps.connect(ip, port, CONNECT_TIMEOUT_MS, signal);
		signal?.throwIfAborted();
		if (result !== "open") continue;
		open.push({ port, ...(await webAnswer(ip, port, deps, signal)) });
	}
	return open;
}

// ---------------------------------------------------------- the store

/** A MAC to check, at the site and address of its latest sighting. */
export interface DueCheck {
	mac: string;
	site: string;
	ip: string;
}

/**
 * MACs whose latest sighting is within SEEN_WITHIN_MS of `now`, at a site
 * with `check_ports` on, and whose check is missing, older than
 * CHECK_EVERY_MS, or was of another address or site; never-checked first,
 * then the oldest check.
 */
export async function dueChecks(db: Conn, now: Date): Promise<DueCheck[]> {
	const seenSince = new Date(now.getTime() - SEEN_WITHIN_MS);
	const checkedBefore = new Date(now.getTime() - CHECK_EVERY_MS);
	const latest = db
		.selectDistinctOn([sightings.mac], {
			mac: sightings.mac,
			site: sightings.site,
			ip: sql<string>`host(${sightings.ip})`.as("sighted_ip"),
			lastSeenAt: sightings.lastSeenAt,
		})
		.from(sightings)
		.where(sql`family(${sightings.ip}) = 4`)
		.orderBy(asc(sightings.mac), desc(sightings.lastSeenAt))
		.as("latest");
	return db
		.select({ mac: latest.mac, site: latest.site, ip: latest.ip })
		.from(latest)
		.innerJoin(
			sites,
			and(eq(sites.id, latest.site), eq(sites.checkPorts, true)),
		)
		.leftJoin(portChecks, eq(portChecks.mac, latest.mac))
		.where(
			and(
				gte(latest.lastSeenAt, seenSince),
				or(
					isNull(portChecks.mac),
					lt(portChecks.checkedAt, checkedBefore),
					sql`host(${portChecks.ip}) <> ${latest.ip}`,
					sql`${portChecks.site} <> ${latest.site}`,
				),
			),
		)
		.orderBy(
			sql`${portChecks.checkedAt} asc nulls first`,
			desc(latest.lastSeenAt),
			asc(latest.mac),
		);
}

export interface PortCheck extends DueCheck {
	/** When the probe of this MAC started. */
	checkedAt: Date;
	open: readonly OpenPort[];
}

const sameOpen = (a: readonly OpenPort[], b: readonly OpenPort[]) =>
	a.length === b.length &&
	a.every(
		(p, i) =>
			p.port === b[i]?.port &&
			p.scheme === b[i]?.scheme &&
			p.title === b[i]?.title,
	);

/**
 * Replace a MAC's check and open ports in one transaction
 * (ports.replace-result). Open pages hear of it only when what they show
 * other than the time changed: a first check, a new address or site, or a
 * different set of ports, schemes or titles. Returns whether it did.
 */
export async function recordPortCheck(
	db: Conn,
	check: PortCheck,
): Promise<boolean> {
	const open = [...check.open].sort((a, b) => a.port - b.port);
	return db.transaction(async (tx) => {
		const [before] = await tx
			.select({
				site: portChecks.site,
				ip: sql<string>`host(${portChecks.ip})`,
			})
			.from(portChecks)
			.where(eq(portChecks.mac, check.mac))
			.for("update");
		const beforeOpen = await tx
			.select({
				port: openPorts.port,
				scheme: openPorts.scheme,
				title: openPorts.title,
			})
			.from(openPorts)
			.where(eq(openPorts.mac, check.mac))
			.orderBy(asc(openPorts.port));
		const row = {
			site: check.site,
			ip: check.ip,
			checkedAt: check.checkedAt,
		};
		await tx
			.insert(portChecks)
			.values({ mac: check.mac, ...row })
			.onConflictDoUpdate({ target: portChecks.mac, set: row });
		await tx.delete(openPorts).where(eq(openPorts.mac, check.mac));
		if (open.length > 0)
			await tx
				.insert(openPorts)
				.values(open.map((p) => ({ mac: check.mac, ...p })));
		const changed =
			before === undefined ||
			before.site !== check.site ||
			before.ip !== check.ip ||
			!sameOpen(beforeOpen, open);
		if (changed) await publish(tx, null);
		return changed;
	});
}

/** The router of each site that gets checks: the first address of its main LAN. */
async function siteRouters(db: Conn): Promise<Map<string, string>> {
	const rows = await db
		.select({
			id: sites.id,
			router: sql<string>`host(network(${sites.lanCidr}) + 1)`,
		})
		.from(sites)
		.where(eq(sites.checkPorts, true));
	return new Map(rows.map((r) => [r.id, r.router]));
}

// ----------------------------------------------------------- the loop

export interface PassResult {
	due: number;
	checked: number;
	failed: number;
	/** Checks whose result open pages were told about. */
	changed: number;
	/** Due devices left with their last result because their site gave no answer. */
	unanswered: number;
}

/**
 * One pass: probe each due MAC in turn and record its result, stamped with
 * the time its own probe started. A MAC that fails is logged and skipped;
 * one cut off by `signal` records nothing and keeps its last result.
 *
 * Each site's router is tried once, before its first due MAC. When it
 * does not answer, that site's MACs are not probed this pass and keep their
 * last result (counted as unanswered).
 */
export async function runPass(
	db: Conn,
	deps: ProbeDeps,
	opts: { now?: () => Date; signal?: AbortSignal } = {},
): Promise<PassResult> {
	const now = opts.now ?? (() => new Date());
	const { signal } = opts;
	const due = await dueChecks(db, now());
	const result: PassResult = {
		due: due.length,
		checked: 0,
		failed: 0,
		changed: 0,
		unanswered: 0,
	};
	const routers = await siteRouters(db);
	const siteUp = new Map<string, boolean>();
	for (const item of due) {
		if (signal?.aborted) break;
		let up = siteUp.get(item.site);
		if (up === undefined) {
			const router = routers.get(item.site);
			try {
				up =
					router !== undefined &&
					(await deps.connect(
						router,
						ROUTER_PORT,
						CONNECT_TIMEOUT_MS,
						signal,
					)) !== "silent";
			} catch (err) {
				if (signal?.aborted) break;
				up = false;
				log.exception("router check failed", err, { site: item.site, router });
			}
			siteUp.set(item.site, up);
			if (!up)
				log.warn(
					"site router gave no answer; its devices keep their last result",
					{
						site: item.site,
						router,
					},
				);
		}
		if (!up) {
			result.unanswered++;
			continue;
		}
		const checkedAt = now();
		let open: OpenPort[];
		try {
			open = await probeDevice(item.ip, deps, signal);
		} catch (err) {
			if (signal?.aborted) break;
			result.failed++;
			log.exception("port check failed", err, {
				mac: item.mac,
				site: item.site,
				ip: item.ip,
			});
			continue;
		}
		try {
			if (await recordPortCheck(db, { ...item, checkedAt, open }))
				result.changed++;
			result.checked++;
		} catch (err) {
			result.failed++;
			log.exception("port check failed", err, {
				mac: item.mac,
				site: item.site,
				ip: item.ip,
			});
		}
	}
	log.info("port check pass", {
		due: result.due,
		checked: result.checked,
		failed: result.failed,
		changed: result.changed,
		unanswered: result.unanswered,
		stopped: signal?.aborted ?? false,
	});
	return result;
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

/**
 * Start the loop: wait `firstDelayMs`, then a pass every `tickMs` (each
 * pass checks only what is due, so a device is checked about every 6
 * hours). `stop()` ends the pass at the next port and resolves when the
 * loop has finished.
 */
export function startPortChecks(opts: {
	db: () => Conn;
	deps: ProbeDeps;
	tickMs?: number;
	firstDelayMs?: number;
}): { stop(): Promise<void> } {
	const controller = new AbortController();
	const { signal } = controller;
	const loop = (async () => {
		await sleep(opts.firstDelayMs ?? FIRST_PASS_DELAY_MS, signal);
		while (!signal.aborted) {
			try {
				await runPass(opts.db(), opts.deps, { signal });
			} catch (err) {
				log.exception("port check pass failed", err);
			}
			await sleep(opts.tickMs ?? TICK_MS, signal);
		}
	})();
	return {
		async stop() {
			controller.abort();
			await loop;
		},
	};
}
