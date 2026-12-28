/**
 * The env contract: DEV_USER stands in only in development and test,
 * SIGNUP_MODE follows the Terraform module's signup_mode, telemetry is on
 * whenever a write key is configured, unless TELEMETRY=off, and
 * CLOUD_EDGE_SECRET switches to cloud mode with the pool sized from
 * CLOUD_DATABASE_CONNECTION_LIMIT.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AuthDb,
	createAppAuth,
	createCloudAuth,
} from "@viktorbarzin/auth";

import { app } from "#/app.config";
import {
	adminEmails,
	authConfig,
	bucketSettings,
	cloudAuthConfig,
	cloudSettings,
	connectionBudget,
	isCloud,
	mailOutbox,
	networkReadEnabled,
	phpipamSettings,
	portChecksEnabled,
	publicOrigin,
	realtimeEnabled,
	registryToken,
	roleExpiryEnabled,
	routerPollTimeoutMs,
	routerTokens,
	serviceInfo,
	smtpSettings,
	tailnetPushEnabled,
	tailnetSettings,
	telemetrySettings,
} from "./env.server";
import { REQUEST_IDLE_S } from "./request-idle.server";

const saved = { ...process.env };
afterEach(() => {
	for (const key of Object.keys(process.env))
		if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
});

/** authConfig never touches the database without a session cookie. */
const noDb = (): AuthDb => {
	throw new Error("no database in this test");
};

function setEnv(values: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(values))
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
}

describe("DEV_USER", () => {
	test.each([
		["development", "alice"],
		["test", "alice"],
		[undefined, null],
		["", null],
		["staging", null],
		["Production", null],
		["production", null],
	])("NODE_ENV=%p gives devUser %p", (nodeEnv, expected) => {
		setEnv({ NODE_ENV: nodeEnv, DEV_USER: "alice" });
		expect(authConfig(noDb).devUser).toBe(expected);
	});

	test("an anonymous caller stays anonymous when NODE_ENV is unset", async () => {
		setEnv({ NODE_ENV: undefined, DEV_USER: "alice" });
		const appAuth = createAppAuth(() => authConfig(noDb));
		expect(
			await appAuth.resolveUser(new Request("https://app.example/x")),
		).toBeNull();
	});
});

