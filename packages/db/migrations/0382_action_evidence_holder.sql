ALTER TABLE "community_action_evidence" ADD COLUMN "member_id" uuid;--> statement-breakpoint
CREATE INDEX "action_evidence_member" ON "community_action_evidence" USING btree ("workspace_id","member_id") WHERE member_id is not null;--> statement-breakpoint
-- Erasure clears the reference with the member, like the subject's own.
GRANT SELECT (member_id,workspace_id), UPDATE (member_id) ON community_action_evidence TO ocmgr_redactor;
--> statement-breakpoint
-- Signal the member the action is about now, never an erased one. The engine
-- records that member on the evidence row, after following merges and an old
-- unmerge that handed the stored id to somebody else (#118). A row written
-- without it (an older binary during an upgrade) falls back to the stored id
-- only when that id is plainly current: active, never split from, so no
-- merge or handover can have moved what it names. Otherwise nothing is sent
-- and no outcome case is touched: a missing signal beats one naming the
-- wrong person, or a person who asked to be erased.
CREATE OR REPLACE FUNCTION public.capture_action_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE r record; who uuid;
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 SELECT a.*,s.member_id, d.event_key INTO r FROM community_actions a
 JOIN community_action_subjects s ON s.action_id=a.id
 LEFT JOIN workflow_runs w ON w.id=a.run_id LEFT JOIN workflow_dispatches d ON d.id=w.dispatch_id
 WHERE a.id=NEW.action_id AND s.member_id IS NOT NULL and a.kind in ('welcome','invitation','thanks','resource','contact','profile_sync','team_card');
 IF NOT FOUND THEN RETURN NEW; END IF;
 who:=coalesce(NEW.member_id,(select m.id from members m where m.id=r.member_id and m.status='active'
  and not exists(select from audit_events e where e.action in ('member.split','identity.split') and lower(e.subjects->>'from')=m.id::text)));
 IF who IS NULL OR exists(select from audit_events e where e.action='member.redacted' and e.subjects->>'memberId'=who::text) THEN RETURN NEW; END IF;
 PERFORM queue_signal(case when exists(select 1 from community_action_evidence e where e.action_id=NEW.action_id and e.id<>NEW.id) then 'community_action.updated' else 'community_action.recorded' end,who,
 jsonb_build_object('action_id',r.id,'kind',r.kind,'workflow_id',r.source_subscription_id,'run_id',r.run_id,'state',NEW.state,'evidence',NEW.source,'reported_at',NEW.created_at));
 IF r.run_id IS NOT NULL THEN
 UPDATE outcome_cases c SET action_id=r.id,action_state=NEW.state,updated_at=clock_timestamp(),
 action_at=case when NEW.state='succeeded' then NEW.created_at end
 WHERE c.member_id=who and c.action_at is null and c.definition->>'follow'=r.source_subscription_id
 and c.definition->>'action'=r.kind and NEW.created_at between c.started_at and c.deadline
 and (c.anchor_id=r.run_id or c.anchor_id::text=r.event_key);
 END IF;
 RETURN NEW;
END $$;
