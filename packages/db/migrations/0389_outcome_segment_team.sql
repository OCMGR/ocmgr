-- Same as 0378, but skips the team members and bots the engine names before it
-- records the entries. Older code names nobody and enrols as before.
CREATE OR REPLACE FUNCTION public.capture_outcome_events() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE p outcome_plans; e record;
 outsiders uuid[]:=string_to_array(nullif(current_setting('app.outcome_outsiders',true),''),',')::uuid[];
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
  FOR e IN select * from batch where topic='segment.member_entered' and payload->>'segment_id'=p.definition->>'startSegment'
   AND (outsiders IS NULL OR (payload->>'member_id')::uuid<>ALL(outsiders)) LOOP
   PERFORM enrol_outcome(p,(e.payload->>'member_id')::uuid,e.id,null,null,e.occurred_at);
  END LOOP;
 END LOOP;
 RETURN NULL;
END $$;
