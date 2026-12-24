-- Keep erased members out of run signals and enrolments, and clear existing
-- signals and entries for members with their own erasure marker.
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
 -- The event is the only authority for a run subject. Never infer one by time.
 SELECT (payload->>'member_id')::uuid INTO who FROM outbound_events WHERE id=case when d.event_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then d.event_key::uuid end AND redacted_at IS NULL;
 IF who is null and d.tenant='routine' THEN SELECT member_id INTO who FROM routine_deliveries WHERE id::text=d.transport_id and not test; END IF;
 IF who is null THEN SELECT member_id INTO who FROM agent_member_sends WHERE id::text=d.event_key and subscription_id=d.destination_id; END IF;
 -- An erasure notice names the person after they are gone. Its run has no subject,
 -- so nothing here ties a new event or an outcome entry to them again.
 IF who is not null AND EXISTS(SELECT FROM audit_events e WHERE e.action='member.redacted' AND e.subjects->>'memberId'=who::text) THEN who:=null; END IF;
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
-- FORCE RLS applies to the owner. As in 0377, only list tenants as the sweeper.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
  erased uuid[];
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  RESET ROLE;
  FOREACH ws IN ARRAY tenants LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    erased := ARRAY(
      SELECT DISTINCT (subjects->>'memberId')::uuid FROM audit_events
      WHERE workspace_id = ws AND action = 'member.redacted'
        AND pg_input_is_valid(subjects->>'memberId', 'uuid')
    );
    CONTINUE WHEN cardinality(erased) = 0;
    UPDATE outcome_cases SET member_id=NULL, anchor_id=gen_random_uuid(), activity_id=NULL,
      observed_id=NULL, observed_at=NULL, action_id=NULL, action_at=NULL, action_state=NULL,
      next_check=NULL, state='erased'
    WHERE workspace_id = ws AND member_id = ANY(erased);
    UPDATE signal_deliveries SET member_id=NULL, related_members=NULL, data='{}', next_try=NULL, state='erased'
    WHERE workspace_id = ws AND member_id = ANY(erased);
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
