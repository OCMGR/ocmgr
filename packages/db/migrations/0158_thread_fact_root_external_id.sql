-- CF-evcicskz: a thread fact read before its root author's account exists has
-- root_identity_id null, and erasing that author later could not find it. The
-- root's external id (the same id an erased account keeps as its tombstone) is
-- kept beside it so erasure can. thread_facts is small; a plain index is fine.
ALTER TABLE "thread_facts" ADD COLUMN "root_external_id" text;--> statement-breakpoint
CREATE INDEX "thread_facts_root_external_idx" ON "thread_facts" USING btree ("workspace_id","root_external_id") WHERE root_identity_id is null and root_external_id is not null;