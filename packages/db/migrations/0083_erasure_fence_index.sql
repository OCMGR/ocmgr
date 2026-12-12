-- The fence a sink delivery and a backfill page ask before writing somebody
-- into another company's database: has this person been erased? The audit row
-- is the only durable record of that (nothing on the member row moves), and
-- without this the question is a sequential scan of a member-scale table on
-- the hot delivery path. ADR 0031, ADR 0016.
CREATE INDEX "audit_events_redacted_member_idx" ON "audit_events" USING btree ("workspace_id",(subjects ->> 'memberId')) WHERE action = 'member.redacted';
