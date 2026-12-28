ALTER TABLE "activity_attributions" DROP CONSTRAINT "activity_attributions_present";--> statement-breakpoint
ALTER TABLE "activity_attributions" DROP CONSTRAINT "activity_attributions_erasure";--> statement-breakpoint
ALTER TABLE "activity_attributions" ADD COLUMN "ad_network" text;--> statement-breakpoint
CREATE INDEX "activity_attributions_created_idx" ON "activity_attributions" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "activity_attributions" ADD CONSTRAINT "activity_attributions_present" CHECK (redacted_at is not null or coalesce(utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token, referrer_host, ad_network) is not null) NOT VALID;--> statement-breakpoint
ALTER TABLE "activity_attributions" VALIDATE CONSTRAINT "activity_attributions_present";--> statement-breakpoint
ALTER TABLE "activity_attributions" ADD CONSTRAINT "activity_attributions_erasure" CHECK (redacted_at is null or (utm_source is null and utm_medium is null and utm_campaign is null
        and utm_content is null and utm_term is null and click_token is null and referrer_host is null
        and ad_network is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "activity_attributions" VALIDATE CONSTRAINT "activity_attributions_erasure";--> statement-breakpoint
-- The redactor clears the network with the rest of what a source reported (ADR 0016).
GRANT UPDATE (ad_network) ON activity_attributions TO ocmgr_redactor;
