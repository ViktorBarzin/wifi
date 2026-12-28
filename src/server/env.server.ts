/**
 * The only module that reads process.env. It maps the platform's env
 * contract onto the package configs: the Terraform app module's
 * (infra modules/kubernetes/tanstack_app), or Cloud's when CLOUD_EDGE_SECRET
 * is set (cloud mode). Secrets may be given inline or as a `<NAME>_FILE` path.
 */
import { readFileSync } from "node:fs";
import type {
	AppAuthConfig,
	AuthDb,
	CloudAuthConfig,
} from "@viktorbarzin/auth";
import { parseMetricsPort } from "@viktorbarzin/metrics";
import {
	type ConnectionBudget,
	connectionBudgetFromEnv,
	type PgSettings,
	pgSettingsFromEnv,
} from "@viktorbarzin/pg";

import { app } from "#/app.config";

/**
 * Read through an alias: Vite rewrites the literal `process.env.NODE_ENV` to
 * "production" at build time, which would make the built server ignore the
 * runtime value. The image sets NODE_ENV=production; tests run the built
 * server with NODE_ENV=test.
 */
const runtimeEnv: Record<string, string | undefined> = process.env;

function env(name: string): string | null {
	const value = runtimeEnv[name];
	return value === undefined || value.trim() === "" ? null : value.trim();
}

/** `NAME`, or the trimmed contents of the file at `NAME_FILE`. */
function secret(name: string): string | null {
	const inline = env(name);
	if (inline !== null) return inline;
	const path = env(`${name}_FILE`);
	if (path === null) return null;
	const text = readFileSync(path, "utf8").trim();
	return text === "" ? null : text;
}

