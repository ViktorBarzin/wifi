CREATE TYPE "public"."network_kind" AS ENUM('home', 'guest', 'iot', 'management', 'servers', 'cameras', 'tailnet');--> statement-breakpoint
CREATE TYPE "public"."role_request_status" AS ENUM('open', 'approved', 'refused', 'replaced', 'cancelled');--> statement-breakpoint
CREATE TABLE "network_sync" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_read_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	CONSTRAINT "network_sync_one_row" CHECK ("network_sync"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "role_requests" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"device_id" uuid,
	"device_name" text NOT NULL,
	"requester_sub" text NOT NULL,
	"requester_person_id" uuid,
	"requester_name" text NOT NULL,
	"requester_email" text,
	"newcomer" boolean DEFAULT false NOT NULL,
	"from_role" "device_role",
	"role" "device_role" NOT NULL,
	"reason" text,
	"ends_at" timestamp with time zone,
	"status" "role_request_status" DEFAULT 'open' NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	"approved_role" "device_role",
	"approved_ends_at" timestamp with time zone,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "site_networks" (
	"phpipam_subnet_id" integer PRIMARY KEY NOT NULL,
	"site_name" text,
	"cidr" "cidr" NOT NULL,
	"kind" "network_kind" NOT NULL,
	"vlan" integer,
	"description" text DEFAULT '' NOT NULL,
	"read_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "known_devices" ADD COLUMN "role_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "known_devices" ADD COLUMN "role_fallback" "device_role";--> statement-breakpoint
ALTER TABLE "role_requests" ADD CONSTRAINT "role_requests_device_id_known_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."known_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_requests" ADD CONSTRAINT "role_requests_requester_person_id_people_id_fk" FOREIGN KEY ("requester_person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "role_requests_one_open_idx" ON "role_requests" USING btree ("device_id") WHERE "role_requests"."status" = 'open';--> statement-breakpoint
CREATE INDEX "role_requests_requester_idx" ON "role_requests" USING btree ("requester_sub","asked_at");--> statement-breakpoint
CREATE INDEX "role_requests_status_idx" ON "role_requests" USING btree ("status","asked_at");--> statement-breakpoint
CREATE INDEX "known_devices_role_ends_at_idx" ON "known_devices" USING btree ("role_ends_at") WHERE "known_devices"."role_ends_at" is not null;--> statement-breakpoint
ALTER TABLE "known_devices" ADD CONSTRAINT "known_devices_fallback_needs_end" CHECK ("known_devices"."role_fallback" is null or "known_devices"."role_ends_at" is not null);--> statement-breakpoint
-- Hand-written: the one network_sync row the network read updates
-- (access.networks-from-inventory). Nothing read yet until the first pass.
INSERT INTO "network_sync" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
