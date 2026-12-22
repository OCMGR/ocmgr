-- ocmgr:no-transaction
-- Release the column lock before indexing retained history. Drop on retry
-- also removes any invalid index left by an interrupted concurrent build.
ALTER TABLE "community_action_evidence" ADD COLUMN IF NOT EXISTS "member_id" uuid;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "action_evidence_member";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "action_evidence_member" ON "community_action_evidence" USING btree ("workspace_id","member_id") WHERE member_id is not null;--> statement-breakpoint
GRANT SELECT (member_id,workspace_id), UPDATE (member_id) ON community_action_evidence TO ocmgr_redactor;
--> statement-breakpoint
-- An older redactor (during an upgrade) knows nothing about evidence holders,
-- so clear them on the erasure marker too. Signals and cases stay with the
-- redactor's windowed sweep: before the person's window the same id named
-- somebody else, and erasing their history would be wrong.
CREATE OR REPLACE FUNCTION public.erase_action_holder() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE who uuid:=(NEW.subjects->>'memberId')::uuid;
BEGIN
 UPDATE community_action_evidence SET member_id=null WHERE workspace_id=NEW.workspace_id AND member_id=who;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER erase_action_holder AFTER INSERT ON public.audit_events
 FOR EACH ROW WHEN (NEW.action='member.redacted' AND current_user='ocmgr_redactor')
 EXECUTE FUNCTION public.erase_action_holder();
--> statement-breakpoint
-- Fence even old writers against redactMember's exclusive graph lock. The
-- reads after the wait get fresh READ COMMITTED snapshots. Check before
-- storage so a holder erased or split since cannot survive.
-- The matcher merges under the same shared fence, so it can retire the holder
-- between the writer's lookup and this insert. Follow that merge, or the signal
-- is lost. Writers that name a holder take the fence before looking it up, so
-- no split or rebuild can have changed who the redirect leads to.
CREATE OR REPLACE FUNCTION public.guard_action_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE stored uuid; recorded timestamptz;
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 PERFORM public.lock_workspace(NEW.workspace_id,true);
 SELECT min(s.member_id::text)::uuid,min(s.created_at) INTO stored,recorded
 FROM community_action_subjects s WHERE s.workspace_id=NEW.workspace_id AND s.action_id=NEW.action_id
 HAVING count(*)=1;
 IF stored IS NULL THEN NEW.member_id:=null; RETURN NEW; END IF;
 -- Older binaries omit the holder. Only trust an unambiguous active id
 -- with no split or subsequent rebuild that could have handed it over.
 IF NEW.member_id IS NULL THEN
   -- Match audit_events_membership_change_idx. Under tenant RLS the JSON
   -- expression can only filter the workspace's membership changes.
   IF EXISTS(SELECT FROM audit_events e WHERE e.workspace_id=NEW.workspace_id
     AND e.action IN ('member.split','identity.split','cache.rebuilt')
     AND CASE WHEN e.action='cache.rebuilt' THEN e.created_at>=recorded
       ELSE lower(e.subjects->>'from')=stored::text END) THEN RETURN NEW; END IF;
   SELECT m.id INTO NEW.member_id FROM members m WHERE m.id=stored AND m.status='active'
     AND NOT EXISTS(SELECT FROM audit_events e WHERE e.workspace_id=NEW.workspace_id
       AND e.action='member.redacted' AND e.subjects->>'memberId'=m.id::text);
 ELSE
   -- Follow, check and assign in one statement. A merge committing between two
   -- reads would leave the first one's answer retired by the second.
   WITH RECURSIVE chain(id,status,next) AS (
     SELECT m.id,m.status,m.merged_into FROM members m WHERE m.workspace_id=NEW.workspace_id AND m.id=NEW.member_id
     UNION
     SELECT m.id,m.status,m.merged_into FROM chain c JOIN members m ON m.workspace_id=NEW.workspace_id AND m.id=c.next
     WHERE c.status<>'active')
   SELECT c.id INTO NEW.member_id FROM chain c WHERE c.status='active'
     AND NOT EXISTS(SELECT FROM audit_events e WHERE e.workspace_id=NEW.workspace_id
       AND e.action='member.redacted' AND e.subjects->>'memberId'=c.id::text);
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- Side effects belong in AFTER INSERT so ON CONFLICT retries stay silent.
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
 WHERE c.member_id=NEW.member_id and c.action_at is null and c.definition->>'follow'=r.source_subscription_id
 and c.definition->>'action'=r.kind and NEW.created_at between c.started_at and c.deadline
 and (c.anchor_id=r.run_id or c.anchor_id::text=r.event_key);
 END IF;
 RETURN NEW;
END $$;
-- Install both halves in one runner statement, including on retry.
CREATE OR REPLACE TRIGGER guard_action_evidence BEFORE INSERT ON public.community_action_evidence
 FOR EACH ROW EXECUTE FUNCTION public.guard_action_evidence();
