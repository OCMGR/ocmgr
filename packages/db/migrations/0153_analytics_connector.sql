-- CF-ubpznvye: `source` on analytics.events and analytics.connections is the
-- connection's source kind, which is `generic` for every piece, so Zoom and
-- Calendly events could not be told apart by source. Each view gains a
-- trailing `connector` column: the connector the connection was created with
-- (`piece:zoom`, `piece:calendly`, `slack-export`, `github`), falling back to the
-- kind for a row stored before the selector was. Additive: the existing
-- columns keep their names, types and order, so CREATE OR REPLACE applies and
-- a running release's queries are unaffected. The selector is the only config
-- key either view reads.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
CREATE OR REPLACE VIEW analytics.connections WITH (security_barrier=true) AS
 SELECT id AS connection_id, kind::text AS source, name, status::text AS status,
 coalesce(config->>'connector', kind::text) AS connector
 FROM public.connections;
CREATE OR REPLACE VIEW analytics.events WITH (security_barrier=true) AS
 SELECT e.id AS event_id, e.connection_id, c.kind::text AS source, e.title,
 e.starts_at, e.ends_at, e.venue, e.platform, e.status,
 md5(e.connection_id::text || ':' || e.thread_ref) AS thread_id,
 coalesce(c.config->>'connector', c.kind::text) AS connector
 FROM public.community_events e JOIN public.connections c ON c.id=e.connection_id;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
