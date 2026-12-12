-- ocmgr:no-transaction
-- Tracked-link favicons (ADR 0046): the target host's own icon, fetched
-- server-side through pinned egress and served from /v1, so no browser asks a
-- third-party favicon service about a link's target. A third subject for the
-- existing private thumbnail store, one row per (workspace, host); the grants
-- already on entity_images cover it, and no role gains anything.
--
-- entity_images is read on every avatar, so nothing here scans or builds under
-- ACCESS EXCLUSIVE: the column and the constraint swap each take the lock only
-- briefly, the index builds concurrently and the validation runs under SHARE
-- UPDATE EXCLUSIVE. Each statement commits alone and is safe to run again, because
-- an interrupted run leaves an invalid index behind for the next to replace.
ALTER TABLE "entity_images" ADD COLUMN IF NOT EXISTS "link_host" text;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "entity_images_link_host_key";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "entity_images_link_host_key" ON "entity_images" USING btree ("workspace_id","link_host");--> statement-breakpoint
ALTER TABLE "entity_images" DROP CONSTRAINT IF EXISTS "entity_images_subject", ADD CONSTRAINT "entity_images_subject" CHECK ((identity_id is not null and organisation_key is null and link_host is null and kind = 'photo' and image is not null) or (identity_id is null and organisation_key is not null and link_host is null and kind = 'logo') or (identity_id is null and organisation_key is null and link_host is not null and kind = 'favicon')) NOT VALID;--> statement-breakpoint
ALTER TABLE "entity_images" VALIDATE CONSTRAINT "entity_images_subject";
