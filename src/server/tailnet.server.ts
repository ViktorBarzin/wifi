/**
 * The tailnet policy push (specs/001-device-registry, role.tailnet,
 * device.tailnet-link; contracts/consumers.md "Headscale policy push"): a
 * background loop that, every minute, builds the policy from the base
 * policy and the linked Known devices (#/lib/tailnet-policy), compares it
 * with Headscale's live one, and sets it when they differ, after
 * Headscale's own check accepts it.
 *
 * - The 60 s pass meets outcome.role-applies-in-5min with no "dirty" flag:
 *   a role, link or base change is simply a different policy on the next
 *   pass.
 * - The registry is the only writer of the live policy. A live policy that
 *   is neither the one built nor the one last set (its SHA-256 in
 *   `tailnet_sync`) is an out-of-band write: it counts in `drift_count`,
 *   which feeds the HeadscalePolicyDrift alert, and the same pass puts the
 *   built policy back (a drift that cannot be put back counts on every
 *   pass). A restored Headscale database heals the same way.
 * - Any failure (check refused, key rejected, Headscale down) records
 *   `last_error` and leaves the live policy as it was, the last good one.
 *   The loop never throws. A refused check refuses the whole policy, so one
 *   role grant that breaks a base `tests` entry holds back every change:
 *   /admin shows the reason (readTailnetStatus), HeadscalePolicyPushFailing
 *   fires after 10 minutes of failed passes, and HeadscalePolicyPushStale
 *   when no pass has been in sync for an hour.
 * - No lock: the Deployment runs 1 replica with the Recreate strategy, so
 *   two pods never run the loop at once (as ports.server.ts).
 */
