/**
 * Starting phpipam-import when what it reads from the registry changed
 * (inventory.import-on-change; contracts/consumers.md "phpIPAM import
 * trigger"). The importer ran every 30 minutes; now the registry starts it
 * when a name, a MAC, a sighting or a reservation changes, and its CronJob
 * runs once a day for the sources the registry does not see.
 *
 * - Every registry write that tells open pages (`publish`) and every batch
 *   of router sightings pokes the trigger. A pass follows SETTLE_MS after
 *   the first poke of a burst, so one admin edit or one router report is
 *   one pass.
 * - A pass hashes what the importer reads from the registry: the names TSV,
 *   every sighting (MAC, site, address, hostname) and every Site
 *   reservation. A hash equal to the one last handed to an import starts
 *   nothing, so a report that only refreshes last-seen times costs one read.
 * - A new hash starts one Job from the template of the CronJob
 *   `phpipam/phpipam-import`, unless one of its Jobs is still running: the
 *   pass then comes back after RETRY_MS, and the run it starts reads the
 *   newest state. phpipam-import also takes a MySQL lock, so this run and
 *   the CronJob's own never write at once.
 * - Any failure (no service account, refused, API down) is kept in
 *   `phpipam_import_sync.last_error` and retried after FAILURE_RETRY_MS. A
 *   pass never throws. DeviceRegistryPhpipamTriggerFailing fires after
 *   30 minutes of failed passes.
 * - No lock: the Deployment runs 1 replica with the Recreate strategy, so
 *   two pods never run the trigger at once (as tailnet.server.ts).
 */
