-- ocmgr:no-transaction
-- attendance_observations_identity_page_idx (0228) has the same leading columns and predicate.
-- IF EXISTS lets a retry finish an interrupted concurrent drop, which leaves the index invalid.
DROP INDEX CONCURRENTLY IF EXISTS "attendance_observations_identity_idx";
