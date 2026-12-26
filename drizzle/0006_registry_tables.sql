CREATE TYPE "public"."conflict_kind" AS ENUM('overwritten', 'refused', 'mass_delete', 'dhcp_test_failed');--> statement-breakpoint
CREATE TYPE "public"."reservation_source" AS ENUM('registry', 'router');--> statement-breakpoint
CREATE TYPE "public"."site_manage" AS ENUM('observe', 'manage');--> statement-breakpoint
CREATE TYPE "public"."site_mode" AS ENUM('log', 'enforce');--> statement-breakpoint
CREATE TABLE "device_macs" (
	"mac" "macaddr" PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL,
	"extender" text
);
--> statement-breakpoint
CREATE TABLE "known_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text,
	"owner_id" uuid,
	"role" "device_role",
	"tailnet_node_id" bigint,
	"last_site" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "known_devices_name_unique" UNIQUE("name"),
	CONSTRAINT "known_devices_tailnet_node_id_unique" UNIQUE("tailnet_node_id")
);
--> statement-breakpoint
CREATE TABLE "merge_suggestions" (
	"device_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"evidence" text[] NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "merge_suggestions_device_id_target_id_pk" PRIMARY KEY("device_id","target_id"),
	CONSTRAINT "merge_suggestions_distinct" CHECK ("merge_suggestions"."device_id" <> "merge_suggestions"."target_id")
);
--> statement-breakpoint
CREATE TABLE "people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"auth_sub" text,
	"ha_person_sofia" text,
	"ha_person_london" text,
	CONSTRAINT "people_name_unique" UNIQUE("name"),
	CONSTRAINT "people_auth_sub_unique" UNIQUE("auth_sub")
);
--> statement-breakpoint
CREATE TABLE "reserved_names" (
	"name" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sightings" (
	"mac" "macaddr" NOT NULL,
	"site" text NOT NULL,
	"ip" "inet" NOT NULL,
	"hostname" text,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sightings_mac_site_pk" PRIMARY KEY("mac","site")
);
--> statement-breakpoint
CREATE TABLE "site_reservations" (
	"mac" "macaddr" NOT NULL,
	"site" text NOT NULL,
	"ip" "inet",
	"source" "reservation_source" NOT NULL,
	CONSTRAINT "site_reservations_mac_site_pk" PRIMARY KEY("mac","site"),
	CONSTRAINT "site_reservations_site_ip_key" UNIQUE("site","ip")
);
--> statement-breakpoint
CREATE TABLE "sites" (
	"id" text PRIMARY KEY NOT NULL,
	"lan_cidr" "cidr" NOT NULL,
	"manage" "site_manage" DEFAULT 'observe' NOT NULL,
	"mode" "site_mode" DEFAULT 'log' NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_router_set" jsonb,
	"pool_start" "inet",
	"pool_end" "inet",
	"ha_site" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site" text NOT NULL,
	"device_id" uuid,
	"kind" "conflict_kind" NOT NULL,
	"router_value" jsonb,
	"registry_value" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"dismissed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "would_block" (
	"site" text NOT NULL,
	"mac" "macaddr" NOT NULL,
	"dst" "inet" NOT NULL,
	"port" text NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "would_block_site_mac_dst_port_pk" PRIMARY KEY("site","mac","dst","port")
);
--> statement-breakpoint
ALTER TABLE "device_macs" ADD CONSTRAINT "device_macs_device_id_known_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."known_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "known_devices" ADD CONSTRAINT "known_devices_owner_id_people_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "known_devices" ADD CONSTRAINT "known_devices_last_site_sites_id_fk" FOREIGN KEY ("last_site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merge_suggestions" ADD CONSTRAINT "merge_suggestions_device_id_known_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."known_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merge_suggestions" ADD CONSTRAINT "merge_suggestions_target_id_known_devices_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."known_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sightings" ADD CONSTRAINT "sightings_mac_device_macs_mac_fk" FOREIGN KEY ("mac") REFERENCES "public"."device_macs"("mac") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sightings" ADD CONSTRAINT "sightings_site_sites_id_fk" FOREIGN KEY ("site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_reservations" ADD CONSTRAINT "site_reservations_mac_device_macs_mac_fk" FOREIGN KEY ("mac") REFERENCES "public"."device_macs"("mac") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_reservations" ADD CONSTRAINT "site_reservations_site_sites_id_fk" FOREIGN KEY ("site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_conflicts" ADD CONSTRAINT "sync_conflicts_site_sites_id_fk" FOREIGN KEY ("site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_conflicts" ADD CONSTRAINT "sync_conflicts_device_id_known_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."known_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "would_block" ADD CONSTRAINT "would_block_site_sites_id_fk" FOREIGN KEY ("site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_macs_device_id_idx" ON "device_macs" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "sync_conflicts_site_idx" ON "sync_conflicts" USING btree ("site","at");