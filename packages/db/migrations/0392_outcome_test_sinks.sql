-- ocmgr:no-transaction
ALTER TABLE "outcome_cases" ADD COLUMN IF NOT EXISTS "sink_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outcome_sink_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outcome_sink_due" ON "outcome_cases" USING btree ("workspace_id","id") WHERE sink_due;--> statement-breakpoint
-- Somebody joined a group or their result changed, and an analytics sink wants
-- to know. Only mark the entry here: the sink sweep does the work, so that
-- enrolling and measuring take no lock on the member or the sink.
CREATE OR REPLACE FUNCTION public.mark_outcome_sink_due() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user <> 'ocmgr_app' OR NEW.member_id IS NULL OR NEW.group_index IS NULL
  OR jsonb_array_length(NEW.definition->'groups')<2
  OR TG_OP='UPDATE' AND OLD.state=NEW.state THEN RETURN NEW; END IF;
 IF EXISTS(SELECT FROM sinks WHERE enabled AND deleted_at IS NULL AND kind='analytics' AND config->>'outcome_tests'='true') THEN
  NEW.sink_due:=true;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER mark_outcome_sink_due BEFORE INSERT OR UPDATE OF state ON outcome_cases FOR EACH ROW EXECUTE FUNCTION public.mark_outcome_sink_due();
