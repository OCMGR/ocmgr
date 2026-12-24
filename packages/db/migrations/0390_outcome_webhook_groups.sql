-- The group of an entry in the terms analytics tools use for an experiment.
-- Empty unless the outcome compares groups and the person is in one. A new
-- version is a new experiment, as it is in the report.
CREATE FUNCTION public.outcome_experiment(entry_plan uuid,entry_revision integer,entry_definition jsonb,entry_slot integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 SELECT coalesce((SELECT jsonb_strip_nulls(jsonb_build_object(
   'experiment_id',entry_plan||'-'||entry_revision,'experiment_name',p.name,
   'variation_id',substr('ABCD',entry_slot+1,1),'variation_workflow_id',g.workflow,
   -- The same names as the app: see outcomeStarts.
   'variation_name',CASE WHEN g.workflow IS NULL THEN 'No action' ELSE coalesce(
     (SELECT coalesce(r.provider_config->>'workflow',
       (SELECT f.plan->>'name' FROM workflow_definitions f WHERE f.subscription_id=r.id ORDER BY f.revision DESC LIMIT 1),
       'Claude routine'||CASE WHEN EXISTS(SELECT FROM routine_destinations other WHERE other.provider=r.provider AND other.id<>r.id)
         THEN ' '||right(split_part(r.url,'/',7),6) ELSE '' END)
      FROM routine_destinations r WHERE r.id=g.workflow),
     'Claude routine') END))
  FROM outcome_plans p CROSS JOIN (
    SELECT entry_definition->'groups'->entry_slot->>'workflow' AS workflow,
      CASE WHEN jsonb_typeof(entry_definition->'groups')='array' THEN jsonb_array_length(entry_definition->'groups') END AS arms
  ) g
  WHERE p.id=entry_plan AND g.arms>1 AND entry_slot BETWEEN 0 AND 3 AND entry_slot<g.arms),'{}')
$$;
--> statement-breakpoint
-- As in 0378, adding the outcome, entry and group only for subscribed runs.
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
-- As in 0378, looking up the outcome name and group only for subscribed topics.
CREATE OR REPLACE FUNCTION public.capture_outcome_decision() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE topic text;
BEGIN
 IF current_user <> 'ocmgr_app' OR NEW.member_id is null THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN topic:='outcome.enrolled';
 ELSIF (OLD.state,OLD.observed_id,OLD.action_state) IS NOT DISTINCT FROM (NEW.state,NEW.observed_id,NEW.action_state) THEN RETURN NEW;
 ELSE topic:=case when OLD.state='pending' and NEW.state<>'pending' then 'outcome.evaluated' else 'outcome.revised' end;
 END IF;
 IF NOT EXISTS(SELECT FROM signal_webhooks WHERE enabled AND topic=ANY(topics)) THEN RETURN NEW; END IF;
 PERFORM queue_signal(topic,NEW.member_id,jsonb_build_object('case_id',NEW.id,'plan_id',NEW.plan_id,'revision',NEW.revision,'anchor_id',NEW.anchor_id,'observed_id',NEW.observed_id,'eligible_at',NEW.started_at,'deadline',NEW.deadline,'state',NEW.state,'reason',NEW.reason,'observed_at',NEW.observed_at,'action_state',NEW.action_state,'as_of',NEW.updated_at,'outcome_name',(SELECT p.name FROM outcome_plans p WHERE p.id=NEW.plan_id))
  ||outcome_experiment(NEW.plan_id,NEW.revision,NEW.definition,NEW.group_index));
 RETURN NEW;
END $$;
