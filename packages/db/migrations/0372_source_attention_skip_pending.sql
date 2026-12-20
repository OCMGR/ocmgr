-- Same function as 0368, plus a read before the upsert. During an open source
-- issue every processed delivery reached the upsert, and its skipped update still
-- took the signal row's lock, which made concurrent deliveries on one source wait.
CREATE OR REPLACE FUNCTION public.mark_source_attention() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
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
 -- An upsert whose update is skipped still locks the existing row until commit.
 -- When the signal is already pending with this reason, the update would be
 -- skipped. Deliveries can share the lock without waiting on each other, while
 -- claimSources skips the locked row until commit. If the claim locks it first,
 -- this read waits and rechecks the row. With pending=false it falls through
 -- to the upsert, which restores pending.
 IF EXISTS (SELECT 1 FROM attention_signals s WHERE s.workspace_id=NEW.workspace_id
     AND s.source=category AND s.delivery=target AND s.pending AND s.reason=observed
     AND NOT (observed='failed' AND s.revision<2) FOR SHARE)
 THEN RETURN NEW; END IF;
 INSERT INTO attention_signals AS s(workspace_id,source,delivery,service,reason,state)
 VALUES(NEW.workspace_id,category,target,target,observed,'dirty')
 ON CONFLICT(workspace_id,source,delivery) DO UPDATE SET
 pending=true,state='dirty',reason=excluded.reason,revision=CASE WHEN excluded.reason='failed' AND s.reason='failed' THEN least(2,s.revision+1) ELSE 1 END,
 updated_at=CASE WHEN s.pending THEN s.updated_at ELSE clock_timestamp() END
 WHERE NOT s.pending OR s.reason<>excluded.reason OR (excluded.reason='failed' AND s.revision<2);
 RETURN NEW;
END $$;
