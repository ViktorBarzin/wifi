-- Phase 2 step 2, Sofia log: a router section with two MACs stays one
-- reservation (specs/001-device-registry, reservation.one-per-mac-per-site).
-- Rows stay per MAC (PK mac, site); an address belongs to at most one Known
-- device, so two MACs of one device may share it. Hand-edited: drizzle has
-- no EXCLUDE constraint and adds a NOT NULL column without a backfill.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "device_macs" ADD CONSTRAINT "device_macs_mac_device_id_key" UNIQUE("mac","device_id");
--> statement-breakpoint
ALTER TABLE "site_reservations" ADD COLUMN "device_id" uuid;
--> statement-breakpoint
UPDATE "site_reservations" r SET "device_id" = m."device_id"
FROM "device_macs" m WHERE m."mac" = r."mac";
--> statement-breakpoint
ALTER TABLE "site_reservations" ALTER COLUMN "device_id" SET NOT NULL;
--> statement-breakpoint
-- The device follows its MAC through a merge, and goes with it.
ALTER TABLE "site_reservations" ADD CONSTRAINT "site_reservations_mac_device_id_fk" FOREIGN KEY ("mac","device_id") REFERENCES "public"."device_macs"("mac","device_id") ON DELETE cascade ON UPDATE cascade;
--> statement-breakpoint
ALTER TABLE "site_reservations" DROP CONSTRAINT "site_reservations_site_ip_key";
--> statement-breakpoint
-- One device per address per site; a pending (null) address never clashes.
-- Checked at commit: a merge moves a device's MACs, and the cascade then
-- rewrites their reservations one row at a time, so two MACs on one address
-- belong to two devices between those rows.
ALTER TABLE "site_reservations" ADD CONSTRAINT "site_reservations_site_ip_device_excl"
	EXCLUDE USING gist ("site" WITH =, "ip" WITH =, "device_id" WITH <>)
	DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
-- The previous image inserts reservations without a device. It stays a
-- working rollback (schema.server.ts: expand, then contract), so an insert
-- without one gets its MAC's device.
CREATE FUNCTION "site_reservations_fill_device_id"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW."device_id" IS NULL THEN
		SELECT m."device_id" INTO NEW."device_id"
		FROM "device_macs" m WHERE m."mac" = NEW."mac";
	END IF;
	RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "site_reservations_fill_device_id"
	BEFORE INSERT ON "site_reservations"
	FOR EACH ROW EXECUTE FUNCTION "site_reservations_fill_device_id"();
