-- Recovery must skip adapters this release cannot process before applying its
-- bounded window. Adapter is routing metadata; no transport content is granted.
GRANT SELECT (adapter) ON inbound_events TO ocmgr_sweeper;
