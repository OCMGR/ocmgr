-- Hand-off 27 (CF-atewwwvf): the weekly scorecard counts readers, so presence
-- (ADR 0030) gets an analytics view beside activity. One row per observed
-- member, community connection, UTC day and evidence basis. No visit times, no
-- account ids: the day and the basis are what a count needs. Erased rows
-- (`redacted_at`) and erased members (through `analytics.members`) are left
-- out, as every analytics view leaves them out.
GRANT SELECT ON public.presence_days TO ocmgr_analytics;
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
CREATE VIEW analytics.presence WITH (security_barrier=true) AS
 SELECT d.day, m.member_id, d.connection_id, c.kind::text AS source, d.basis, m.is_team
 FROM public.presence_days d
 JOIN public.identities i ON i.id=d.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 JOIN public.connections c ON c.id=d.connection_id
 WHERE d.redacted_at IS NULL;
ALTER VIEW analytics.presence OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.presence TO ocmgr_analyst;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
