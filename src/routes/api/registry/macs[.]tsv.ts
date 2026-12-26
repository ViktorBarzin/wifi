import { createFileRoute } from "@tanstack/react-router";

import { macsTsv, tsv } from "#/server/consumers.server";
import { pool } from "#/server/db.server";
import { plainText } from "#/server/router.server";
import { consumerAuthorized } from "#/server/router-auth.server";

/**
 * GET /api/registry/macs.tsv: `mac device owner` TSV for ClickHouse's
 * `devices_by_mac` dictionary (contracts/consumers.md). Only ClickHouse's
 * token (REGISTRY_TOKEN_CLICKHOUSE); 401 with no body otherwise
 * (consumer.cluster-only).
 */
export const Route = createFileRoute("/api/registry/macs.tsv")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				if (!consumerAuthorized(request, "clickhouse"))
					return plainText(401, null);
				return tsv(await macsTsv(pool.getDb()));
			},
		},
	},
});