import { createHash } from "node:crypto";
import { getLogger } from "@viktorbarzin/log";
import { processSingleton } from "@viktorbarzin/runtime";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { registryNames } from "./consumers.server";
import {
	phpipamImportSync,
	sightings,
	siteReservations,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import type { KubeSettings } from "./env.server";

type Conn = Db | Tx;

const log = getLogger("wifi.phpipam-import");

/** The wait after the first poke of a burst. */
export const SETTLE_MS = 30 * 1000;
/** The wait before asking again while an import is running. */
export const RETRY_MS = 60 * 1000;
/** The wait before trying again after a failed pass. */
export const FAILURE_RETRY_MS = 5 * 60 * 1000;
/** The wait after boot before the first pass. */
export const FIRST_PASS_DELAY_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;

/** The CronJob whose template a run copies (infra stacks/phpipam). */
export const NAMESPACE = "phpipam";
export const CRONJOB = "phpipam-import";
/** The label every phpipam-import Job carries, the CronJob's own included. */
const JOB_SELECTOR = "app=phpipam-import";
export const JOB_PREFIX = "phpipam-import-registry-";
/** A finished run's Job, and its pod's log, stay a day. */
export const JOB_TTL_SECONDS = 24 * 60 * 60;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface PhpipamTriggerDeps {
	fetch: Fetch;
	/** Read on every pass: the service account token rotates. */
	settings: () => KubeSettings;
	now?: () => Date;
}

export type PhpipamImportState = typeof phpipamImportSync.$inferSelect;
export type TriggerOutcome = "unchanged" | "started" | "busy" | "failed";

/** SHA-256 hex of everything phpipam-import reads from the registry. */
export async function importFingerprint(db: Conn): Promise<string> {
	const names = await registryNames(db);
	const seen = await db
		.select({
			mac: sql<string>`${sightings.mac}::text`,
			site: sightings.site,
			ip: sql<string>`host(${sightings.ip})`,
			hostname: sightings.hostname,
		})
		.from(sightings)
		.orderBy(sightings.mac, sightings.site);
	const reserved = await db
		.select({
			mac: sql<string>`${siteReservations.mac}::text`,
			site: siteReservations.site,
			ip: sql<string | null>`host(${siteReservations.ip})`,
		})
		.from(siteReservations)
		.orderBy(siteReservations.mac, siteReservations.site);
	return createHash("sha256")
		.update(names)
		.update("\0")
		.update(
			seen
				.map((r) => `${r.mac}\t${r.site}\t${r.ip}\t${r.hostname ?? ""}`)
				.join("\n"),
		)
		.update("\0")
		.update(
			reserved.map((r) => `${r.mac}\t${r.site}\t${r.ip ?? ""}`).join("\n"),
		)
		.digest("hex");
}

const condition = z.object({ type: z.string(), status: z.string() });
const jobList = z.object({
	items: z.array(
		z.object({
			metadata: z.object({ name: z.string() }),
			status: z
				.object({ conditions: z.array(condition).optional() })
				.optional(),
		}),
	),
});
const cronJob = z.object({
	spec: z.object({
		jobTemplate: z.object({
			metadata: z
				.object({
					labels: z.record(z.string(), z.string()).optional(),
					annotations: z.record(z.string(), z.string()).optional(),
				})
				.optional(),
			spec: z.record(z.string(), z.unknown()),
		}),
	}),
});
const created = z.object({ metadata: z.object({ name: z.string() }) });

/** A Job is finished once it has a true Complete or Failed condition. */
function finished(job: z.infer<typeof jobList>["items"][number]): boolean {
	return (job.status?.conditions ?? []).some(
		(c) =>
			(c.type === "Complete" || c.type === "Failed") && c.status === "True",
	);
}

const message = (err: unknown) =>
	err instanceof Error ? err.message : String(err);

/**
 * Start one phpipam-import Job from the CronJob's template, or name the Job
 * still running. Throws an Error whose message is the recorded reason.
 */
export async function startImportJob(
	settings: KubeSettings,
	fetch: Fetch,
): Promise<{ job: string } | { busy: string }> {
	const { apiUrl, token, ca } = settings;
	if (apiUrl === null || token === null)
		throw new Error("not configured: no Kubernetes service account");
	const call = async (
		method: string,
		path: string,
		body?: unknown,
	): Promise<unknown> => {
		let res: Response;
		try {
			res = await fetch(`${apiUrl}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				...(ca ? { tls: { ca } } : {}),
			} as RequestInit);
		} catch (err) {
			throw new Error(`unreachable: ${message(err)}`);
		}
		if (!res.ok) {
			await res.body?.cancel();
			throw new Error(
				`kubernetes ${res.status} on ${method} ${path.split("?")[0]}`,
			);
		}
		return res.json();
	};
	const base = `/apis/batch/v1/namespaces/${NAMESPACE}`;
	const jobs = jobList.parse(
		await call(
			"GET",
			`${base}/jobs?labelSelector=${encodeURIComponent(JOB_SELECTOR)}`,
		),
	);
	const running = jobs.items.find((j) => !finished(j));
	if (running) return { busy: running.metadata.name };
	const template = cronJob.parse(
		await call("GET", `${base}/cronjobs/${CRONJOB}`),
	).spec.jobTemplate;
	const job = created.parse(
		await call("POST", `${base}/jobs`, {
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: {
				generateName: JOB_PREFIX,
				namespace: NAMESPACE,
				labels: template.metadata?.labels,
				annotations: template.metadata?.annotations,
			},
			spec: { ...template.spec, ttlSecondsAfterFinished: JOB_TTL_SECONDS },
		}),
	);
	return { job: job.metadata.name };
}

async function readState(db: Conn): Promise<PhpipamImportState | undefined> {
	const [row] = await db
		.select()
		.from(phpipamImportSync)
		.where(eq(phpipamImportSync.id, 1));
	return row;
}

/** One pass: start an import when the fingerprint moved. Never throws. */
export async function runPhpipamTrigger(
	db: Conn,
	deps: PhpipamTriggerDeps,
): Promise<TriggerOutcome> {
	const now = deps.now?.() ?? new Date();
	const fail = async (reason: string): Promise<TriggerOutcome> => {
		log.warn("phpipam-import trigger failed", { reason });
		await db
			.update(phpipamImportSync)
			.set({ lastError: reason, lastErrorAt: now })
			.where(eq(phpipamImportSync.id, 1))
			.catch(() => {});
		return "failed";
	};
	try {
		const fingerprint = await importFingerprint(db);
		const state = await readState(db);
		if (state?.lastFingerprint === fingerprint) {
			if (state.lastError !== null)
				await db
					.update(phpipamImportSync)
					.set({ lastError: null, lastErrorAt: null })
					.where(eq(phpipamImportSync.id, 1));
			return "unchanged";
		}
		let result: { job: string } | { busy: string };
		try {
			result = await startImportJob(deps.settings(), deps.fetch);
		} catch (err) {
			return fail(message(err));
		}
		if ("busy" in result) {
			log.info("phpipam-import is running; asking again shortly", {
				job: result.busy,
			});
			return "busy";
		}
		await db
			.update(phpipamImportSync)
			.set({
				lastFingerprint: fingerprint,
				lastStartedAt: now,
				lastJob: result.job,
				lastError: null,
				lastErrorAt: null,
			})
			.where(eq(phpipamImportSync.id, 1));
		log.info("phpipam-import started", { job: result.job });
		return "started";
	} catch (err) {
		return fail(`registry: ${message(err)}`);
	}
}

interface Trigger {
	poke(): void;
}

/** The running trigger, one per process: routes and the boot plugin are two module graphs. */
const current = () =>
	processSingleton("wifi.phpipam-import", () => ({
		trigger: null as Trigger | null,
	}));

/** Ask for a pass soon; a no-op while PHPIPAM_IMPORT_TRIGGER is off. */
export function pokePhpipamImport(): void {
	current().trigger?.poke();
}

/**
 * The trigger the Nitro plugin starts: a first pass after boot, then a pass
 * SETTLE_MS after a poke, again after RETRY_MS while an import runs and
 * after FAILURE_RETRY_MS when a pass failed. Passes never overlap.
 */
export function startPhpipamTrigger(opts: {
	db: () => Conn;
	deps: PhpipamTriggerDeps;
	settleMs?: number;
	retryMs?: number;
	failureRetryMs?: number;
	firstDelayMs?: number;
}): { poke(): void; stop(): Promise<void> } {
	const settleMs = opts.settleMs ?? SETTLE_MS;
	const retryMs = opts.retryMs ?? RETRY_MS;
	const failureRetryMs = opts.failureRetryMs ?? FAILURE_RETRY_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** When the pending pass is due; a later request keeps the earlier time. */
	let due = Number.POSITIVE_INFINITY;
	let running: Promise<void> | null = null;
	let pokedWhileRunning = false;
	let stopped = false;

	const schedule = (ms: number) => {
		const at = Date.now() + ms;
		if (stopped || at >= due) return;
		if (timer !== null) clearTimeout(timer);
		due = at;
		timer = setTimeout(fire, ms);
	};
	const fire = () => {
		timer = null;
		due = Number.POSITIVE_INFINITY;
		if (running !== null) {
			pokedWhileRunning = true;
			return;
		}
		running = (async () => {
			const outcome = await runPhpipamTrigger(opts.db(), opts.deps);
			running = null;
			if (outcome === "busy") schedule(retryMs);
			else if (outcome === "failed") schedule(failureRetryMs);
			if (pokedWhileRunning) {
				pokedWhileRunning = false;
				schedule(settleMs);
			}
		})();
	};

	const trigger: Trigger = { poke: () => schedule(settleMs) };
	current().trigger = trigger;
	schedule(opts.firstDelayMs ?? FIRST_PASS_DELAY_MS);
	return {
		poke: trigger.poke,
		async stop() {
			stopped = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			await running;
			if (current().trigger === trigger) current().trigger = null;
		},
	};
}
