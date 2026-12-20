CREATE TABLE "outcome_tag_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"member_id" uuid,
	"tag_id" uuid NOT NULL,
	"entered_at" timestamp with time zone NOT NULL,
	"left_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "outcome_tag_periods" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "signal_deliveries" ADD COLUMN "related_members" uuid[];--> statement-breakpoint
ALTER TABLE "signal_webhooks" ADD COLUMN "graph_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outcome_tag_periods" ADD CONSTRAINT "outcome_tag_periods_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audience_tag_at" ON "outcome_tag_periods" USING btree ("workspace_id","member_id","tag_id","entered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "audience_tag_open" ON "outcome_tag_periods" USING btree ("workspace_id","member_id","tag_id") WHERE left_at is null;--> statement-breakpoint
CREATE INDEX "signal_related" ON "signal_deliveries" USING gin ("related_members") WHERE related_members is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outcome_tag_periods" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE outcome_tag_periods FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON outcome_tag_periods TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT,UPDATE(member_id) ON outcome_tag_periods TO ocmgr_redactor;
--> statement-breakpoint
-- Establish an explicit lower bound without rewriting member_tags or
-- claiming absence before the transition journal was installed.
DO $install$
BEGIN
 EXECUTE format('CREATE FUNCTION public.outcome_history_since() RETURNS timestamptz LANGUAGE sql STABLE AS %L',
   format('SELECT %L::timestamptz',clock_timestamp()));
END
$install$;
--> statement-breakpoint
CREATE FUNCTION public.outcome_tag_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE at_time timestamptz:=clock_timestamp(); erasing boolean; r record;
BEGIN
 IF TG_OP='INSERT' THEN
   INSERT INTO outcome_tag_periods(workspace_id,member_id,tag_id,entered_at)
   SELECT workspace_id,member_id,tag_id,at_time FROM changed;
 ELSE
   erasing:=current_setting('ocmgr.outcome_erasing',true) IS NOT DISTINCT FROM 'on';
   -- One indexed lookup per removed assignment. A set-based join here has no
   -- statistics for the transition table or a freshly filled journal, and the
   -- planner can choose a quadratic nested loop for a large bulk removal.
   FOR r IN SELECT workspace_id,member_id,tag_id,created_at FROM changed LOOP
     UPDATE outcome_tag_periods SET left_at=at_time
      WHERE workspace_id=r.workspace_id AND member_id=r.member_id
        AND tag_id=r.tag_id AND left_at IS NULL;
     -- The first removal of an assignment predating this migration has no
     -- opening row. Preserve its original stamp without a deployment-time scan.
     IF NOT FOUND AND NOT erasing THEN
       INSERT INTO outcome_tag_periods(workspace_id,member_id,tag_id,entered_at,left_at)
       VALUES(r.workspace_id,r.member_id,r.tag_id,least(r.created_at,at_time),at_time);
     END IF;
   END LOOP;
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER outcome_tags_added AFTER INSERT ON member_tags
 REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.outcome_tag_change();
--> statement-breakpoint
CREATE TRIGGER outcome_tags_removed AFTER DELETE ON member_tags
 REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.outcome_tag_change();
--> statement-breakpoint
-- A condition can be true, false or unknown. In particular an unknown
-- exclusion must not admit someone. Use the same predicate for previews and
-- live (including late-arriving) observations.
CREATE FUNCTION public.outcome_audience_at(who uuid,spec jsonb,at_time timestamptz,legacy jsonb DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public AS $$
BEGIN
 IF jsonb_array_length(spec->'audience')=0 THEN RETURN true; END IF;
 -- Use a cached statement for the bounded preview. Each tag lookup checks
 -- only the most recent opening, even with years of exits and re-entries.
 RETURN (WITH conditions AS (
   SELECT (c->>'id')::uuid id,c->>'type' kind,coalesce((c->>'exclude')::boolean,false) negate
   FROM jsonb_array_elements(spec->'audience') c
 ), tests AS (
   SELECT negate <> CASE
   WHEN kind='segment' THEN EXISTS(SELECT FROM segment_memberships s
     WHERE s.member_id=who AND s.segment_id=c.id AND s.entered_at<=at_time AND (s.left_at IS NULL OR s.left_at>at_time))
   WHEN (SELECT p.left_at IS NULL OR p.left_at>at_time FROM outcome_tag_periods p
     WHERE p.workspace_id=nullif(current_setting('app.workspace_id',true),'')::uuid
       AND p.member_id=who AND p.tag_id=c.id AND p.entered_at<=at_time
     ORDER BY p.entered_at DESC LIMIT 1) THEN true
   WHEN EXISTS(SELECT FROM member_tags m WHERE m.member_id=who AND m.tag_id=c.id AND m.created_at<=at_time
     AND NOT EXISTS(SELECT FROM outcome_tag_periods p WHERE p.member_id=who AND p.tag_id=c.id AND p.left_at IS NULL)) THEN true
   WHEN at_time>=outcome_history_since() OR EXISTS(SELECT FROM tags t WHERE t.id=c.id AND t.created_at>at_time) THEN false
   ELSE (legacy->>c.id::text)::boolean END AS ok FROM conditions c
 )
 SELECT CASE WHEN count(*)=0 THEN true
   WHEN spec->>'match'='any' THEN CASE WHEN bool_or(ok) THEN true WHEN count(ok)<count(*) THEN NULL ELSE false END
   ELSE CASE WHEN NOT bool_and(ok) THEN false WHEN count(ok)<count(*) THEN NULL ELSE true END
 END FROM tests);
END $$;
--> statement-breakpoint
CREATE FUNCTION public.enrol_outcome_for_holder(p outcome_plans,who uuid,anchor uuid,activity uuid,conn uuid,start_at timestamptz,holder uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE eligible boolean; excluded boolean:=false; ends timestamptz;
BEGIN
 IF who IS NULL OR start_at<p.since THEN RETURN; END IF;
 eligible:=outcome_audience_at(holder,p.definition,start_at);
 -- A missing historical decision must not consume a once-only enrolment.
 IF eligible IS NOT TRUE THEN RETURN; END IF;
 IF p.definition->>'goal'='segment' THEN
   p.definition:=p.definition||jsonb_build_object('segmentVersion',(select definition_version from segments where id=(p.definition->>'goalSegment')::uuid));
   excluded:=exists(select from segment_memberships m where m.member_id=holder and m.segment_id=(p.definition->>'goalSegment')::uuid
     and m.entered_at<=start_at and (m.left_at is null or m.left_at>start_at));
 END IF;
 ends:=start_at+make_interval(hours=>(p.definition->>'hours')::integer);
 INSERT INTO outcome_cases(plan_id,revision,definition,member_id,anchor_id,activity_id,connection_id,started_at,deadline,next_check,state,reason)
 VALUES(p.id,p.revision,p.definition,who,anchor,activity,conn,start_at,ends,
   case when not excluded then ends end,
   case when excluded then 'excluded' else 'pending' end,
   case when excluded then 'Already in target segment' end)
 ON CONFLICT DO NOTHING;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enrol_outcome(p outcome_plans,who uuid,anchor uuid,activity uuid,conn uuid,start_at timestamptz)
RETURNS void LANGUAGE sql SET search_path=pg_catalog,public AS $$
 SELECT enrol_outcome_for_holder(p,who,anchor,activity,conn,start_at,who)
$$;


--> statement-breakpoint
-- Same destination-specific derivation as signalSubject, with a distinct
-- namespace for accounts. Never include the underlying graph identifiers.
CREATE FUNCTION public.outcome_ref(hook uuid, subject uuid, prefix text DEFAULT '')
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT encode(sha256(convert_to(hook::text||':'||prefix||subject::text,'UTF8')),'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION public.signal_anchor_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE account uuid;
BEGIN
 IF NEW.test OR NOT EXISTS(SELECT FROM signal_webhooks WHERE id=NEW.hook_id AND 'member.split'=ANY(topics)) THEN RETURN NEW; END IF;
 IF NEW.topic='activity.created' THEN
   SELECT (payload->>'identity_id')::uuid INTO account FROM outbound_events
     WHERE id=(NEW.data->>'event_ref')::uuid AND redacted_at IS NULL;
 ELSIF NEW.topic LIKE 'outcome.%' THEN
   SELECT a.identity_id INTO account FROM outcome_cases c JOIN activity_events a ON a.id=c.activity_id
     WHERE c.id=(NEW.data->>'case_id')::uuid;
 ELSIF NEW.topic LIKE 'workflow.%' THEN
   SELECT (payload->>'identity_id')::uuid INTO account FROM outbound_events
     WHERE id=CASE WHEN NEW.data->>'trigger_ref' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (NEW.data->>'trigger_ref')::uuid END
     AND topic='activity.created' AND redacted_at IS NULL;
 END IF;
 IF account IS NOT NULL THEN
   NEW.data:=NEW.data||jsonb_build_object('identity_ref',outcome_ref(NEW.hook_id,account,'identity:'));
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER signal_anchor_identity BEFORE INSERT ON signal_deliveries FOR EACH ROW
 WHEN (NEW.member_id IS NOT NULL AND (NEW.topic='activity.created' OR NEW.topic LIKE 'outcome.%' OR NEW.topic LIKE 'workflow.%'))
 EXECUTE FUNCTION public.signal_anchor_identity();
--> statement-breakpoint
-- Capture the final account mapping while the graph fence is held. A
-- subscriber may receive retries out of order. Sequence each feed separately.
CREATE FUNCTION public.signal_graph_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE e record; h record; others uuid[]; revision integer; detail jsonb;
BEGIN
 IF current_user <> 'ocmgr_app' OR NOT EXISTS(SELECT FROM signal_webhooks WHERE enabled AND topics && ARRAY['member.merged','member.split']) THEN RETURN NULL; END IF;
 FOR e IN SELECT id,topic,payload,occurred_at FROM batch WHERE topic IN ('member.merged','member.split')
   AND payload->>'member_id' IS NOT NULL ORDER BY created_at,id LOOP
   others:=ARRAY(SELECT DISTINCT v::uuid FROM jsonb_array_elements_text(
     CASE WHEN e.topic='member.merged' THEN e.payload->'merged_member_ids' ELSE e.payload->'new_member_ids' END) v ORDER BY 1);
   IF cardinality(others)=0 THEN CONTINUE; END IF;
   FOR h IN SELECT id FROM signal_webhooks WHERE enabled AND e.topic=ANY(topics) ORDER BY id FOR UPDATE LOOP
     UPDATE signal_webhooks SET graph_revision=graph_revision+1 WHERE id=h.id RETURNING graph_revision INTO revision;
     detail:=jsonb_build_object('graph_revision',revision,'occurred_at',e.occurred_at,
       CASE WHEN e.topic='member.merged' THEN 'merged_subject_refs' ELSE 'new_subject_refs' END,
       ARRAY(SELECT outcome_ref(h.id,v) FROM unnest(others) v));
     IF e.topic='member.split' THEN
       -- The two input arrays are independent sets, never positional pairs.
       detail:=detail||jsonb_build_object('moves',coalesce((
         SELECT jsonb_agg(jsonb_build_object('identity_ref',outcome_ref(h.id,i.id,'identity:'),
           'subject_ref',outcome_ref(h.id,i.member_id)) ORDER BY i.id)
         FROM jsonb_array_elements_text(e.payload->'identity_ids') v
         JOIN identities i ON i.id=v::uuid WHERE i.member_id=ANY(others)), '[]'::jsonb));
     END IF;
     INSERT INTO signal_deliveries(hook_id,topic,member_id,related_members,data)
     VALUES(h.id,e.topic,(e.payload->>'member_id')::uuid,others,detail);
   END LOOP;
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER signal_graph_changes AFTER INSERT ON outbound_events
 REFERENCING NEW TABLE AS batch FOR EACH STATEMENT EXECUTE FUNCTION public.signal_graph_changes();
