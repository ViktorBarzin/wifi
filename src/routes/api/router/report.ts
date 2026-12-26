import { createFileRoute } from "@tanstack/react-router";

import { pool } from "#/server/db.server";
import { applyReport, parseReport } from "#/server/report.server";
import { plainText } from "#/server/router.server";
import { siteForRequest } from "#/server/router-auth.server";

/** A site's report is a few kilobytes; refuse anything far bigger. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * PUT /api/router/report?format=3: a site router's leases, DHCP pool,
 * reservation set, would-block counts and rolled-back reservation changes
 * (contracts/router-api.md). The bearer token decides the site. Answers
 * `ok <version>`; 401 with no body for a bad token, 409 `format` for any
 * format but 3, 413 over 1 MiB, 422 `<line>` for the first malformed line.
 */
export const Route = createFileRoute("/api/router/report")({
	server: {
		handlers: {
			PUT: async ({ request }) => {
				const site = siteForRequest(request);
				if (site === null) return plainText(401, null);
				if (new URL(request.url).searchParams.get("format") !== "3")
					return plainText(409, "format\n");
				if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES)
					return plainText(413, "report too large\n");
				const raw = await request.arrayBuffer();
				if (raw.byteLength > MAX_BODY_BYTES)
					return plainText(413, "report too large\n");
				const parsed = parseReport(new TextDecoder().decode(raw));
				if (!parsed.ok) return plainText(422, `${parsed.line.slice(0, 300)}\n`);
				const version = await applyReport(pool.getDb(), site, parsed.report);
				return plainText(200, `ok ${version}\n`);
			},
		},
	},
});
