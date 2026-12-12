ALTER TABLE "workspace_settings" ADD COLUMN "judgment_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- ADR 0018 revoked table-wide UPDATE: grant only the new customer opt-out.
GRANT UPDATE ("judgment_enabled") ON "workspace_settings" TO ocmgr_app;
