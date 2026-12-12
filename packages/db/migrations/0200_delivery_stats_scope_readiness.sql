ALTER TABLE "connections" ADD COLUMN "scope_lost_at" jsonb;--> statement-breakpoint
CREATE INDEX "sink_deliveries_sink_status_created_idx" ON "sink_deliveries" USING btree ("sink_id","status","created_at");--> statement-breakpoint
CREATE INDEX "deliveries_rule_status_created_idx" ON "deliveries" USING btree ("rule_id","status","created_at");