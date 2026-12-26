CREATE TABLE "open_ports" (
	"mac" "macaddr" NOT NULL,
	"port" integer NOT NULL,
	"scheme" text,
	"title" text,
	CONSTRAINT "open_ports_mac_port_pk" PRIMARY KEY("mac","port"),
	CONSTRAINT "open_ports_scheme" CHECK ("open_ports"."scheme" is null or "open_ports"."scheme" in ('http', 'https'))
);
--> statement-breakpoint
CREATE TABLE "port_checks" (
	"mac" "macaddr" PRIMARY KEY NOT NULL,
	"site" text NOT NULL,
	"ip" "inet" NOT NULL,
	"checked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "check_ports" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "open_ports" ADD CONSTRAINT "open_ports_mac_port_checks_mac_fk" FOREIGN KEY ("mac") REFERENCES "public"."port_checks"("mac") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "port_checks" ADD CONSTRAINT "port_checks_mac_device_macs_mac_fk" FOREIGN KEY ("mac") REFERENCES "public"."device_macs"("mac") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "port_checks" ADD CONSTRAINT "port_checks_site_sites_id_fk" FOREIGN KEY ("site") REFERENCES "public"."sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Hand-written: the cluster reaches the two phase-1 main LANs, Sofia
-- directly and London over the tunnel, so their devices get port checks.
-- A site added later starts with check_ports off (spec Assumptions: sites
-- the cluster cannot reach get no checks).
UPDATE "sites" SET "check_ports" = true WHERE "id" IN ('london', 'sofia');
