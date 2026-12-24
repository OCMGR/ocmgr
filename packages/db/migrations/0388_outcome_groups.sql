ALTER TABLE "outcome_cases" ADD COLUMN "group_index" integer;--> statement-breakpoint
ALTER TABLE "outcome_cases" ADD COLUMN "workflow_state" text;--> statement-breakpoint
ALTER TABLE "outcome_plans" ADD COLUMN "verdicts" jsonb;--> statement-breakpoint
-- Same as 0379, plus groups. The group is a hash of the plan and the member,
-- so it is random across people, fixed for each person and unchanged by an
-- edit. Someone already in the target segment is left out before the draw.
CREATE OR REPLACE FUNCTION public.enrol_outcome_for_holder(p outcome_plans,who uuid,anchor uuid,activity uuid,conn uuid,start_at timestamptz,holder uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE eligible boolean; excluded boolean:=false; ends timestamptz;
 arms integer:=coalesce(jsonb_array_length(p.definition->'groups'),0); slot integer; flow text; route integer; delivery text; entry uuid;
BEGIN
 IF who IS NULL OR start_at<p.since THEN RETURN; END IF;
 IF arms>0 THEN
   PERFORM FROM outcome_plans o WHERE o.id=p.id AND o.revision=p.revision
     AND o.state='active' AND o.since<=start_at FOR KEY SHARE;
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 eligible:=outcome_audience_at(holder,p.definition,start_at);
 -- A missing historical decision must not consume a once-only enrolment.
 IF eligible IS NOT TRUE THEN RETURN; END IF;
 IF p.definition->>'goal'='segment' THEN
   p.definition:=p.definition||jsonb_build_object('segmentVersion',(select definition_version from segments where id=(p.definition->>'goalSegment')::uuid));
   excluded:=exists(select from segment_memberships m where m.member_id=holder and m.segment_id=(p.definition->>'goalSegment')::uuid
     and m.entered_at<=start_at and (m.left_at is null or m.left_at>start_at));
 END IF;
 IF arms>0 AND NOT excluded THEN
   slot:=mod(('x'||substr(md5(p.id::text||':'||who::text),1,15))::bit(60)::bigint,arms);
   -- Never start the same workflow twice for one person, including after the
   -- test ends and its winner goes to everyone.
   SELECT r.id,r.route_version,case when r.disabled_at is null and r.archived_at is null then 'pending' else 'skipped' end
    INTO flow,route,delivery FROM routine_destinations r
    WHERE r.id=p.definition->'groups'->slot->>'workflow' AND NOT EXISTS(
      WITH RECURSIVE profiles(id) AS (
        SELECT who UNION SELECT m.id FROM members m JOIN profiles h ON m.merged_into=h.id
      )
      SELECT FROM outcome_cases c JOIN profiles h ON h.id=c.member_id WHERE c.plan_id=p.id
      -- After an unmerge the old profile still points at the survivor.
      AND (h.id=who OR NOT EXISTS(
        SELECT FROM members m JOIN identities i ON i.id=m.anchor_identity_id
        WHERE m.id=h.id AND i.member_id NOT IN (who,holder)))
      AND c.workflow_state<>'skipped' AND c.definition->'groups'->c.group_index->>'workflow'=r.id);
 END IF;
 ends:=start_at+make_interval(hours=>(p.definition->>'hours')::integer);
 INSERT INTO outcome_cases(plan_id,revision,definition,member_id,anchor_id,activity_id,connection_id,started_at,deadline,next_check,state,reason,group_index,workflow_state)
 VALUES(p.id,p.revision,p.definition,who,anchor,activity,conn,start_at,ends,
   case when not excluded then ends end,
   case when excluded then 'excluded' else 'pending' end,
   case when excluded then 'Already in target segment' end,
   slot,delivery)
 ON CONFLICT DO NOTHING RETURNING id INTO entry;
 -- The routine sweep picks this up within a minute, with its usual retries,
 -- hourly allowance and usage hold. Erasure follows member_id as it does for a
 -- member sent by hand.
 IF entry IS NOT NULL AND delivery='pending' THEN
   INSERT INTO routine_deliveries(id,destination_id,event_id,member_id,route_version)
   VALUES('rd_'||gen_random_uuid(),flow,'outcome_'||entry,who,route);
 END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.outcome_workflow_delivery() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user='ocmgr_app' THEN
   UPDATE outcome_cases SET workflow_state=NEW.status,updated_at=clock_timestamp()
    WHERE workspace_id=NEW.workspace_id AND id=substr(NEW.event_id,9)::uuid AND member_id IS NOT NULL;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER outcome_workflow_delivery AFTER UPDATE OF status ON routine_deliveries FOR EACH ROW
 WHEN (NEW.event_id LIKE 'outcome\_%' AND NEW.status IS DISTINCT FROM OLD.status)
 EXECUTE FUNCTION public.outcome_workflow_delivery();
--> statement-breakpoint
-- Same as 0383, plus the run Datum started for this entry. That run names the
-- entry itself, so any kind of action it reports counts.
CREATE OR REPLACE FUNCTION public.capture_action_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE r record;
BEGIN
 IF current_user <> 'ocmgr_app' OR NEW.member_id IS NULL THEN RETURN NEW; END IF;
 SELECT a.*,d.event_key INTO r FROM community_actions a
 LEFT JOIN workflow_runs w ON w.id=a.run_id LEFT JOIN workflow_dispatches d ON d.id=w.dispatch_id
 WHERE a.id=NEW.action_id AND a.kind in ('welcome','invitation','thanks','resource','contact','profile_sync','team_card');
 IF NOT FOUND THEN RETURN NEW; END IF;
 PERFORM queue_signal(case when exists(select 1 from community_action_evidence e where e.action_id=NEW.action_id and e.id<>NEW.id) then 'community_action.updated' else 'community_action.recorded' end,NEW.member_id,
 jsonb_build_object('action_id',r.id,'kind',r.kind,'workflow_id',r.source_subscription_id,'run_id',r.run_id,'state',NEW.state,'evidence',NEW.source,'reported_at',NEW.created_at));
 IF r.run_id IS NOT NULL THEN
 UPDATE outcome_cases c SET action_id=r.id,action_state=NEW.state,updated_at=clock_timestamp(),
 action_at=case when NEW.state='succeeded' then NEW.created_at end
 WHERE c.member_id=NEW.member_id and c.action_at is null and NEW.created_at between c.started_at and c.deadline
 and (c.definition->>'follow'=r.source_subscription_id and c.definition->>'action'=r.kind and (c.anchor_id=r.run_id or c.anchor_id::text=r.event_key)
  or 'outcome_'||c.id=r.event_key);
 END IF;
 RETURN NEW;
END $$;
