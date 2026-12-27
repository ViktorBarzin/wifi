CREATE TABLE "tailnet_sync" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_pushed_sha" text,
	"last_pushed_at" timestamp with time zone,
	"last_in_sync_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"drift_count" bigint DEFAULT 0 NOT NULL,
	"missing_node_ids" bigint[] DEFAULT '{}' NOT NULL,
	"api_key_expires_at" timestamp with time zone,
	CONSTRAINT "tailnet_sync_one_row" CHECK ("tailnet_sync"."id" = 1)
);
--> statement-breakpoint
-- Hand-written: the one tailnet_sync row the tailnet push reads and updates
-- (role.tailnet). Never pushed and nothing missing until the first pass.
INSERT INTO "tailnet_sync" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
