/**
 * Nitro runtime plugin: runs once when the built server starts, before it
 * listens (registered in vite.config.ts).
 *
 * - console output (Nitro's error handler, srvx's banner) becomes JSON lines,
 *   with the service fields (service.name, service.version,
 *   deployment.environment.name) on every line;
 * - server telemetry starts when a write key is configured: product events
 *   to the event pipeline, errors to GlitchTip with a DSN;
 * - /metrics is served on METRICS_PORT, which the ingress does not route,
 *   with the app's own wifi_* metrics registered at boot;
 * - the realtime LISTEN connection opens at boot, so its gauges mean
 *   something before the first SSE subscriber, unless the connection budget
 *   turns realtime off;
 * - the open-port checks (ports.server.ts) start in the background when
 *   PORT_CHECKS allows them (off by default in development and test);
 * - the tailnet policy push (tailnet.server.ts) starts in the background
 *   when TAILNET_PUSH is on (off unless set, so only the deployed app
 *   writes Headscale's policy);
 * - temporary roles end on time (role-expiry.server.ts, every 60 s) unless
 *   ROLE_EXPIRY is off;
 * - the house networks are read from phpIPAM (networks.server.ts, every
 *   30 min) when NETWORK_READ allows it (off by default in development and
 *   test, which seed site_networks themselves);
 * - phpipam-import is started when what it reads from the registry changed
 *   (phpipam-import.server.ts) while PHPIPAM_IMPORT_TRIGGER is on (off
 *   unless set, so only the deployed app creates Jobs);
 * - SIGTERM/SIGINT stop the port checks, the tailnet push, the role expiry,
 *   the network read and the phpIPAM trigger, close the SSE
 *   streams and LISTEN, let in-flight requests finish, send queued
 *   telemetry, close the metrics listener and the pool, then exit.
 */
import * as Sentry from "@sentry/bun";
import { installJsonConsole, setLogService } from "@viktorbarzin/log";
import { startMetricsServer } from "@viktorbarzin/metrics";
import { installShutdown } from "@viktorbarzin/runtime";
import {
	closeAndFlush,
	initServerTelemetry,
} from "@viktorbarzin/telemetry/server";
import { definePlugin } from "nitro";

import { assertBunVersion } from "#/lib/bun-version";

import { pool } from "./db.server";
import {
	databaseConfigured,
	isDevelopment,
	kubeSettings,
	metricsPort,
	networkReadEnabled,
	phpipamImportTriggerEnabled,
	phpipamSettings,
	portChecksEnabled,
	realtimeEnabled,
	roleExpiryEnabled,
	serviceInfo,
	tailnetPushEnabled,
	tailnetSettings,
	telemetrySettings,
} from "./env.server";
import { wifiMetrics } from "./metrics.server";
import { startNetworkRead } from "./networks.server";
import { startPhpipamTrigger } from "./phpipam-import.server";
import { startPortChecks, tcpConnect } from "./ports.server";
import { realtime } from "./realtime.server";
import { startRoleExpiry } from "./role-expiry.server";
import { startTailnetSync } from "./tailnet.server";

export default definePlugin(() => {
	// Bun-only steps; `vite dev` may run the server outside Bun.
	if (typeof Bun === "undefined") return;
	assertBunVersion(Bun.version);
	setLogService(serviceInfo());
	if (!isDevelopment()) installJsonConsole();
	const telemetry = telemetrySettings();
	if (telemetry)
		initServerTelemetry({
			writeKey: telemetry.writeKey,
			host: telemetry.eventsUrl,
			release: telemetry.release,
			service: serviceInfo().name,
			environment: telemetry.environment,
			dsn: telemetry.dsn ?? undefined,
			sentry: Sentry,
		});
	const metrics = startMetricsServer({ port: metricsPort() });
	if (databaseConfigured()) wifiMetrics();
	if (databaseConfigured() && realtimeEnabled())
		void realtime.start().catch(() => {});
	const portChecks =
		databaseConfigured() && portChecksEnabled()
			? startPortChecks({
					db: () => pool.getDb(),
					deps: { connect: tcpConnect, fetch },
				})
			: null;
	const tailnet =
		databaseConfigured() && tailnetPushEnabled()
			? startTailnetSync({
					db: () => pool.getDb(),
					deps: { fetch, settings: tailnetSettings },
				})
			: null;
	const roleExpiry =
		databaseConfigured() && roleExpiryEnabled()
			? startRoleExpiry({ db: () => pool.getDb() })
			: null;
	const networkRead =
		databaseConfigured() && networkReadEnabled()
			? startNetworkRead({
					db: () => pool.getDb(),
					deps: { fetch, settings: phpipamSettings },
				})
			: null;
	const phpipamImport =
		databaseConfigured() && phpipamImportTriggerEnabled()
			? startPhpipamTrigger({
					db: () => pool.getDb(),
					deps: { fetch, settings: kubeSettings },
				})
			: null;
	installShutdown({
		beforeDrain: [
			{ name: "port-checks", run: () => portChecks?.stop() },
			{ name: "tailnet-push", run: () => tailnet?.stop() },
			{ name: "role-expiry", run: () => roleExpiry?.stop() },
			{ name: "network-read", run: () => networkRead?.stop() },
			{ name: "phpipam-import", run: () => phpipamImport?.stop() },
			{ name: "realtime", run: () => realtime.stop() },
		],
		afterDrain: [
			{ name: "telemetry", run: () => closeAndFlush(2000) },
			{ name: "metrics", run: () => metrics?.stop() },
			{ name: "pool", run: () => pool.close() },
		],
	});
});