describe("the router settings", () => {
	const noTokens = {
		ROUTER_TOKEN: undefined,
		ROUTER_TOKEN_FILE: undefined,
		ROUTER_TOKEN_LONDON: undefined,
		ROUTER_TOKEN_LONDON_FILE: undefined,
		ROUTER_TOKEN_SOFIA: undefined,
		ROUTER_TOKEN_SOFIA_FILE: undefined,
	};

	test("consumer.cluster-only: no router token set means no site speaks", () => {
		setEnv(noTokens);
		expect(routerTokens().size).toBe(0);
	});

	test("consumer.cluster-only: each site's token maps to its site, and the legacy ROUTER_TOKEN to london", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wifi-env-"));
		try {
			await writeFile(join(dir, "sofia"), "sofia-token\n");
			setEnv({
				...noTokens,
				ROUTER_TOKEN: "legacy-token",
				ROUTER_TOKEN_LONDON: "london-token",
				ROUTER_TOKEN_SOFIA_FILE: join(dir, "sofia"),
			});
			expect([...routerTokens()].sort()).toEqual([
				["legacy-token", "london"],
				["london-token", "london"],
				["sofia-token", "sofia"],
			]);
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	test("consumer.cluster-only: an unreadable token file disables that site and nothing else", () => {
		setEnv({
			...noTokens,
			ROUTER_TOKEN: "legacy-token",
			ROUTER_TOKEN_SOFIA_FILE: "/nonexistent/wifi/sofia-token",
		});
		expect([...routerTokens()]).toEqual([["legacy-token", "london"]]);
	});

	test("consumer.cluster-only: each consumer has its own token, inline or from a file", async () => {
		setEnv({
			REGISTRY_TOKEN_PHPIPAM: "ipam-token",
			REGISTRY_TOKEN_PHPIPAM_FILE: undefined,
			REGISTRY_TOKEN_CLICKHOUSE: undefined,
			REGISTRY_TOKEN_CLICKHOUSE_FILE: undefined,
		});
		expect(registryToken("phpipam")).toBe("ipam-token");
		expect(registryToken("clickhouse")).toBeNull();
		const dir = await mkdtemp(join(tmpdir(), "wifi-env-"));
		try {
			await writeFile(join(dir, "ch"), "ch-token\n");
			setEnv({ REGISTRY_TOKEN_CLICKHOUSE_FILE: join(dir, "ch") });
			expect(registryToken("clickhouse")).toBe("ch-token");
			setEnv({ REGISTRY_TOKEN_CLICKHOUSE_FILE: join(dir, "missing") });
			expect(registryToken("clickhouse")).toBeNull();
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	test("the poll is held 50 s by default, under the request idle timeout", () => {
		setEnv({ ROUTER_POLL_TIMEOUT_MS: undefined });
		expect(routerPollTimeoutMs()).toBe(50_000);
		expect(routerPollTimeoutMs()).toBeLessThan(REQUEST_IDLE_S * 1000);
		setEnv({ ROUTER_POLL_TIMEOUT_MS: "1500" });
		expect(routerPollTimeoutMs()).toBe(1500);
		for (const bad of ["0", "-1", "1.5", "abc", "120001"]) {
			setEnv({ ROUTER_POLL_TIMEOUT_MS: bad });
			expect(() => routerPollTimeoutMs()).toThrow("ROUTER_POLL_TIMEOUT_MS");
		}
	});
});

describe("SIGNUP_MODE", () => {
	test.each<[string | undefined, "request" | "open"]>([
		[undefined, "request"],
		["request", "request"],
		["open", "open"],
	])("SIGNUP_MODE=%p gives signup %p", (mode, expected) => {
		setEnv({ SIGNUP_MODE: mode });
		expect(authConfig(noDb).signup).toBe(expected);
	});

	test("an unknown mode is a configuration error", () => {
		setEnv({ SIGNUP_MODE: "closed" });
		expect(() => authConfig(noDb)).toThrow("SIGNUP_MODE");
	});
});

describe("PORT_CHECKS", () => {
	test.each<[string | undefined, boolean]>([
		["production", true],
		[undefined, true],
		["development", false],
		["test", false],
	])(
		"ports.check-every-6h: with NODE_ENV=%p and PORT_CHECKS unset the loop runs: %p",
		(nodeEnv, expected) => {
			setEnv({ NODE_ENV: nodeEnv, PORT_CHECKS: undefined });
			expect(portChecksEnabled()).toBe(expected);
		},
	);

	test.each<[string, string, boolean]>([
		["production", "off", false],
		["production", "on", true],
		["test", "on", true],
		["test", " off ", false],
	])(
		"ports.check-every-6h: NODE_ENV=%p PORT_CHECKS=%p gives %p",
		(nodeEnv, value, expected) => {
			setEnv({ NODE_ENV: nodeEnv, PORT_CHECKS: value });
			expect(portChecksEnabled()).toBe(expected);
		},
	);

	test("ports.check-every-6h: any other value is a configuration error", () => {
		setEnv({ PORT_CHECKS: "maybe" });
		expect(() => portChecksEnabled()).toThrow("PORT_CHECKS");
	});
});

describe("TAILNET_PUSH", () => {
	test.each<[string | undefined, string | undefined]>([
		["production", undefined],
		["development", undefined],
		["test", undefined],
		["production", " "],
	])(
		"role.tailnet: with NODE_ENV=%p and TAILNET_PUSH=%p the registry never pushes",
		(nodeEnv, value) => {
			setEnv({ NODE_ENV: nodeEnv, TAILNET_PUSH: value });
			expect(tailnetPushEnabled()).toBe(false);
		},
	);

	test.each<[string, boolean]>([
		["on", true],
		[" on ", true],
		["off", false],
	])("role.tailnet: TAILNET_PUSH=%p gives %p", (value, expected) => {
		setEnv({ NODE_ENV: "production", TAILNET_PUSH: value });
		expect(tailnetPushEnabled()).toBe(expected);
	});

	test("role.tailnet: any other value is a configuration error", () => {
		setEnv({ TAILNET_PUSH: "yes" });
		expect(() => tailnetPushEnabled()).toThrow("TAILNET_PUSH");
	});

	test("role.tailnet: the Headscale settings, the key and base inline or as files, missing ones null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wifi-tailnet-"));
		try {
			await writeFile(join(dir, "base"), '{"acls":[]}\n');
			setEnv({
				HEADSCALE_API_URL: "http://headscale.headscale.svc.cluster.local:8080",
				HEADSCALE_API_KEY: "hskey-api-abc",
				HEADSCALE_BASE_POLICY: undefined,
				HEADSCALE_BASE_POLICY_FILE: join(dir, "base"),
			});
			expect(tailnetSettings()).toEqual({
				apiUrl: "http://headscale.headscale.svc.cluster.local:8080",
				apiKey: "hskey-api-abc",
				basePolicy: '{"acls":[]}',
			});
			setEnv({
				HEADSCALE_API_URL: undefined,
				HEADSCALE_API_KEY: undefined,
				HEADSCALE_API_KEY_FILE: "/nonexistent/wifi/headscale-key",
				HEADSCALE_BASE_POLICY_FILE: undefined,
			});
			expect(tailnetSettings()).toEqual({
				apiUrl: null,
				apiKey: null,
				basePolicy: null,
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("telemetry", () => {
	const keyed = { TELEMETRY: undefined, TELEMETRY_WRITE_KEY: "wk" };

	test("off without a write key", () => {
		setEnv({
			TELEMETRY_WRITE_KEY: undefined,
			TELEMETRY_WRITE_KEY_FILE: undefined,
		});
		expect(telemetrySettings()).toBeNull();
	});

	test("on with a write key, with the platform defaults", () => {
		setEnv({
			...keyed,
			TELEMETRY_EVENTS_URL: undefined,
			TELEMETRY_SITE_ID: undefined,
			SENTRY_DSN: undefined,
		});
		expect(telemetrySettings()).toMatchObject({
			writeKey: "wk",
			eventsUrl: "http://event-pipeline.rybbit.svc.cluster.local",
			siteId: "1",
			dsn: null,
			productionHosts: ["viktorbarzin.me"],
		});
	});

	test.each(["off", "OFF", "false", "0"])("TELEMETRY=%p opts out", (value) => {
		setEnv({ ...keyed, TELEMETRY: value });
		expect(telemetrySettings()).toBeNull();
	});

	test("the events URL, site id and DSN come from the environment", () => {
		setEnv({
			...keyed,
			TELEMETRY_EVENTS_URL: "http://pipeline.example.invalid",
			TELEMETRY_SITE_ID: "7",
			SENTRY_DSN: "https://k@app.example/_t/x/3",
		});
		expect(telemetrySettings()).toMatchObject({
			eventsUrl: "http://pipeline.example.invalid",
			siteId: "7",
			dsn: "https://k@app.example/_t/x/3",
		});
	});
});

describe("serviceInfo", () => {
	test.each<[Record<string, string | undefined>, string, string]>([
		[
			{
				SERVICE_VERSION: "1a2b3c4d",
				NODE_ENV: "production",
				DEPLOYMENT_ENVIRONMENT: undefined,
			},
			"1a2b3c4d",
			"production",
		],
		[
			{
				SERVICE_VERSION: undefined,
				NODE_ENV: "development",
				DEPLOYMENT_ENVIRONMENT: undefined,
			},
			"dev",
			"dev",
		],
		[
			{
				SERVICE_VERSION: undefined,
				NODE_ENV: "production",
				DEPLOYMENT_ENVIRONMENT: "staging",
			},
			"dev",
			"staging",
		],
	])("%p gives version %p in %p", (values, version, environment) => {
		setEnv(values);
		// The slug, whatever its length after the rename.
		expect(serviceInfo()).toEqual({ name: app.slug, version, environment });
	});
});

describe("cloud mode", () => {
	const SECRET = "edge-secret-0123456789abcdefghijklmnopqrstuv";
	const cloud = {
		CLOUD_EDGE_SECRET: SECRET,
		CLOUD_EDGE_SECRET_FILE: undefined,
		CLOUD_OWNER_EMAIL: "owner@example.com",
		CLOUD_PUBLIC_URL: "https://app.example",
		CLOUD_DATABASE_CONNECTION_LIMIT: undefined,
	};

	test("off without CLOUD_EDGE_SECRET", () => {
		setEnv({ CLOUD_EDGE_SECRET: undefined, CLOUD_EDGE_SECRET_FILE: undefined });
		expect(cloudSettings()).toBeNull();
		expect(isCloud()).toBe(false);
	});

	test("on with CLOUD_EDGE_SECRET, from the contract's variables", () => {
		setEnv(cloud);
		expect(isCloud()).toBe(true);
		expect(cloudSettings()).toEqual({
			edgeSecret: SECRET,
			ownerEmail: "owner@example.com",
			publicUrl: "https://app.example",
		});
		expect(cloudAuthConfig()).toMatchObject({
			appSlug: app.slug,
			edgeSecret: SECRET,
			ownerEmail: "owner@example.com",
			publicUrl: "https://app.example",
		});
	});

	test("the secret may come from a file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cloud-env-"));
		const file = join(dir, "edge-secret");
		await writeFile(file, `${SECRET}\n`);
		try {
			setEnv({
				...cloud,
				CLOUD_EDGE_SECRET: undefined,
				CLOUD_EDGE_SECRET_FILE: file,
			});
			expect(cloudSettings()?.edgeSecret).toBe(SECRET);
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	test.each<[string, Record<string, string | undefined>, string]>([
		["no owner email", { CLOUD_OWNER_EMAIL: undefined }, "CLOUD_OWNER_EMAIL"],
		["no public URL", { CLOUD_PUBLIC_URL: undefined }, "CLOUD_PUBLIC_URL"],
	])("%s is a configuration error", (_label, values, name) => {
		setEnv({ ...cloud, ...values });
		expect(() => cloudSettings()).toThrow(name);
	});

	test("the auth object trusts the edge's headers only with the secret", async () => {
		setEnv(cloud);
		const appAuth = createCloudAuth(() => cloudAuthConfig());
		const headers = {
			"x-cloud-user-id": "o1",
			"x-cloud-user-email": "Owner@example.com",
		};
		const forged = new Request("https://app.example/", { headers });
		expect(await appAuth.resolveUser(forged)).toBeNull();
		const real = new Request("https://app.example/", {
			headers: { ...headers, "x-cloud-edge-secret": SECRET },
		});
		expect(await appAuth.resolveUser(real)).toMatchObject({
			via: "cloud",
			admin: true,
		});
	});
});

describe("connection budget", () => {
	test("without a limit: pool 4 and realtime", () => {
		setEnv({
			CLOUD_DATABASE_CONNECTION_LIMIT: undefined,
			CLOUD_DATABASE_POOL_SIZE: undefined,
		});
		expect(connectionBudget()).toEqual({
			perPod: 5,
			poolMax: 4,
			realtime: true,
		});
		expect(realtimeEnabled()).toBe(true);
	});

	test.each([
		["nano", "2", 1, false],
		["small", "4", 1, true],
		["medium", "8", 3, true],
	] as const)(
		"%s (limit %s): pool %d, realtime %p",
		(_size, limit, poolMax, realtime) => {
			setEnv({ CLOUD_DATABASE_CONNECTION_LIMIT: limit });
			expect(connectionBudget().poolMax).toBe(poolMax);
			expect(realtimeEnabled()).toBe(realtime);
		},
	);

	test("CLOUD_DATABASE_POOL_SIZE sets the pool, with realtime on top", () => {
		setEnv({
			CLOUD_DATABASE_POOL_SIZE: "1",
			CLOUD_DATABASE_CONNECTION_LIMIT: "8",
		});
		expect(connectionBudget()).toEqual({
			perPod: 2,
			poolMax: 1,
			realtime: true,
		});
		setEnv({ CLOUD_DATABASE_POOL_SIZE: undefined });
	});
});

describe("bucket", () => {
	const bucket = {
		S3_ENDPOINT: "http://s3.example:3900",
		S3_REGION: "garage",
		S3_BUCKET: "p-demo-files-0123456789",
		S3_ACCESS_KEY_ID: "GK0123",
		S3_SECRET_ACCESS_KEY: "secret-key",
		S3_SECRET_ACCESS_KEY_FILE: undefined,
	};

	test("off without S3_BUCKET: the App has no Bucket", () => {
		setEnv({ ...bucket, S3_BUCKET: undefined });
		expect(bucketSettings()).toBeNull();
	});

	test("on with S3_BUCKET, from the contract's variables", () => {
		setEnv(bucket);
		expect(bucketSettings()).toEqual({
			endpoint: "http://s3.example:3900",
			region: "garage",
			bucket: "p-demo-files-0123456789",
			accessKeyId: "GK0123",
			secretAccessKey: "secret-key",
		});
	});

	test("a named Bucket reads CLOUD_S3_*_<NAME>, upper-cased with dashes as underscores", () => {
		setEnv({
			...bucket,
			CLOUD_S3_BUCKET_USER_PHOTOS: "p-demo-user-photos-abcdef0123",
			CLOUD_S3_ACCESS_KEY_ID_USER_PHOTOS: "GK9999",
			CLOUD_S3_SECRET_ACCESS_KEY_USER_PHOTOS: "photos-secret",
		});
		expect(bucketSettings("user-photos")).toEqual({
			endpoint: "http://s3.example:3900",
			region: "garage",
			bucket: "p-demo-user-photos-abcdef0123",
			accessKeyId: "GK9999",
			secretAccessKey: "photos-secret",
		});
		expect(bucketSettings("other")).toBeNull();
	});

	test("the secret key may come from a file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bucket-env-"));
		const file = join(dir, "s3-secret");
		await writeFile(file, "from-file\n");
		try {
			setEnv({
				...bucket,
				S3_SECRET_ACCESS_KEY: undefined,
				S3_SECRET_ACCESS_KEY_FILE: file,
			});
			expect(bucketSettings()?.secretAccessKey).toBe("from-file");
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	test.each([
		"S3_ENDPOINT",
		"S3_REGION",
		"S3_ACCESS_KEY_ID",
		"S3_SECRET_ACCESS_KEY",
	])("S3_BUCKET without %s is a configuration error", (name) => {
		setEnv({ ...bucket, [name]: undefined });
		expect(() => bucketSettings()).toThrow(name);
	});
});

describe("role requests: mail, phpIPAM and the two loops", () => {
	test("request.email-admins: no SMTP_HOST, no mail server", () => {
		setEnv({ SMTP_HOST: undefined });
		expect(smtpSettings()).toBeNull();
	});

	test("request.email-admins: the mail server's settings, the password from a file, port 587 by default", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wifi-smtp-"));
		try {
			await writeFile(join(dir, "pw"), "s3cret\n");
			setEnv({
				SMTP_HOST: "mailserver.mailserver.svc.cluster.local",
				SMTP_PORT: undefined,
				SMTP_TLS_SERVERNAME: "mail.viktorbarzin.me",
				SMTP_USER: "noreply@viktorbarzin.me",
				SMTP_PASSWORD: undefined,
				SMTP_PASSWORD_FILE: join(dir, "pw"),
			});
			expect(smtpSettings()).toEqual({
				host: "mailserver.mailserver.svc.cluster.local",
				port: 587,
				tlsServername: "mail.viktorbarzin.me",
				user: "noreply@viktorbarzin.me",
				password: "s3cret",
			});
			setEnv({ SMTP_PORT: "nope" });
			expect(() => smtpSettings()).toThrow("SMTP_PORT");
			setEnv({ SMTP_PORT: undefined, SMTP_USER: undefined });
			expect(() => smtpSettings()).toThrow("SMTP_USER");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("MAIL_OUTBOX is honoured only in development and test", () => {
		setEnv({ MAIL_OUTBOX: "/tmp/outbox.jsonl", NODE_ENV: "test" });
		expect(mailOutbox()).toBe("/tmp/outbox.jsonl");
		setEnv({ NODE_ENV: "production" });
		expect(mailOutbox()).toBeNull();
	});

	test("ADMIN_EMAILS is a comma list; PUBLIC_ORIGINS' first entry makes the links", () => {
		setEnv({
			ADMIN_EMAILS: " a@example.com, b@example.com ,",
			PUBLIC_ORIGINS: "https://devices.viktorbarzin.me,https://other",
		});
		expect(adminEmails()).toEqual(["a@example.com", "b@example.com"]);
		expect(publicOrigin()).toBe("https://devices.viktorbarzin.me");
		setEnv({ ADMIN_EMAILS: undefined, PUBLIC_ORIGINS: undefined });
		expect(adminEmails()).toEqual([]);
		expect(publicOrigin()).toBeNull();
	});

	test("access.networks-from-inventory: phpIPAM's settings, app id wifi by default, nulls when unset", () => {
		setEnv({
			PHPIPAM_URL: "http://phpipam.phpipam.svc.cluster.local",
			PHPIPAM_APP_ID: undefined,
			PHPIPAM_API_CODE: "code",
		});
		expect(phpipamSettings()).toEqual({
			url: "http://phpipam.phpipam.svc.cluster.local",
			appId: "wifi",
			code: "code",
		});
		setEnv({ PHPIPAM_URL: undefined, PHPIPAM_API_CODE: undefined });
		expect(phpipamSettings()).toEqual({ url: null, appId: "wifi", code: null });
	});

	test.each<[string | undefined, string | undefined, boolean, boolean]>([
		["production", undefined, true, true],
		["development", undefined, true, false],
		["test", undefined, true, false],
		["test", "on", true, true],
		["production", "off", false, false],
	])(
		"role.end-date, access.networks-from-inventory: NODE_ENV=%p, flags %p: expiry %p, network read %p",
		(nodeEnv, value, expiry, read) => {
			setEnv({ NODE_ENV: nodeEnv, ROLE_EXPIRY: value, NETWORK_READ: value });
			expect(roleExpiryEnabled()).toBe(expiry);
			expect(networkReadEnabled()).toBe(read);
		},
	);

	test("any other flag value is a configuration error", () => {
		setEnv({ ROLE_EXPIRY: "maybe", NETWORK_READ: "yes" });
		expect(() => roleExpiryEnabled()).toThrow("ROLE_EXPIRY");
		expect(() => networkReadEnabled()).toThrow("NETWORK_READ");
	});
});
