-- Expand-only: a new enum value, no data change.
--
-- There is deliberately no backfill. `xref_mention` records *where* a reference
-- was found, and rows an earlier build wrote as `xref` never carried that fact,
-- so no query can tell a profile-field claim from a link someone pasted into a
-- channel after the event. A database written before this migration therefore
-- keeps whatever its connectors decided at the time; re-ingesting the source is
-- the only thing that reclassifies them. See docs/spike-report.md §9a.
ALTER TYPE "public"."observation_field" ADD VALUE 'xref_mention' BEFORE 'avatar_url';
