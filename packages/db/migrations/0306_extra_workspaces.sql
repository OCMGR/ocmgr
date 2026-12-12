ALTER TABLE "workspace_settings" ADD COLUMN "billing_workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_billing_workspace_id_workspaces_id_fk" FOREIGN KEY ("billing_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "workspace_settings" VALIDATE CONSTRAINT "workspace_settings_billing_workspace_id_workspaces_id_fk";
--> statement-breakpoint
CREATE INDEX "workspace_settings_billing_workspace_idx" ON "workspace_settings" USING btree ("billing_workspace_id");
--> statement-breakpoint
-- 0036 revoked table-wide UPDATE and granted ordinary settings individually.
-- As with plan_synced_at (0038), give the new billing column no app UPDATE.
-- Extend 0091's INSERT policy too: an app-created settings row has no parent.
ALTER POLICY billing_is_not_the_app_s ON workspace_settings WITH CHECK (
  plan_status = 'none'
  AND plan_ends_at IS NULL
  AND polar_customer_id IS NULL
  AND polar_subscription_id IS NULL
  AND plan_synced_at IS NULL
  AND plan_tier = 'none'
  AND plan_included_events IS NULL
  AND billing_workspace_id IS NULL
);
