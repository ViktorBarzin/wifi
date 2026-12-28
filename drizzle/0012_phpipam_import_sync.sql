CREATE TABLE "phpipam_import_sync" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_fingerprint" text,
	"last_started_at" timestamp with time zone,
	"last_job" text,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	CONSTRAINT "phpipam_import_sync_one_row" CHECK ("phpipam_import_sync"."id" = 1)
);--> statement-breakpoint
-- Hand-written: the one phpipam_import_sync row the trigger updates
-- (inventory.import-on-change). No fingerprint yet, so the first pass starts
-- one import.
INSERT INTO "phpipam_import_sync" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
