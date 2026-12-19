ALTER TABLE "workflow_dispatches" ADD COLUMN "alternate_transport_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "contact_receipt_binding" ON "community_action_evidence" USING btree ("workspace_id","evidence_key") WHERE source='crm_queue';--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_alternate_transport" ON "workflow_dispatches" USING btree ("workspace_id","alternate_transport_id","destination_id") WHERE alternate_transport_id is not null;
--> statement-breakpoint
REVOKE UPDATE ON attention_activity FROM ocmgr_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.capture_attention_signal() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
 category text;
 target text;
 outcome text;
 cause text;
BEGIN
 IF current_setting('app.workflows',true) IS DISTINCT FROM 'on' OR current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='sink_deliveries' THEN
   category:='sink'; target:=NEW.sink_id::text;
   IF NEW.status='sent' AND NEW.far_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM community_action_evidence WHERE workspace_id=NEW.workspace_id AND source='crm_queue' AND evidence_key=NEW.id::text
   ) THEN
     INSERT INTO attention_signals(workspace_id,source,delivery,service,reason,state)
     VALUES(NEW.workspace_id,'crm_receipt',NEW.id::text,target,'confirmed','recovered') ON CONFLICT DO NOTHING;
   END IF;
   outcome:=CASE WHEN NEW.status='pending' AND NEW.last_error LIKE 'The sink connection needs reconnecting%' THEN 'reconnect'
     WHEN NEW.status='pending' AND NEW.attempts>0 AND NEW.last_error IS NOT NULL AND EXISTS (
      SELECT 1 FROM attention_preferences WHERE workspace_id=NEW.workspace_id AND recipient='workspace' AND settings->>'enabled'='true' AND settings->>'first_failure'='true'
     ) THEN 'failed' ELSE NEW.status END;
 ELSIF TG_TABLE_NAME='routine_deliveries' THEN
   category:='routine'; target:=NEW.destination_id;
   outcome:=CASE WHEN NEW.status='pending' AND NEW.attempts>0 AND NEW.error_code IS NOT NULL AND EXISTS (
     SELECT 1 FROM attention_preferences WHERE workspace_id=NEW.workspace_id AND recipient='workspace' AND settings->>'enabled'='true' AND settings->>'first_failure'='true'
   ) THEN 'failed' ELSE NEW.status END;
 ELSIF TG_TABLE_NAME='outbox_deliveries' THEN
   category:='remote'; target:=NEW.destination_id; outcome:=NEW.state;
 ELSE
   category:='hold'; target:=NEW.destination_id; outcome:=NEW.state;
 END IF;
 IF outcome IN ('sent','success','received','skipped','cancelled','expired','attempted') THEN
   IF TG_OP='UPDATE' THEN
     UPDATE attention_signals SET state='recovered',pending=true,updated_at=clock_timestamp()
     WHERE workspace_id=NEW.workspace_id AND source=category AND delivery=NEW.id::text AND state='open';
   END IF;
 ELSIF outcome IN ('failed','rejected','uncertain','reconnect') THEN
   cause:=outcome;
   INSERT INTO attention_signals AS s(workspace_id,source,delivery,service,reason,state)
   VALUES(NEW.workspace_id,category,NEW.id::text,target,cause,'open')
   ON CONFLICT (workspace_id,source,delivery) DO UPDATE
   SET pending=true,reason=excluded.reason,state='open',revision=s.revision+1,updated_at=clock_timestamp()
   WHERE s.state<>'open' OR s.reason<>excluded.reason;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.attention_owner(person text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.auth_member WHERE organization_id=nullif(current_setting('app.workspace_id',true),'')::uuid AND user_id=person AND role='owner')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.attention_owner(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.attention_owner(text) TO ocmgr_app;
