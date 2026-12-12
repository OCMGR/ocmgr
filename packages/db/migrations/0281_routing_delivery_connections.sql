ALTER TABLE "deliveries" ADD COLUMN "destination_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "posted_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_destination_connection_fk" FOREIGN KEY ("workspace_id","destination_connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_posted_connection_fk" FOREIGN KEY ("workspace_id","posted_connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action NOT VALID;
