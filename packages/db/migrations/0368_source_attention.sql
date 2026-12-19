-- The worker rereads committed health. Never copy provider messages or connection config.
CREATE FUNCTION public.mark_source_attention() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
 target text;
 category text := 'source_dirty';
 observed text := 'changed';
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='connections' THEN
   target:=NEW.id::text;
   IF TG_OP='UPDATE' AND NEW.last_verify_at IS DISTINCT FROM OLD.last_verify_at THEN
     category:='source_verify';
     observed:=CASE WHEN NEW.last_verify_ok=false THEN 'failed' ELSE 'verified' END;
   END IF;
 ELSIF TG_TABLE_NAME='presence_sources' THEN
   target:=NEW.connection_id::text;
   category:='source_presence';
   observed:=CASE WHEN NEW.enabled AND NEW.failing_since IS NOT NULL THEN 'failed' ELSE 'clear' END;
 ELSIF TG_TABLE_NAME='inbound_events' THEN
   IF NEW.status<>'failed' AND NEW.replayed_from IS NULL AND
      (NOT NEW.verified OR NOT EXISTS (SELECT 1 FROM attention_items WHERE workspace_id=NEW.workspace_id
         AND source='source_connection' AND source_key=NEW.connection_id::text||':sync' AND closed_at IS NULL))
   THEN RETURN NEW; END IF;
   target:=NEW.connection_id::text;
 ELSE
   target:=NEW.connection_id::text;
 END IF;
 IF target IS NULL THEN RETURN NEW; END IF;
 INSERT INTO attention_signals AS s(workspace_id,source,delivery,service,reason,state)
 VALUES(NEW.workspace_id,category,target,target,observed,'dirty')
 ON CONFLICT(workspace_id,source,delivery) DO UPDATE SET
 pending=true,state='dirty',reason=excluded.reason,revision=CASE WHEN excluded.reason='failed' AND s.reason='failed' THEN least(2,s.revision+1) ELSE 1 END,
 updated_at=CASE WHEN s.pending THEN s.updated_at ELSE clock_timestamp() END
 WHERE NOT s.pending OR s.reason<>excluded.reason OR (excluded.reason='failed' AND s.revision<2);
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.mark_source_attention() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER source_health_dirty AFTER INSERT OR UPDATE OF status,config,credentials_enc,last_verify_at,last_success_at ON connections FOR EACH ROW EXECUTE FUNCTION public.mark_source_attention();
--> statement-breakpoint
-- Webhook failures and replays are recorded by source_intake_dirty. A per-run
-- signal would serialize otherwise independent deliveries on the same source.
CREATE TRIGGER source_runs_dirty AFTER INSERT OR UPDATE OF status ON ingest_runs FOR EACH ROW WHEN (NEW.kind <> 'webhook' AND NEW.status IN ('failed','succeeded')) EXECUTE FUNCTION public.mark_source_attention();
--> statement-breakpoint
CREATE TRIGGER source_presence_dirty AFTER INSERT OR UPDATE OF enabled,failing_since,last_success_at ON presence_sources FOR EACH ROW EXECUTE FUNCTION public.mark_source_attention();
--> statement-breakpoint
CREATE TRIGGER source_intake_dirty AFTER INSERT OR UPDATE OF status ON inbound_events FOR EACH ROW WHEN (NEW.status IN ('failed','processed')) EXECUTE FUNCTION public.mark_source_attention();
