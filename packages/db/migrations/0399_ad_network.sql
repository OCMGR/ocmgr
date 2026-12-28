-- ocmgr:no-transaction
-- The ad network a conversion's source saw (ADR 0046), beside its UTMs. Ingest
-- and the attribution reads use this table all the time, so the index builds
-- concurrently, each lock is brief and the validations run under SHARE UPDATE
-- EXCLUSIVE. Each statement commits alone and is safe to run again.
-- An erasure by a process that predates the column clears it too, so a rolling
-- upgrade neither leaves the value behind nor fails the check below. One
-- statement, so no stop can leave the column without the guard that clears it.
DO $migration$
BEGIN
  ALTER TABLE activity_attributions ADD COLUMN IF NOT EXISTS ad_network text;
  CREATE OR REPLACE FUNCTION activity_attributions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.redacted_at IS NOT NULL THEN
        RAISE EXCEPTION 'Attribution is recorded unerased';
      END IF;
    ELSIF current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL OR NEW.redacted_at IS NULL
      OR ROW(NEW.activity_event_id, NEW.workspace_id, NEW.created_at)
         IS DISTINCT FROM ROW(OLD.activity_event_id, OLD.workspace_id, OLD.created_at) THEN
      RAISE EXCEPTION 'Activity attribution is immutable except for one erasure' USING ERRCODE='insufficient_privilege';
    ELSE
      NEW.ad_network := NULL;
    END IF;
    RETURN NEW;
  END $$;
END $migration$;--> statement-breakpoint
-- The redactor clears the network with the rest of what a source reported (ADR 0016).
GRANT UPDATE (ad_network) ON activity_attributions TO ocmgr_redactor;--> statement-breakpoint
ALTER TABLE "activity_attributions" DROP CONSTRAINT IF EXISTS "activity_attributions_present", ADD CONSTRAINT "activity_attributions_present" CHECK (redacted_at is not null or coalesce(utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token, referrer_host, ad_network) is not null) NOT VALID;--> statement-breakpoint
ALTER TABLE "activity_attributions" VALIDATE CONSTRAINT "activity_attributions_present";--> statement-breakpoint
ALTER TABLE "activity_attributions" DROP CONSTRAINT IF EXISTS "activity_attributions_erasure", ADD CONSTRAINT "activity_attributions_erasure" CHECK (redacted_at is null or (utm_source is null and utm_medium is null and utm_campaign is null
        and utm_content is null and utm_term is null and click_token is null and referrer_host is null
        and ad_network is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "activity_attributions" VALIDATE CONSTRAINT "activity_attributions_erasure";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "activity_attributions_created_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "activity_attributions_created_idx" ON "activity_attributions" USING btree ("workspace_id","created_at");
