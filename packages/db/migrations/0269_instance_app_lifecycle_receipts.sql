CREATE TABLE "instance_app_lifecycle_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instance_app_lifecycle_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "instance_app_lifecycle_receipts" ADD CONSTRAINT "instance_app_lifecycle_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "instance_app_lifecycle_receipts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE public.instance_app_lifecycle_receipts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT INSERT ON public.instance_app_lifecycle_receipts TO ocmgr_app;--> statement-breakpoint
CREATE TRIGGER instance_app_lifecycle_receipts_immutable BEFORE UPDATE OR DELETE ON public.instance_app_lifecycle_receipts FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER instance_app_lifecycle_receipts_no_truncate BEFORE TRUNCATE ON public.instance_app_lifecycle_receipts FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
-- The existing issuer already treats an audit insert returning zero rows as a duplicate.
-- Keep that contract across rolling upgrades and hourly restores that carry only digests.
CREATE FUNCTION public.record_instance_app_lifecycle_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.instance_app_lifecycle_receipts (id, workspace_id)
    VALUES (NEW.id, NEW.workspace_id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER instance_app_lifecycle_receipt BEFORE INSERT ON public.audit_events FOR EACH ROW
  WHEN (NEW.actor_type = 'system' AND NEW.subjects->>'app' = 'instance'
    AND NEW.subjects->>'kind' IN ('github', 'slack')
    AND NEW.action IN ('connection.app_suspended', 'connection.app_uninstalled', 'connection.tokens_revoked'))
  EXECUTE FUNCTION public.record_instance_app_lifecycle_receipt();--> statement-breakpoint
-- Old receipts used the audit primary key alone. The trigger installation locks
-- out concurrent audit writers until this backfill and the migration commit.
DO $$
DECLARE
  ws uuid;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  ALTER TABLE public.workspaces NO FORCE ROW LEVEL SECURITY;
  FOR ws IN SELECT id FROM public.workspaces LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    INSERT INTO public.instance_app_lifecycle_receipts (id, workspace_id)
      SELECT id, workspace_id FROM public.audit_events
       WHERE workspace_id = ws AND actor_type = 'system' AND subjects->>'app' = 'instance'
         AND subjects->>'kind' IN ('github', 'slack')
         AND action IN ('connection.app_suspended', 'connection.app_uninstalled', 'connection.tokens_revoked');
  END LOOP;
  ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END
$$;
