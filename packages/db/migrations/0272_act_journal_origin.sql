ALTER TABLE "act_journal" ADD COLUMN "server_generation" integer;--> statement-breakpoint
ALTER TABLE "act_journal" ADD COLUMN "ephemeral_tokens" text[];--> statement-breakpoint
GRANT SELECT (ephemeral_tokens) ON act_journal TO ocmgr_redactor;