import { createHash } from "node:crypto";
import { getLogger } from "@viktorbarzin/log";
import { eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { TailnetStatusView } from "#/lib/registry";
import { buildTailnetPolicy, type TailnetLink } from "#/lib/tailnet-policy";
import { knownDevices, tailnetSync } from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import type { TailnetSettings } from "./env.server";

type Conn = Db | Tx;

const log = getLogger("wifi.tailnet");

/** How often the loop compares and pushes. */
export const TICK_MS = 60 * 1000;
/** The wait after boot before the first pass. */
export const FIRST_PASS_DELAY_MS = 10 * 1000;
/** The longest one Headscale call may take. */
export const REQUEST_TIMEOUT_MS = 10 * 1000;
/** How often the key list is read for the registry key's expiry. */
export const KEY_CHECK_EVERY_MS = 60 * 60 * 1000;
/** `hskey-api-` and the key's 12-character prefix, which may contain `-`. */
const KEY_PREFIX_LENGTH = 22;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export interface TailnetDeps {
	fetch: Fetcher;
	now?: () => Date;
	settings: () => TailnetSettings;
}
export type TailnetSyncState = typeof tailnetSync.$inferSelect;

/** A failed pass; its message is what `last_error` records. */
class SyncError extends Error {}

// ---------------------------------------------------------- the client

const nodesBody = z.object({
	nodes: z
		.array(
			z.object({ id: z.string(), ipAddresses: z.array(z.string()).nullish() }),
		)
		.nullish(),
});
const apiKeysBody = z.object({
	apiKeys: z
		.array(z.object({ prefix: z.string(), expiration: z.string().nullish() }))
		.nullish(),
});
const policyBody = z.object({
	policy: z.string(),
	updatedAt: z.string().nullish(),
});
const errorBody = z.object({ message: z.string() });

export interface ApiKeyInfo {
	/** `hskey-api-<12 characters>`, without the listing's `-***`. */
	prefix: string;
	expiration: Date | null;
}

/** Headscale's v1 API with a bearer key; every call ends within REQUEST_TIMEOUT_MS. */
export function headscaleClient(
	apiUrl: string,
	apiKey: string,
	fetch: Fetcher,
) {
	const base = `${apiUrl.replace(/\/+$/, "")}/api/v1`;
	async function call(
		method: string,
		path: string,
		body?: unknown,
	): Promise<Response> {
		let response: Response;
		try {
			response = await fetch(`${base}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${apiKey}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new SyncError("unreachable");
		}
		if (response.status === 401 || response.status === 403)
			throw new SyncError("unauthorized");
		return response;
	}
	async function ok<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
		if (!response.ok) throw new SyncError(`headscale ${response.status}`);
		const parsed = schema.safeParse(await response.json().catch(() => null));
		if (!parsed.success)
			throw new SyncError("headscale sent an answer it should not");
		return parsed.data;
	}
	return {
		/** Each node's id and its first IPv4. */
		async listNodes(): Promise<Map<number, string>> {
			const { nodes } = await ok(await call("GET", "/node"), nodesBody);
			const ips = new Map<number, string>();
			for (const node of nodes ?? []) {
				const ip = (node.ipAddresses ?? []).find((a) =>
					/^\d+\.\d+\.\d+\.\d+$/.test(a),
				);
				if (ip !== undefined) ips.set(Number(node.id), ip);
			}
			return ips;
		},
		async listApiKeys(): Promise<ApiKeyInfo[]> {
			const { apiKeys } = await ok(await call("GET", "/apikey"), apiKeysBody);
			return (apiKeys ?? []).map((k) => {
				const at = k.expiration ? new Date(k.expiration) : null;
				return {
					prefix: k.prefix.replace(/-\*\*\*$/, ""),
					expiration: at && !Number.isNaN(at.getTime()) ? at : null,
				};
			});
		},
		async getPolicy(): Promise<{ policy: string; updatedAt: string | null }> {
			const { policy, updatedAt } = await ok(
				await call("GET", "/policy"),
				policyBody,
			);
			return { policy, updatedAt: updatedAt ?? null };
		},
		/** Null when Headscale accepts the policy, its tests included; else its reason. */
		async checkPolicy(policy: string): Promise<string | null> {
			const response = await call("POST", "/policy/check", { policy });
			if (response.status === 400) {
				const parsed = errorBody.safeParse(
					await response.json().catch(() => null),
				);
				return parsed.success ? parsed.data.message : "no reason given";
			}
			await ok(response, z.unknown());
			return null;
		},
		async setPolicy(policy: string): Promise<void> {
			await ok(await call("PUT", "/policy", { policy }), policyBody);
		},
	};
}

/** The expiry of the key whose first 22 characters are `apiKey`'s; null when Headscale does not list it. */
export function keyExpiry(
	apiKey: string,
	keys: readonly ApiKeyInfo[],
): Date | null {
	const prefix = apiKey.slice(0, KEY_PREFIX_LENGTH);
	return keys.find((k) => k.prefix === prefix)?.expiration ?? null;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

// ------------------------------------------------------------ the pass

/** Every Known device linked to a Headscale node. */
async function linkedDevices(db: Conn): Promise<TailnetLink[]> {
	const rows = await db
		.select({
			deviceId: knownDevices.id,
			name: knownDevices.name,
			role: knownDevices.role,
			nodeId: knownDevices.tailnetNodeId,
		})
		.from(knownDevices)
		.where(isNotNull(knownDevices.tailnetNodeId));
	return rows.flatMap((r) =>
		r.nodeId === null ? [] : [{ ...r, nodeId: r.nodeId }],
	);
}

async function update(
	db: Conn,
	values: Partial<TailnetSyncState>,
): Promise<void> {
	await db.update(tailnetSync).set(values).where(eq(tailnetSync.id, 1));
}

function missingSettings(settings: TailnetSettings): string[] {
	const names: [keyof TailnetSettings, string][] = [
		["apiUrl", "HEADSCALE_API_URL"],
		["apiKey", "HEADSCALE_API_KEY"],
		["basePolicy", "HEADSCALE_BASE_POLICY"],
	];
	return names
		.filter(([key]) => settings[key] === null)
		.map(([, name]) => name);
}

export interface TailnetPassOptions {
	/** When the key list was last read for this key, so it is read at most hourly. */
	keyChecked?: { key: string; at: Date } | null;
}

export type TailnetPassResult =
	| {
			ok: true;
			pushed: boolean;
			drift: boolean;
			keyChecked: { key: string; at: Date } | null;
	  }
	| { ok: false; error: string; keyChecked: { key: string; at: Date } | null };

/**
 * One pass: build the policy, compare it with the live one, check and set
 * it when they differ, and record the outcome in `tailnet_sync`. Never
 * throws for a Headscale or configuration failure; it records it.
 */
export async function runTailnetSync(
	db: Conn,
	deps: TailnetDeps,
	opts: TailnetPassOptions = {},
): Promise<TailnetPassResult> {
	const now = (deps.now ?? (() => new Date()))();
	let keyChecked = opts.keyChecked ?? null;
	try {
		const settings = deps.settings();
		const missingNames = missingSettings(settings);
		const { apiUrl, apiKey, basePolicy } = settings;
		if (
			missingNames.length > 0 ||
			apiUrl === null ||
			apiKey === null ||
			basePolicy === null
		)
			throw new SyncError(`not configured: ${missingNames.join(", ")}`);
		const client = headscaleClient(apiUrl, apiKey, deps.fetch);

		const nodeIps = await client.listNodes();
		if (
			keyChecked === null ||
			keyChecked.key !== apiKey ||
			now.getTime() - keyChecked.at.getTime() >= KEY_CHECK_EVERY_MS
		) {
			const expiry = keyExpiry(apiKey, await client.listApiKeys());
			if (expiry === null)
				log.warn("tailnet: Headscale does not list the registry's API key");
			await update(db, { apiKeyExpiresAt: expiry });
			keyChecked = { key: apiKey, at: now };
		}

		const links = await linkedDevices(db);
		let built: ReturnType<typeof buildTailnetPolicy>;
		try {
			built = buildTailnetPolicy(basePolicy, links, nodeIps);
		} catch (err) {
			throw new SyncError(
				`base policy: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		await update(db, { missingNodeIds: built.missing });

		const live = await client.getPolicy();
		const [row] = await db
			.select({ lastPushedSha: tailnetSync.lastPushedSha })
			.from(tailnetSync)
			.where(eq(tailnetSync.id, 1));
		const lastPushedSha = row?.lastPushedSha ?? null;
		const differs = live.policy !== built.policy;
		const drift =
			differs &&
			lastPushedSha !== null &&
			sha256(live.policy) !== lastPushedSha;
		if (drift) {
			await db
				.update(tailnetSync)
				.set({ driftCount: sql`${tailnetSync.driftCount} + 1` })
				.where(eq(tailnetSync.id, 1));
			log.warn("tailnet policy changed outside the registry; putting it back", {
				updatedAt: live.updatedAt,
			});
		}
		if (differs) {
			const refused = await client.checkPolicy(built.policy);
			if (refused !== null) throw new SyncError(`refused: ${refused}`);
			await client.setPolicy(built.policy);
			await update(db, {
				lastPushedSha: sha256(built.policy),
				lastPushedAt: now,
			});
			log.info("tailnet policy pushed", {
				links: links.length,
				missing: built.missing.length,
			});
		}
		await update(db, { lastInSyncAt: now, lastError: null });
		return { ok: true, pushed: differs, drift, keyChecked };
	} catch (err) {
		const error = err instanceof SyncError ? err.message : "failed";
		if (err instanceof SyncError) log.warn("tailnet sync failed", { error });
		else log.exception("tailnet sync failed", err);
		try {
			await update(db, { lastError: error, lastErrorAt: now });
		} catch (recordErr) {
			log.exception("tailnet sync could not record its error", recordErr);
		}
		return { ok: false, error, keyChecked };
	}
}

/**
 * The last pass's outcome for the admin page. A refused check freezes every
 * role and link change, not only the one that broke a base test, so the
 * reason is shown where the admin made the change.
 */
export async function readTailnetStatus(db: Conn): Promise<TailnetStatusView> {
	const [row] = await db
		.select({
			lastError: tailnetSync.lastError,
			lastErrorAt: tailnetSync.lastErrorAt,
			lastInSyncAt: tailnetSync.lastInSyncAt,
		})
		.from(tailnetSync)
		.where(eq(tailnetSync.id, 1));
	return {
		lastError: row?.lastError ?? null,
		lastErrorAt: row?.lastErrorAt?.toISOString() ?? null,
		lastInSyncAt: row?.lastInSyncAt?.toISOString() ?? null,
	};
}

// ----------------------------------------------------------- the loop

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
 * Start the loop: wait `firstDelayMs`, then a pass every `tickMs`. `stop()`
 * lets the current pass finish and resolves when the loop has ended.
 */
export function startTailnetSync(opts: {
	db: () => Conn;
	deps: TailnetDeps;
	tickMs?: number;
	firstDelayMs?: number;
}): { stop(): Promise<void> } {
	const controller = new AbortController();
	const { signal } = controller;
	const loop = (async () => {
		let keyChecked: { key: string; at: Date } | null = null;
		await sleep(opts.firstDelayMs ?? FIRST_PASS_DELAY_MS, signal);
		while (!signal.aborted) {
			try {
				const result = await runTailnetSync(opts.db(), opts.deps, {
					keyChecked,
				});
				keyChecked = result.keyChecked;
			} catch (err) {
				log.exception("tailnet sync pass failed", err);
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
