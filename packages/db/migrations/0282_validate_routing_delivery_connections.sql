-- Run the scans after the column-creation transaction releases its table lock.
ALTER TABLE "deliveries" VALIDATE CONSTRAINT "deliveries_destination_connection_fk";--> statement-breakpoint
ALTER TABLE "deliveries" VALIDATE CONSTRAINT "deliveries_posted_connection_fk";
