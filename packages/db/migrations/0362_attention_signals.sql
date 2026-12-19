CREATE TABLE "attention_signals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"source" text NOT NULL,
	"delivery" text NOT NULL,
	"service" text NOT NULL,
	"reason" text NOT NULL,
	"state" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"pending" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attention_signals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attention_signals" ADD CONSTRAINT "attention_signals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attention_signal_identity" ON "attention_signals" USING btree ("workspace_id","source","delivery");--> statement-breakpoint
CREATE INDEX "attention_signal_work" ON "attention_signals" USING btree ("workspace_id","updated_at","id") WHERE pending;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_signals" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE attention_signals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON attention_signals TO ocmgr_app;
--> statement-breakpoint
CREATE UNIQUE INDEX contact_receipt_binding ON community_action_evidence(workspace_id,evidence_key) WHERE source='crm_queue';
--> statement-breakpoint
-- Coalesce retries on the same delivery. Only persist actionable changes.
CREATE FUNCTION public.capture_attention_signal() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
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
   outcome:=CASE WHEN NEW.status='pending' AND NEW.last_error LIKE 'The sink connection needs reconnecting%' THEN 'reconnect' ELSE NEW.status END;
 ELSIF TG_TABLE_NAME='routine_deliveries' THEN
   category:='routine'; target:=NEW.destination_id; outcome:=NEW.status;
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
REVOKE ALL ON FUNCTION public.capture_attention_signal() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.capture_attention_signal() TO ocmgr_app;
--> statement-breakpoint
CREATE TRIGGER sink_attention AFTER INSERT OR UPDATE OF status,last_error ON sink_deliveries FOR EACH ROW EXECUTE FUNCTION public.capture_attention_signal();
--> statement-breakpoint
CREATE TRIGGER routine_attention AFTER INSERT OR UPDATE OF status ON routine_deliveries FOR EACH ROW EXECUTE FUNCTION public.capture_attention_signal();
--> statement-breakpoint
CREATE TRIGGER remote_attention AFTER INSERT OR UPDATE OF state ON outbox_deliveries FOR EACH ROW EXECUTE FUNCTION public.capture_attention_signal();
--> statement-breakpoint
CREATE TRIGGER hold_attention AFTER INSERT OR UPDATE OF state ON destination_held_deliveries FOR EACH ROW EXECUTE FUNCTION public.capture_attention_signal();
--> statement-breakpoint
-- Restricted to the current tenant. Used to drop queued alerts when membership ends.
CREATE FUNCTION public.attention_team_member(person text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.auth_member WHERE organization_id=nullif(current_setting('app.workspace_id',true),'')::uuid AND user_id=person)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.attention_team_member(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.attention_team_member(text) TO ocmgr_app;
--> statement-breakpoint
CREATE FUNCTION public.attention_owner(person text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.auth_member WHERE organization_id=nullif(current_setting('app.workspace_id',true),'')::uuid AND user_id=person AND role='owner')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.attention_owner(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.attention_owner(text) TO ocmgr_app;
