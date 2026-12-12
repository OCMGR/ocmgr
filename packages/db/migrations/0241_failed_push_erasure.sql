-- Failed standard pushes can be attributed by exact connection-local user IDs.
-- Read only the transport fields required for this check; raw bytes stay unreadable.
GRANT SELECT (payload, status, adapter) ON inbound_events TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT (id, kind, config) ON connections TO ocmgr_redactor;
