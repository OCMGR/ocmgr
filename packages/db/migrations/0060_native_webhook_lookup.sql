-- Native signed webhooks carry a connection ID before a workspace is known.
-- Discovery exposes only identifiers; credentials are read through db.tenant().
GRANT SELECT ("id", "workspace_id") ON "connections" TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY "native_webhook_lookup" ON "connections"
  AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
