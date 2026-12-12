-- `avatar_hashes` needs what drizzle-kit does not model: FORCE ROW LEVEL
-- SECURITY (it emits ENABLE only, which the table owner is exempt from) and
-- the DML grants for the app role.
--
-- The cache is derived and can be rebuilt from the sources, so DELETE is
-- granted here as it is for the other derived tables (`identity_keys`,
-- `identity_key_counts`); "nothing destructive" is about history, and this
-- table holds none. It also holds no personal data to erase: rows are keyed by
-- the sha256 of an avatar URL and store the perceptual hash, kind and
-- dimensions, never the URL and never image bytes (ADR 0007).
ALTER TABLE "avatar_hashes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "avatar_hashes" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "avatar_hashes" TO ocmgr_redactor;
