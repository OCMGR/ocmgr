-- Publish ownership makes cap-deferred rows ineligible for the global sweep.
-- Keep payload, topic and errors outside this role's read boundary.
GRANT SELECT (publish_job_id) ON outbound_events TO ocmgr_sweeper;
