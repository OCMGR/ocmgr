ALTER TABLE "sink_deliveries" ADD COLUMN "provider_receipt" text;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_receipt_binding" ON "community_action_evidence" USING btree ("workspace_id","evidence_key") WHERE source='sync_queue';--> statement-breakpoint
CREATE INDEX "slack_card_receipt" ON "community_action_evidence" USING btree ("workspace_id","evidence_key") WHERE source='slack_receipt';--> statement-breakpoint
CREATE INDEX "action_evidence_time" ON "community_action_evidence" USING btree ("workspace_id","action_id","created_at");--> statement-breakpoint
CREATE INDEX "actions_by_run" ON "community_actions" USING btree ("workspace_id","run_id","occurred_at") WHERE run_id is not null;
--> statement-breakpoint
CREATE FUNCTION public.capture_sync_receipt() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user='ocmgr_app' AND current_setting('app.workflows',true)='on' AND EXISTS (
   SELECT 1 FROM community_action_evidence WHERE workspace_id=NEW.workspace_id AND source='sync_queue' AND evidence_key=NEW.id::text
 ) THEN
   INSERT INTO attention_signals(workspace_id,source,delivery,service,reason,state)
   VALUES(NEW.workspace_id,'sync_receipt',NEW.id::text,NEW.sink_id::text,'confirmed','recovered') ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.capture_sync_receipt() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sink_sync_receipt AFTER UPDATE OF provider_receipt ON sink_deliveries
FOR EACH ROW WHEN (NEW.status='sent' AND NEW.provider_receipt IN ('google-sheets','bigquery','s3','snowflake','postgres'))
EXECUTE FUNCTION public.capture_sync_receipt();
