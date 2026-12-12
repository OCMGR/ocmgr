ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_activity_fk" FOREIGN KEY ("workspace_id","activity_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "sink_deliveries" VALIDATE CONSTRAINT "sink_deliveries_activity_fk";
