import { createFileRoute } from "@tanstack/react-router";

import { pool } from "#/server/db.server";
import { routerPollTimeoutMs } from "#/server/env.server";
import { plainText, pollState } from "#/server/router.server";
import { siteForRequest } from "#/server/router-auth.server";

const SINCE = /^\d{1,15}$/;
const SET = /^([0-9a-fA-F]{64}|unreadable)$/;

/**
 * GET /api/router/state?format=3&since=<version>&set=<sha256 hex|unreadable>[&wait=0]:
 * a site router's long poll (contracts/router-api.md). The bearer token
 * decides the site; 401 with no body without one, 409 `format` for any
 * format but 3. Held up to ROUTER_POLL_TIMEOUT_MS (50 s) unless `wait=0`.
 */
export const Route = createFileRoute("/api/router/state")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const site = siteForRequest(request);
				if (site === null) return plainText(401, null);
				const query = new URL(request.url).searchParams;
				if (query.get("format") !== "3") return plainText(409, "format\n");
				const since = query.get("since") ?? "";
				const set = query.get("set") ?? "";
				const wait = query.get("wait") ?? "1";
				if (!SINCE.test(since) || !SET.test(set) || !/^[01]$/.test(wait))
					return plainText(
						400,
						"want ?format=3&since=<int>&set=<sha256 hex|unreadable>[&wait=0]\n",
					);
				const body = await pollState(pool.getDb(), site, {
					since: Number(since),
					set,
					wait: wait === "1",
					timeoutMs: routerPollTimeoutMs(),
					signal: request.signal,
				});
				if (body === null) return plainText(401, null);
				return plainText(200, body);
			},
		},
	},
});