function list(name: string): string[] {
	return (env(name) ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

export function isDevelopment(): boolean {
	return runtimeEnv.NODE_ENV === "development";
}

/**
 * Development or test, exactly. Anything else (unset, "staging", a typo) is
 * treated like production, so a stray DEV_USER cannot open the app.
 */
export function isDevOrTest(): boolean {
	return isDevelopment() || runtimeEnv.NODE_ENV === "test";
}

/** SIGNUP_MODE from the Terraform module (signup_mode); "request" when unset. */
function signupMode(): "request" | "open" {
	const mode = env("SIGNUP_MODE") ?? "request";
	if (mode === "request" || mode === "open") return mode;
	throw new Error(`SIGNUP_MODE must be "request" or "open" (got "${mode}")`);
}

export function databaseConfigured(): boolean {
	return env("DATABASE_URL") !== null;
}

/** DATABASE_URL and DATABASE_PASSWORD_FILE. */
export function pgSettings(): PgSettings {
	return pgSettingsFromEnv(runtimeEnv);
}

/**
 * The pod's Postgres connections: on Cloud a pool of
 * CLOUD_DATABASE_POOL_SIZE plus the realtime LISTEN connection (older
 * Clouds: half of CLOUD_DATABASE_CONNECTION_LIMIT), else the default pool
 * of 4 plus the LISTEN connection.
 */
export function connectionBudget(): ConnectionBudget {
	return connectionBudgetFromEnv(runtimeEnv);
}

/** Realtime (LISTEN + SSE) is on unless the connection budget is 1. Off: the UI refetches. */
export function realtimeEnabled(): boolean {
	return connectionBudget().realtime;
}

export interface BucketSettings {
	/** S3_ENDPOINT: the S3 API inside the cluster, path-style. */
	endpoint: string;
	/** S3_REGION: the region the store signs with (Garage: `garage`). */
	region: string;
	/** S3_BUCKET, or CLOUD_S3_BUCKET_<NAME> for a named Bucket. */
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
}

/**
 * A Bucket's S3 settings, or null when the App has none (S3_BUCKET
 * unset). With a name, the Bucket of that Service: Cloud sets
 * CLOUD_S3_BUCKET_<NAME>, CLOUD_S3_ACCESS_KEY_ID_<NAME> and
 * CLOUD_S3_SECRET_ACCESS_KEY_<NAME> for each Bucket the App connects to
 * (<NAME> upper-cased, dashes as underscores), and S3_* for the first one.
 */
export function bucketSettings(name?: string): BucketSettings | null {
	const suffix =
		name === undefined ? "" : `_${name.toUpperCase().replaceAll("-", "_")}`;
	const names =
		name === undefined
			? {
					bucket: "S3_BUCKET",
					accessKeyId: "S3_ACCESS_KEY_ID",
					secretAccessKey: "S3_SECRET_ACCESS_KEY",
				}
			: {
					bucket: `CLOUD_S3_BUCKET${suffix}`,
					accessKeyId: `CLOUD_S3_ACCESS_KEY_ID${suffix}`,
					secretAccessKey: `CLOUD_S3_SECRET_ACCESS_KEY${suffix}`,
				};
	const bucket = env(names.bucket);
	if (bucket === null) return null;
	const values = {
		S3_ENDPOINT: env("S3_ENDPOINT"),
		S3_REGION: env("S3_REGION"),
		[names.accessKeyId]: env(names.accessKeyId),
		[names.secretAccessKey]: secret(names.secretAccessKey),
	};
	const missing = Object.entries(values)
		.filter(([, value]) => value === null)
		.map(([key]) => key);
	if (missing.length > 0)
		throw new Error(`${missing.join(", ")} must be set with ${names.bucket}`);
	return {
		endpoint: values.S3_ENDPOINT ?? "",
		region: values.S3_REGION ?? "",
		bucket,
		accessKeyId: values[names.accessKeyId] ?? "",
		secretAccessKey: values[names.secretAccessKey] ?? "",
	};
}

export interface CloudSettings {
	/** CLOUD_EDGE_SECRET: the edge sends it on every request it forwards. */
	edgeSecret: string;
	/** CLOUD_OWNER_EMAIL: the Project owner, this app's admin. */
	ownerEmail: string;
	/** CLOUD_PUBLIC_URL: `https://<host>`; the CSRF origin. */
	publicUrl: string;
}

/** Cloud's env contract, or null outside Cloud (CLOUD_EDGE_SECRET unset). */
export function cloudSettings(): CloudSettings | null {
	const edgeSecret = secret("CLOUD_EDGE_SECRET");
	if (edgeSecret === null) return null;
	const ownerEmail = env("CLOUD_OWNER_EMAIL");
	if (ownerEmail === null)
		throw new Error("CLOUD_OWNER_EMAIL must be set with CLOUD_EDGE_SECRET");
	const publicUrl = env("CLOUD_PUBLIC_URL");
	if (publicUrl === null)
		throw new Error("CLOUD_PUBLIC_URL must be set with CLOUD_EDGE_SECRET");
	return { edgeSecret, ownerEmail, publicUrl };
}

/** True when the app runs on Cloud, behind its edge. */
export function isCloud(): boolean {
	return secret("CLOUD_EDGE_SECRET") !== null;
}

/** The identity config in cloud mode. Throws outside Cloud. */
export function cloudAuthConfig(): CloudAuthConfig {
	const cloud = cloudSettings();
	if (cloud === null) throw new Error("CLOUD_EDGE_SECRET is not set");
	return {
		appSlug: app.slug,
		edgeSecret: cloud.edgeSecret,
		ownerEmail: cloud.ownerEmail,
		publicUrl: cloud.publicUrl,
	};
}

/** `secret(name)`, or null when its file cannot be read: a missing token turns off what it guards, never the app. */
function optionalSecret(name: string): string | null {
	try {
		return secret(name);
	} catch {
		return null;
	}
}

/** The sites whose routers have a token of their own, ROUTER_TOKEN_<SITE>. */
const ROUTER_TOKEN_SITES = ["london", "sofia"] as const;

/**
 * Every router bearer token and the site it speaks for:
 * ROUTER_TOKEN_LONDON and ROUTER_TOKEN_SOFIA (each also as `_FILE`), and
 * the legacy ROUTER_TOKEN, which is London's. A token that is unset or
 * unreadable turns off that site's router API (every call is then 401).
 */
export function routerTokens(): Map<string, string> {
	const tokens = new Map<string, string>();
	const legacy = optionalSecret("ROUTER_TOKEN");
	if (legacy !== null) tokens.set(legacy, "london");
	for (const site of ROUTER_TOKEN_SITES) {
		const token = optionalSecret(`ROUTER_TOKEN_${site.toUpperCase()}`);
		if (token !== null) tokens.set(token, site);
	}
	return tokens;
}

/** The systems that read the registry (contracts/consumers.md). */
export type Consumer = "phpipam" | "clickhouse";

/**
 * REGISTRY_TOKEN_PHPIPAM or REGISTRY_TOKEN_CLICKHOUSE (each also as
 * `_FILE`): the bearer token of that consumer's endpoint; null when unset or
 * unreadable (the endpoint is then 401).
 */
export function registryToken(consumer: Consumer): string | null {
	return optionalSecret(`REGISTRY_TOKEN_${consumer.toUpperCase()}`);
}

/** How long the router's role poll is held without a change. */
export const ROUTER_POLL_TIMEOUT_MS = 50_000;

/**
 * ROUTER_POLL_TIMEOUT_MS (tests set it short), default 50 s. At most 120 s,
 * well under the 255 s idle timeout every request gets (request-idle.server.ts).
 */
export function routerPollTimeoutMs(): number {
	const raw = env("ROUTER_POLL_TIMEOUT_MS");
	if (raw === null) return ROUTER_POLL_TIMEOUT_MS;
	const ms = Number(raw);
	if (!Number.isInteger(ms) || ms < 1 || ms > 120_000)
		throw new Error(
			`ROUTER_POLL_TIMEOUT_MS must be a whole number from 1 to 120000 (got "${raw}")`,
		);
	return ms;
}

/**
 * PORT_CHECKS, `on` or `off`: the background open-port checks
 * (ports.check-every-6h). Unset: on outside development and test, so a dev
 * server or the e2e stack, whose devices have real LAN addresses, never
 * probes them.
 */
export function portChecksEnabled(): boolean {
	const value = env("PORT_CHECKS");
	if (value === null) return !isDevOrTest();
	if (value === "on") return true;
	if (value === "off") return false;
	throw new Error(`PORT_CHECKS must be "on" or "off" (got "${value}")`);
}

/**
 * TAILNET_PUSH, `on` or `off`: the registry pushes the tailnet policy to
 * Headscale (role.tailnet). Unset: off everywhere, so a dev server, the e2e
 * stack and the tests never write a policy; only the deployed app sets it.
 */
export function tailnetPushEnabled(): boolean {
	const value = env("TAILNET_PUSH");
	if (value === null || value === "off") return false;
	if (value === "on") return true;
	throw new Error(`TAILNET_PUSH must be "on" or "off" (got "${value}")`);
}

export interface TailnetSettings {
	/** HEADSCALE_API_URL: Headscale inside the cluster, without `/api/v1`. */
	apiUrl: string | null;
	/** HEADSCALE_API_KEY: all-access in Headscale 0.29, so it lives only in this app's Secret. */
	apiKey: string | null;
	/** HEADSCALE_BASE_POLICY: the base policy JSON, from Vault `secret/headscale` `base_policy`. */
	basePolicy: string | null;
}

/**
 * The tailnet push's settings, read on every pass. A missing or unreadable
 * value is null: the push records it as its error, and the app runs on.
 */
export function tailnetSettings(): TailnetSettings {
	return {
		apiUrl: env("HEADSCALE_API_URL"),
		apiKey: optionalSecret("HEADSCALE_API_KEY"),
		basePolicy: optionalSecret("HEADSCALE_BASE_POLICY"),
	};
}

/** The homelab mail server (research R15): STARTTLS on 587 as noreply. */
export interface SmtpSettings {
	host: string;
	port: number;
	/** The certificate name when `host` is the in-cluster Service. */
	tlsServername: string | null;
	user: string;
	password: string;
}

/**
 * SMTP_HOST, SMTP_PORT (587), SMTP_TLS_SERVERNAME, SMTP_USER and
 * SMTP_PASSWORD (also as `_FILE`): the mail server for role request emails
 * (request.email-admins, request.email-requester). Null when SMTP_HOST is
 * unset; then no mail is sent.
 */
export function smtpSettings(): SmtpSettings | null {
	const host = env("SMTP_HOST");
	if (host === null) return null;
	const user = env("SMTP_USER");
	const password = secret("SMTP_PASSWORD");
	if (user === null || password === null)
		throw new Error("SMTP_USER and SMTP_PASSWORD must be set with SMTP_HOST");
	const raw = env("SMTP_PORT") ?? "587";
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65_535)
		throw new Error(`SMTP_PORT must be a port number (got "${raw}")`);
	return {
		host,
		port,
		tlsServername: env("SMTP_TLS_SERVERNAME"),
		user,
		password,
	};
}

/**
 * MAIL_OUTBOX: a file each mail is appended to as one JSON line, used when
 * SMTP_HOST is unset. Honoured only in development and test (the e2e stack
 * reads it back); elsewhere null.
 */
export function mailOutbox(): string | null {
	return isDevOrTest() ? env("MAIL_OUTBOX") : null;
}

/** ADMIN_EMAILS: the comma-separated addresses every new role request goes to. */
export function adminEmails(): string[] {
	return list("ADMIN_EMAILS");
}

/** The first of PUBLIC_ORIGINS, for links in emails; null when unset. */
export function publicOrigin(): string | null {
	return list("PUBLIC_ORIGINS")[0] ?? null;
}

/** The address inventory's API, read on every network read (access.networks-from-inventory). */
export interface PhpipamSettings {
	/** PHPIPAM_URL: phpIPAM inside the cluster, without `/api`. */
	url: string | null;
	/** PHPIPAM_APP_ID: the read-only API app; `wifi` when unset. */
	appId: string | null;
	/** PHPIPAM_API_CODE (also as `_FILE`): the app's code. */
	code: string | null;
}

/** phpIPAM's settings; a missing or unreadable value is null, which the read records as `not configured`. */
export function phpipamSettings(): PhpipamSettings {
	return {
		url: env("PHPIPAM_URL"),
		appId: env("PHPIPAM_APP_ID") ?? "wifi",
		code: optionalSecret("PHPIPAM_API_CODE"),
	};
}

function onOff(name: string, unset: boolean): boolean {
	const value = env(name);
	if (value === null) return unset;
	if (value === "on") return true;
	if (value === "off") return false;
	throw new Error(`${name} must be "on" or "off" (got "${value}")`);
}

/**
 * ROLE_EXPIRY, `on` or `off`: the 60 s loop that ends temporary roles
 * (role.end-date). Unset: on everywhere, since it only writes the database.
 */
export function roleExpiryEnabled(): boolean {
	return onOff("ROLE_EXPIRY", true);
}

/**
 * NETWORK_READ, `on` or `off`: the half-hourly read of the house networks
 * from phpIPAM. Unset: on, except in development and test, which seed
 * site_networks themselves.
 */
export function networkReadEnabled(): boolean {
	return onOff("NETWORK_READ", !isDevOrTest());
}

/**
 * PHPIPAM_IMPORT_TRIGGER, `on` or `off`: start phpipam-import when what it
 * reads from the registry changed (inventory.import-on-change). Unset: off,
 * so a dev server, the e2e stack and the tests never create a Job.
 */
export function phpipamImportTriggerEnabled(): boolean {
	return onOff("PHPIPAM_IMPORT_TRIGGER", false);
}

/** The pod's own Kubernetes API access, through its service account. */
export interface KubeSettings {
	/** https://kubernetes.default.svc inside the cluster, else null. */
	apiUrl: string | null;
	/** The service account token. Read on every call: the kubelet rotates it. */
	token: string | null;
	/** The cluster CA certificate (PEM); null trusts the system roots. */
	ca: string | null;
}

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

function readOptional(path: string): string | null {
	try {
		const text = readFileSync(path, "utf8").trim();
		return text === "" ? null : text;
	} catch {
		return null;
	}
}

/** The Kubernetes API settings; a missing value is null, which the caller records as `not configured`. */
export function kubeSettings(): KubeSettings {
	return {
		apiUrl: env("KUBERNETES_SERVICE_HOST")
			? "https://kubernetes.default.svc"
			: null,
		token: readOptional(`${SA_DIR}/token`),
		ca: readOptional(`${SA_DIR}/ca.crt`),
	};
}

export function metricsPort(): number | null {
	return parseMetricsPort(runtimeEnv.METRICS_PORT);
}

/** The service fields for logs and telemetry. */
export function serviceInfo(): {
	name: string;
	version: string;
	environment: string;
} {
	return {
		name: app.slug,
		// The image sets SERVICE_VERSION to the commit it was built from.
		version: env("SERVICE_VERSION") ?? "dev",
		environment:
			env("DEPLOYMENT_ENVIRONMENT") ??
			(runtimeEnv.NODE_ENV === "production" ? "production" : "dev"),
	};
}

export interface TelemetrySettings {
	writeKey: string;
	/** The event pipeline inside the cluster, for server-side events. */
	eventsUrl: string;
	siteId: string;
	/** The app's GlitchTip DSN, `https://<key>@<app host>/_t/x/<project>`. */
	dsn: string | null;
	productionHosts: readonly string[];
	release: string;
	environment: string;
}

const OFF = new Set(["off", "false", "0", "no"]);

/**
 * Telemetry settings, or null when it is off: `app.telemetry.enabled` is
 * false, TELEMETRY is off, or no write key is configured (local runs, tests).
 */
export function telemetrySettings(): TelemetrySettings | null {
	if (!app.telemetry.enabled) return null;
	if (OFF.has((env("TELEMETRY") ?? "").toLowerCase())) return null;
	const writeKey = secret("TELEMETRY_WRITE_KEY");
	if (writeKey === null) return null;
	const service = serviceInfo();
	return {
		writeKey,
		eventsUrl:
			env("TELEMETRY_EVENTS_URL") ??
			"http://event-pipeline.rybbit.svc.cluster.local",
		siteId: env("TELEMETRY_SITE_ID") ?? app.telemetry.siteId,
		dsn: env("SENTRY_DSN"),
		productionHosts: app.telemetry.productionHosts,
		release: service.version,
		environment: service.environment,
	};
}

/** The identity config. `db` is passed in so this module stays free of the pool. */
export function authConfig(db: () => AuthDb): AppAuthConfig {
	const discoveryUrl = env("OIDC_DISCOVERY_URL");
	const clientId = env("OIDC_CLIENT_ID");
	const clientSecret = secret("OIDC_CLIENT_SECRET");
	const audiences = list("API_TOKEN_AUDIENCES");
	return {
		appName: app.displayName,
		appSlug: app.slug,
		db,
		publicOrigins: list("PUBLIC_ORIGINS"),
		betterAuthSecret: secret("BETTER_AUTH_SECRET"),
		oidc:
			discoveryUrl && clientId && clientSecret
				? { discoveryUrl, clientId, clientSecret }
				: null,
		...(audiences.length > 0 ? { apiTokenAudiences: audiences } : {}),
		authentik: {
			apiUrl: env("AUTHENTIK_API_URL"),
			readerToken: secret("AUTHENTIK_READER_TOKEN"),
			approverToken: secret("AUTHENTIK_APPROVER_TOKEN"),
			usersGroupPk: env("AUTHENTIK_USERS_GROUP_ID"),
		},
		groups: {
			users: env("AUTH_USERS_GROUP") ?? app.usersGroup,
			admins: env("AUTH_ADMINS_GROUP") ?? app.adminsGroup,
			agents: env("AUTH_AGENTS_GROUP") ?? app.agentsGroup,
		},
		signup: signupMode(),
		// DEV_USER is a dev and test fallback, honoured only when NODE_ENV is
		// exactly development or test (and @viktorbarzin/auth ignores it while
		// OIDC is configured).
		devUser: isDevOrTest() ? env("DEV_USER") : null,
	};
}
