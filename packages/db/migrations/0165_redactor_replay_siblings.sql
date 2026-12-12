-- PR #71 review A-L1 (ADR 0021): the replay foreign key is ON DELETE SET NULL
-- and the retention sweep deletes oldest first, so once an original is swept
-- its replays name nothing, and one replay of it can no longer be reached
-- from another. Every replay's provider event id is its family's base id
-- followed by `#replay-…` (`replayInbound`), and the base is unique on its
-- connection, so erasure reaches a swept family's other members by that. The
-- redactor may read that one more column; it still reads no payload. Keeping
-- the original until its last replay expired would have needed a sweeper
-- grant as well and kept the original's bytes past 30 days.
GRANT SELECT ("provider_event_id") ON "inbound_events" TO ocmgr_redactor;
