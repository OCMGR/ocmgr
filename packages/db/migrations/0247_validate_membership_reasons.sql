-- Validate after the preceding migration has released its metadata lock.
ALTER TABLE "segment_memberships" VALIDATE CONSTRAINT "segment_memberships_kind";
