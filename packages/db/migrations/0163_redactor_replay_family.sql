-- CF-iwoyagrv (owner decision 2026-10-05, ADR 0021 and ADR 0016): erasure
-- follows the replay family. A delivery that failed (a mapping error) and was
-- replayed successfully once the cause was fixed is attributed through the
-- replay's run and effects; the failed original has neither and kept the same
-- bytes until the 30-day sweep. `eraseInbound` now walks `replayed_from` both
-- ways from every delivery it attributes, so the redactor may read that one
-- more column. It still reads no column that holds a payload.
GRANT SELECT ("replayed_from") ON "inbound_events" TO ocmgr_redactor;
