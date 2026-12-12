ALTER TABLE "workspace_settings" DROP CONSTRAINT "workspace_settings_judgment";--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP CONSTRAINT "workspace_settings_tone";--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP COLUMN "tone_provider";--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP COLUMN "tone_cap_calls";--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP COLUMN "judgment_provider";--> statement-breakpoint
ALTER TABLE "workspace_settings" DROP COLUMN "judgment_cap_calls";