CREATE TABLE "outcome_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"plan_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"member_id" uuid,
	"anchor_id" uuid NOT NULL,
	"activity_id" uuid,
	"connection_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"next_check" timestamp with time zone,
	"state" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"observed_id" uuid,
	"observed_at" timestamp with time zone,
	"action_id" uuid,
	"action_at" timestamp with time zone,
	"action_state" text,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outcome_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "outcome_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"state" text NOT NULL,
	"since" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"request_key" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outcome_plans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signal_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"hook_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"member_id" uuid,
	"data" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"next_try" timestamp with time zone DEFAULT now(),
	"test" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "signal_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signal_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"name" text NOT NULL,
	"destination" text NOT NULL,
	"topics" text[] NOT NULL,
	"filters" jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"tested" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "signal_webhooks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "signal_hook_ws" ON "signal_webhooks" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_plan_ws" ON "outcome_plans" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "outcome_cases" ADD CONSTRAINT "outcome_cases_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome_cases" ADD CONSTRAINT "outcome_cases_workspace_id_plan_id_outcome_plans_workspace_id_id_fk" FOREIGN KEY ("workspace_id","plan_id") REFERENCES "public"."outcome_plans"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome_plans" ADD CONSTRAINT "outcome_plans_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_deliveries" ADD CONSTRAINT "signal_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_deliveries" ADD CONSTRAINT "signal_deliveries_workspace_id_hook_id_signal_webhooks_workspace_id_id_fk" FOREIGN KEY ("workspace_id","hook_id") REFERENCES "public"."signal_webhooks"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_webhooks" ADD CONSTRAINT "signal_webhooks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_anchor" ON "outcome_cases" USING btree ("workspace_id","plan_id","anchor_id");--> statement-breakpoint
