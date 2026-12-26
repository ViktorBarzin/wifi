import { createFileRoute } from "@tanstack/react-router";

import { registryNames, tsv } from "#/server/consumers.server";
import { pool } from "#/server/db.server";
import { plainText } from "#/server/router.server";
import { consumerAuthorized } from "#/server/router-auth.server";

/**
 * GET /api/registry/names: `name site ip macs` TSV for phpipam-import
 * (contracts/consumers.md). Only phpipam's token (REGISTRY_TOKEN_PHPIPAM);
 * 401 with no body otherwise (consumer.cluster-only).
 */
export const Route = createFileRoute("/api/registry/names")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				if (!consumerAuthorized(request, "phpipam"))
					return plainText(401, null);
				return tsv(await registryNames(pool.getDb()));
			},
		},
	},
});
