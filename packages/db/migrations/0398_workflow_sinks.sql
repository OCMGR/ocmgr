-- ocmgr:no-transaction
ALTER TABLE "community_action_evidence" ADD COLUMN IF NOT EXISTS "sink_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN IF NOT EXISTS "sink_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN IF NOT EXISTS "sink_finals" jsonb;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "evidence_sink_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "evidence_sink_due" ON "community_action_evidence" USING btree ("workspace_id","created_at","id") WHERE sink_due;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "workflow_sink_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "workflow_sink_due" ON "workflow_runs" USING btree ("workspace_id","created_at","id") WHERE sink_due;--> statement-breakpoint
-- BEGIN HAND-WRITTEN SQL. Keep together when regenerating the migration.
-- Only this scheduling bit is mutable by the application on evidence.
GRANT UPDATE (sink_due) ON community_action_evidence TO ocmgr_app;
--> statement-breakpoint
-- Preserve 0344's independent bound without granting the sweeper payload access.
ALTER POLICY sink_delivery_retention_bound ON sink_deliveries USING (
  updated_at < now() - interval '90 days'
  AND action = 'upsert' AND status IN ('sent', 'skipped', 'failed')
  AND (deletion IS NULL OR deletion->>'state' = 'closed')
  AND idempotency_key IS NULL AND leased_until IS NULL
  AND NOT coalesce(analytics_event ? 'workflow', false)
);
--> statement-breakpoint
-- Shared with the sink sweep and backfill. Invoker rights and tenant RLS apply.
CREATE OR REPLACE FUNCTION public.workflow_subject(d public.workflow_dispatches)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE who uuid;
BEGIN
 -- The event is the only authority for a run subject. Never infer one by time.
 SELECT (payload->>'member_id')::uuid INTO who FROM outbound_events WHERE id=case when d.event_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then d.event_key::uuid end AND redacted_at IS NULL;
 IF who is null and d.tenant='routine' THEN SELECT member_id INTO who FROM routine_deliveries WHERE id::text=d.transport_id and not test; END IF;
 IF who is null THEN SELECT member_id INTO who FROM agent_member_sends WHERE id::text=d.event_key and subscription_id=d.destination_id; END IF;
 -- An erasure notice names the person after they are gone. Its run has no subject,
 -- so nothing here ties a new event or an outcome entry to them again.
 IF who is not null AND EXISTS(SELECT FROM audit_events e WHERE e.action='member.redacted' AND e.subjects->>'memberId'=who::text) THEN who:=null; END IF;
 RETURN who;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.capture_outcome_workflow() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE p outcome_plans; d workflow_dispatches; who uuid; detail jsonb; run uuid; topic text;
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='workflow_dispatches' THEN
   d:=NEW; topic:='workflow.dispatched';
 ELSE
   IF TG_OP='UPDATE' and (OLD.state=NEW.state or NEW.state not in ('failed','completed','skipped')) THEN RETURN NEW; END IF;
   SELECT * INTO d FROM workflow_dispatches WHERE id=NEW.dispatch_id;
   run:=NEW.id; topic:=case when NEW.state in ('failed','completed','skipped') then 'workflow.finished' else 'workflow.started' end;
 END IF;
 who:=public.workflow_subject(d);
 detail:=jsonb_build_object('workflow_id',d.destination_id,'definition_id',d.definition_id,'dispatch_id',d.id,'run_id',run,'state',NEW.state,'trigger_ref',case when d.event_key ~ '^[a-f0-9-]{36}$' then d.event_key end,'role',case when who is not null then 'subject' end);
 -- A run that an outcome started names its entry, so it can be joined to the group.
 IF d.event_key ~ '^outcome_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND EXISTS(SELECT FROM signal_webhooks WHERE enabled AND (topic=ANY(topics) OR 'workflow.subject_linked'=ANY(topics))) THEN
  detail:=detail||coalesce((SELECT jsonb_build_object('case_id',c.id,'plan_id',c.plan_id,'revision',c.revision,'outcome_name',o.name)
     ||outcome_experiment(c.plan_id,c.revision,c.definition,c.group_index)
   FROM outcome_cases c JOIN outcome_plans o ON o.id=c.plan_id WHERE c.id=substr(d.event_key,9)::uuid AND c.member_id IS NOT NULL),'{}');
 END IF;
 PERFORM queue_signal(topic,who,detail);
 IF topic='workflow.started' and who is not null THEN
  PERFORM queue_signal('workflow.subject_linked',who,detail);
  FOR p IN select * from outcome_plans where state='active' and definition->>'start'='workflow' and definition->>'workflow'=d.destination_id LOOP
   PERFORM enrol_outcome(p,who,run,null,null,NEW.created_at);
  END LOOP;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- No holder lookup or history scan on the write path. With the setting off
-- the only read is the same live-sink probe as mark_outcome_sink_due.
CREATE OR REPLACE FUNCTION public.mark_workflow_sink_due() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' THEN
   IF OLD.state=NEW.state OR NEW.state NOT IN ('failed','completed','skipped') THEN RETURN NEW; END IF;
 END IF;
 IF NOT EXISTS(SELECT FROM sinks WHERE enabled AND deleted_at IS NULL
   AND subject='activity' AND config->>'workflow_events'='true') THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='community_action_evidence' THEN
   IF NOT EXISTS(SELECT FROM community_actions WHERE id=NEW.action_id
     AND kind IN ('welcome','invitation','thanks','resource','contact','profile_sync','team_card'))
     THEN RETURN NEW; END IF;
 ELSIF NEW.state IN ('failed','completed','skipped') THEN
   -- Keep one timestamp per final state until the run expires. A provider
   -- can report completion and then failure before the first sweep.
   NEW.sink_finals:=jsonb_build_object(NEW.state, extract(epoch FROM clock_timestamp())*1000)
     || coalesce(NEW.sink_finals,'{}'::jsonb);
 END IF;
 NEW.sink_due:=true;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER mark_workflow_sink_due BEFORE INSERT OR UPDATE OF state ON workflow_runs
 FOR EACH ROW EXECUTE FUNCTION public.mark_workflow_sink_due();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER mark_evidence_sink_due BEFORE INSERT ON community_action_evidence
 FOR EACH ROW EXECUTE FUNCTION public.mark_workflow_sink_due();
-- END HAND-WRITTEN SQL
