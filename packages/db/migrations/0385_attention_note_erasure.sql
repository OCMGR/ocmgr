-- A note on a Needs attention item is free text with no link to a member, so
-- erasure cannot tell which notes name the person. It clears every note in the
-- workspace, and reads the column to skip rows without one. Who acted, what
-- they did and when stay.
GRANT SELECT (workspace_id, comment) ON attention_activity TO ocmgr_redactor;
--> statement-breakpoint
-- On the erasure marker, as erase_action_holder (0383) does, so an older
-- redactor still running during an upgrade clears notes too. redactMember
-- writes the marker after it has deleted workflow dispatches: retention locks
-- dispatches before attention rows, and the order must match.
CREATE FUNCTION public.erase_attention_notes() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE public.attention_activity SET comment=NULL WHERE workspace_id=NEW.workspace_id AND comment IS NOT NULL;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER erase_attention_notes AFTER INSERT ON public.audit_events
 FOR EACH ROW WHEN (NEW.action='member.redacted' AND current_user='ocmgr_redactor')
 EXECUTE FUNCTION public.erase_attention_notes();
