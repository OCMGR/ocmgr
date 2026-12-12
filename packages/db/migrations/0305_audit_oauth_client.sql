-- Historical writes have no recorded client. Apply the request default only to future inserts.
ALTER TABLE "audit_events" ADD COLUMN "actor_client" jsonb;
--> statement-breakpoint
ALTER TABLE "audit_events" ALTER COLUMN "actor_client" SET DEFAULT nullif(current_setting('app.actor_client', true), '')::jsonb;