CREATE INDEX "outcome_page" ON "outcome_cases" USING btree ("workspace_id","plan_id","revision","started_at","id");--> statement-breakpoint
CREATE INDEX "outcome_member" ON "outcome_cases" USING btree ("workspace_id","member_id","plan_id","started_at");--> statement-breakpoint
CREATE INDEX "outcome_due" ON "outcome_cases" USING btree ("workspace_id","next_check","id") WHERE next_check is not null;--> statement-breakpoint
CREATE INDEX "outcome_activity" ON "outcome_cases" USING btree ("workspace_id","activity_id");--> statement-breakpoint
CREATE INDEX "outcome_observation" ON "outcome_cases" USING btree ("workspace_id","observed_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_plan_key" ON "outcome_plans" USING btree ("workspace_id","request_key");--> statement-breakpoint
CREATE INDEX "outcome_active" ON "outcome_plans" USING btree ("workspace_id","state");--> statement-breakpoint
CREATE INDEX "signal_claim" ON "signal_deliveries" USING btree ("workspace_id","next_try","id") WHERE next_try is not null;--> statement-breakpoint
CREATE INDEX "signal_page" ON "signal_deliveries" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "signal_member" ON "signal_deliveries" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outcome_cases" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outcome_plans" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "signal_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "signal_webhooks" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE outcome_plans FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON outcome_plans TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE outcome_cases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON outcome_cases TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE signal_webhooks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON signal_webhooks TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE signal_deliveries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON signal_deliveries TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT,UPDATE ON outcome_cases,signal_deliveries TO ocmgr_redactor;
--> statement-breakpoint
CREATE UNIQUE INDEX outcome_once ON outcome_cases(workspace_id, plan_id,revision, member_id) WHERE definition->>'once'='true' AND definition->>'start'<>'question' and state<>'excluded';
--> statement-breakpoint
-- Store only typed references. No late join to today's tags when this case is read.
CREATE FUNCTION public.outcome_audience(who uuid, spec jsonb) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
 select coalesce(case when spec->>'match'='any' then bool_or(matches) else bool_and(matches) end,true)
 from (
 select (case when c->>'type'='tag' then exists(select 1 from member_tags t where t.member_id=who and t.tag_id=(c->>'id')::uuid)
 else exists(select 1 from segment_memberships s where s.member_id=who and s.segment_id=(c->>'id')::uuid and s.left_at is null) end)
 <> coalesce((c->>'exclude')::boolean,false) as matches
 from jsonb_array_elements(spec->'audience') c) q
$$;
--> statement-breakpoint
CREATE FUNCTION public.enrol_outcome(p outcome_plans, who uuid, anchor uuid, activity uuid, conn uuid, start_at timestamptz) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF who is null OR start_at < p.since OR NOT outcome_audience(who,p.definition) THEN RETURN; END IF;
 IF p.definition->>'goal'='segment' THEN
   p.definition:=p.definition||jsonb_build_object('segmentVersion',(select definition_version from segments where id=(p.definition->>'goalSegment')::uuid));
 END IF;
 IF p.definition->>'goal'='segment' and exists(select 1 from segment_memberships m where m.member_id=who and m.segment_id=(p.definition->>'goalSegment')::uuid and m.left_at is null) THEN
 INSERT INTO outcome_cases(plan_id,revision,definition,member_id,anchor_id,activity_id,connection_id,started_at,deadline,state,reason)
 VALUES (p.id,p.revision,p.definition,who,anchor,activity,conn,start_at,start_at,'excluded','Already in target segment') ON CONFLICT DO NOTHING;
 RETURN; END IF;
 INSERT INTO outcome_cases(plan_id,revision,definition,member_id,anchor_id,activity_id,connection_id,started_at,deadline,next_check)
 VALUES (p.id,p.revision,p.definition,who,anchor,activity,conn,start_at,start_at+make_interval(hours=>(p.definition->>'hours')::integer),start_at+make_interval(hours=>(p.definition->>'hours')::integer))
 ON CONFLICT DO NOTHING;
END $$;
--> statement-breakpoint
-- Compact, allowlisted data only. Filters are evaluated before queueing and cannot
-- be widened on replay. Workspace chat preferences are deliberately independent.
CREATE FUNCTION public.queue_signal(topic_name text, who uuid, detail jsonb) RETURNS void LANGUAGE sql SET search_path=pg_catalog,public AS $$
 insert into signal_deliveries(hook_id,topic,member_id,data)
 select id,topic_name,who,jsonb_strip_nulls(detail) from signal_webhooks h
 where enabled and topic_name=any(topics)
 and (not (filters ? 'source') or filters->>'source'=detail->>'source')
 and (not (filters ? 'service') or filters->>'service'=detail->>'service')
 and (not (filters ? 'workflow') or topic_name not like 'workflow.%' and topic_name not like 'community_action.%' or filters->>'workflow'=detail->>'workflow_id')
 and (not (filters ? 'segment') or topic_name not like 'segment.%' or filters->>'segment'=detail->>'segment_id')
 and (not (filters ? 'activity') or topic_name<>'activity.created' or filters->>'activity'=detail->>'activity_type')
$$;
--> statement-breakpoint
-- One probe per inserted batch, including on workspaces with no tracking.
CREATE FUNCTION public.capture_outcome_events() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE p outcome_plans; e record;
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NULL; END IF;
 IF exists(select from signal_webhooks where enabled) THEN
  -- The erasure reference is already destination-specific, so the transport
  -- queue does not reintroduce erased member identifiers.
  INSERT INTO signal_deliveries(hook_id,topic,data)
  select h.id,'subject.erased',jsonb_build_object('subject_ref',encode(sha256(convert_to(h.id::text||':'||(notice.payload->>'member_id'),'UTF8')),'hex'))
  from batch notice cross join signal_webhooks h where notice.topic='member.redacted' and h.enabled and 'subject.erased'=any(h.topics);
  FOR e IN select * from batch where topic in ('segment.member_entered','segment.member_left','member.tagged','member.untagged','activity.created') and payload->>'member_id' is not null LOOP
   PERFORM queue_signal(e.topic,(e.payload->>'member_id')::uuid,jsonb_build_object('event_ref',e.id,'occurred_at',e.occurred_at,'segment_id',e.payload->'segment_id','membership',(select jsonb_build_object('id',m.id,'version',m.entered_reason->'definitionVersion','origin',m.entered_reason->'by') from segment_memberships m where m.member_id=(e.payload->>'member_id')::uuid and m.segment_id=(e.payload->>'segment_id')::uuid order by m.entered_at desc limit 1),'tag_id',e.payload->'tag_id','source',e.payload->'source','activity_type',e.payload->'type','kind',e.payload->'kind'));
  END LOOP;
 END IF;
 FOR p IN select * from outcome_plans where state='active' and definition->>'start'='segment' LOOP
  FOR e IN select * from batch where topic='segment.member_entered' and payload->>'segment_id'=p.definition->>'startSegment' LOOP
   PERFORM enrol_outcome(p,(e.payload->>'member_id')::uuid,e.id,null,null,e.occurred_at);
  END LOOP;
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER capture_outcome_events AFTER INSERT ON outbound_events REFERENCING NEW TABLE AS batch FOR EACH STATEMENT EXECUTE FUNCTION public.capture_outcome_events();
--> statement-breakpoint
CREATE FUNCTION public.capture_outcome_route() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE p outcome_plans;
BEGIN
 IF current_user <> 'ocmgr_app' OR NEW.activity_id is null THEN RETURN NEW; END IF;
 FOR p IN select * from outcome_plans where state='active' and definition->>'start'='question' and definition->>'rule'=NEW.rule_id::text LOOP
   PERFORM enrol_outcome(p,i.member_id,NEW.id,a.id,a.connection_id,NEW.created_at) from activity_events a join identities i on i.id=a.identity_id where a.id=NEW.activity_id;
 END LOOP;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER capture_outcome_route AFTER INSERT ON deliveries FOR EACH ROW EXECUTE FUNCTION public.capture_outcome_route();
--> statement-breakpoint
CREATE FUNCTION public.capture_outcome_workflow() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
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
CREATE TRIGGER capture_outcome_dispatch AFTER INSERT ON workflow_dispatches FOR EACH ROW EXECUTE FUNCTION public.capture_outcome_workflow();
--> statement-breakpoint
CREATE TRIGGER capture_outcome_run AFTER INSERT OR UPDATE OF state ON workflow_runs FOR EACH ROW EXECUTE FUNCTION public.capture_outcome_workflow();

--> statement-breakpoint
CREATE FUNCTION public.capture_outcome_decision() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE topic text;
BEGIN
 IF current_user <> 'ocmgr_app' OR NEW.member_id is null THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN topic:='outcome.enrolled';
 ELSIF (OLD.state,OLD.observed_id,OLD.action_state) IS NOT DISTINCT FROM (NEW.state,NEW.observed_id,NEW.action_state) THEN RETURN NEW;
 ELSE topic:=case when OLD.state='pending' and NEW.state<>'pending' then 'outcome.evaluated' else 'outcome.revised' end;
 END IF;
 PERFORM queue_signal(topic,NEW.member_id,jsonb_build_object('case_id',NEW.id,'plan_id',NEW.plan_id,'revision',NEW.revision,'anchor_id',NEW.anchor_id,'observed_id',NEW.observed_id,'eligible_at',NEW.started_at,'deadline',NEW.deadline,'state',NEW.state,'reason',NEW.reason,'observed_at',NEW.observed_at,'action_state',NEW.action_state,'as_of',NEW.updated_at));
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER capture_outcome_decision AFTER INSERT OR UPDATE OF state,observed_id,action_state ON outcome_cases FOR EACH ROW EXECUTE FUNCTION public.capture_outcome_decision();
--> statement-breakpoint
CREATE FUNCTION public.capture_action_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE r record;
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NEW; END IF;
 SELECT a.*,s.member_id, d.event_key INTO r FROM community_actions a
 JOIN community_action_subjects s ON s.action_id=a.id
 LEFT JOIN workflow_runs w ON w.id=a.run_id LEFT JOIN workflow_dispatches d ON d.id=w.dispatch_id
 WHERE a.id=NEW.action_id AND s.member_id IS NOT NULL and a.kind in ('welcome','invitation','thanks','resource','contact','profile_sync','team_card');
 IF NOT FOUND THEN RETURN NEW; END IF;
 PERFORM queue_signal(case when exists(select 1 from community_action_evidence e where e.action_id=NEW.action_id and e.id<>NEW.id) then 'community_action.updated' else 'community_action.recorded' end,r.member_id,
 jsonb_build_object('action_id',r.id,'kind',r.kind,'workflow_id',r.source_subscription_id,'run_id',r.run_id,'state',NEW.state,'evidence',NEW.source,'reported_at',NEW.created_at));
 IF r.run_id IS NOT NULL THEN
 UPDATE outcome_cases c SET action_id=r.id,action_state=NEW.state,updated_at=clock_timestamp(),
 action_at=case when NEW.state='succeeded' then NEW.created_at end
 WHERE c.member_id=r.member_id and c.action_at is null and c.definition->>'follow'=r.source_subscription_id
 and c.definition->>'action'=r.kind and NEW.created_at between c.started_at and c.deadline
 and (c.anchor_id=r.run_id or c.anchor_id::text=r.event_key);
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER capture_action_evidence AFTER INSERT ON community_action_evidence FOR EACH ROW EXECUTE FUNCTION public.capture_action_evidence();
--> statement-breakpoint
-- Retain short-lived delivery metadata for the same period as Outbox.
CREATE INDEX signal_expired ON signal_deliveries(created_at);
--> statement-breakpoint
GRANT SELECT(id,created_at), DELETE ON signal_deliveries TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY signal_expired_read ON signal_deliveries FOR SELECT TO ocmgr_sweeper USING (created_at<now()-interval '14 days');
--> statement-breakpoint
CREATE POLICY signal_expired_delete ON signal_deliveries FOR DELETE TO ocmgr_sweeper USING (created_at<now()-interval '14 days');
--> statement-breakpoint
CREATE POLICY signal_expiry ON signal_deliveries AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at<now()-interval '14 days');
