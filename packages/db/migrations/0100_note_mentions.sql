ALTER TABLE "notes" ADD COLUMN "mention_user_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "notified_user_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
-- Delivery bookkeeping only; note text remains append-only for the app role.
GRANT UPDATE (notified_user_ids) ON notes TO ocmgr_app;
