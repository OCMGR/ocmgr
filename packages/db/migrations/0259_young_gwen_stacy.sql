ALTER TABLE "api_keys" ADD COLUMN "purpose" text DEFAULT 'integration' NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_fields" ADD COLUMN "agent_visible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "agent_privacy" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_purpose" CHECK ("api_keys"."purpose" in ('agent', 'integration')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_agent_privacy" CHECK ("workspace_settings"."agent_privacy" in ('standard', 'masked', 'pseudonymous')) NOT VALID;--> statement-breakpoint
ALTER TABLE "api_keys" VALIDATE CONSTRAINT "api_keys_purpose";--> statement-breakpoint
ALTER TABLE "workspace_settings" VALIDATE CONSTRAINT "workspace_settings_agent_privacy";--> statement-breakpoint
-- Settings UPDATE is column-scoped (0036). API-key UPDATE is too (0011), and
-- purpose is not in it: a key's purpose is fixed when it is minted.
-- custom_fields already grants table-wide SELECT, INSERT and UPDATE (0015).
GRANT UPDATE ("agent_privacy") ON "workspace_settings" TO ocmgr_app;
