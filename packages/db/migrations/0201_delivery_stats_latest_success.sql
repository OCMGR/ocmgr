-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_sink_latest_sent_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_sink_latest_sent_idx" ON "sink_deliveries" USING btree ("workspace_id","sink_id","sent_at" DESC NULLS LAST) WHERE "sink_deliveries"."status" = 'sent' and "sink_deliveries"."sent_at" is not null;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "deliveries_rule_latest_sent_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "deliveries_rule_latest_sent_idx" ON "deliveries" USING btree ("workspace_id","rule_id","posted_at" DESC NULLS LAST) WHERE "deliveries"."status" = 'sent' and "deliveries"."posted_at" is not null;
