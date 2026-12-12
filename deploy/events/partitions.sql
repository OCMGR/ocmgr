-- Outpost-owned transport tables only; no core migration or tenant privileges.
-- Run in autocommit: each generated SELECT is one short, independent transaction.
SET timezone = 'UTC';
SET lock_timeout = '5s';
SET statement_timeout = '1s';
SET client_min_messages = notice;
-- Keep per-operation notices, but suppress the void SELECT results.
\o /dev/null

-- Serialize retention DDL across overlapping container deploys, without waiting.
SELECT pg_try_advisory_lock(684693, 14) AS acquired \gset
\if :acquired

-- Take an exclusive lock without ever queueing for it: a queued exclusive
-- request would stall every Outpost write behind it. Under steady writes one
-- NOWAIT attempt often loses, so try up to 50 times, 10 ms apart (0.5 s).
-- Use it only for the first lock a transaction takes: retrying while already
-- holding an exclusive lock would stall writers for the retry time.
CREATE FUNCTION pg_temp.lock_soon(table_name text) RETURNS void
LANGUAGE plpgsql AS $function$
BEGIN
  FOR attempt IN 1..50 LOOP
    BEGIN
      EXECUTE format('LOCK TABLE ONLY outpost.%I IN ACCESS EXCLUSIVE MODE NOWAIT', table_name);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 50 THEN RAISE; END IF;
      PERFORM pg_sleep(0.01);
    END;
  END LOOP;
  -- A range bound is an expiry clock only for the vendor's RANGE(time)
  -- layout. Verify it with the parent locked, before either CREATE or DROP.
  IF NOT EXISTS (
    SELECT 1 FROM pg_partitioned_table p
    JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
    WHERE p.partrelid = format('outpost.%I', table_name)::regclass
      AND p.partstrat = 'r' AND p.partnatts = 1
      AND a.attname = 'time' AND a.atttypid = 'timestamptz'::regtype
      AND p.partdefid = to_regclass(format('outpost.%I', table_name || '_default'))
  ) THEN
    RAISE EXCEPTION 'Unsupported delivery partition layout for %', table_name;
  END IF;
END;
$function$;

-- Every day, including future days, is created atomically with its exclusion.
-- NOT VALID checks reject new rows immediately: committing one before creating
-- its leaf could reject live writes indefinitely after a retention crash.
-- Validation holds an exclusive lock, so this runs only while default is small.
CREATE FUNCTION pg_temp.ensure_delivery_day(parent_name text, day date) RETURNS void
LANGUAGE plpgsql AS $function$
DECLARE
  child_name text := parent_name || '_p' || to_char(day, 'YYYYMMDD');
  default_name text := parent_name || '_default';
  occupied boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_inherits
    WHERE inhparent = format('outpost.%I', parent_name)::regclass
      AND inhrelid = to_regclass(format('outpost.%I', child_name))
  ) THEN RETURN; END IF;
  -- Bound the heap we will scan while holding an exclusive lock. Large defaults
  -- keep bounded row retention; expiry/reuse need not shrink their heap, so
  -- automatic conversion is not guaranteed. The 1s cap still applies below.
  IF pg_relation_size(format('outpost.%I', default_name)::regclass) > 32 * 1024 * 1024 THEN
    RAISE NOTICE 'Delivery partition % deferred: default is too large to scan under a lock.', child_name;
    RETURN;
  END IF;
  -- A populated historical day stays in default until bounded expiry drains it.
  -- Never truncate or relocate live payloads. Probe before taking any lock.
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM outpost.%I WHERE time >= $1 AND time < $2)', default_name)
    INTO occupied USING day::timestamptz, (day + 1)::timestamptz;
  IF occupied THEN
    RAISE NOTICE 'Delivery partition % deferred: default contains this day.', child_name;
    RETURN;
  END IF;
  -- Lock in parent/child order. NOWAIT never queues a parent exclusive lock
  -- behind a reader, which would also stall subsequent Outpost writes.
  PERFORM pg_temp.lock_soon(parent_name);
  EXECUTE format('LOCK TABLE ONLY outpost.%I IN ACCESS EXCLUSIVE MODE NOWAIT', default_name);
  -- The default could grow between the initial size check and the locks.
  IF pg_relation_size(format('outpost.%I', default_name)::regclass) > 32 * 1024 * 1024 THEN
    RAISE NOTICE 'Delivery partition % deferred: default is too large to scan under a lock.', child_name;
    RETURN;
  END IF;
  -- The validated proof makes CREATE skip its default validation scan.
  -- Preparation, validation, creation and proof removal share one statement:
  -- errors, timeouts and a disconnected backend roll the whole operation back,
  -- independently of whether retention ever runs again.
  EXECUTE format('ALTER TABLE outpost.%I ADD CONSTRAINT retention_exclude_day CHECK (time < %L::timestamptz OR time >= %L::timestamptz) NOT VALID', default_name, day, day + 1);
  EXECUTE format('ALTER TABLE outpost.%I VALIDATE CONSTRAINT retention_exclude_day', default_name);
  EXECUTE format('CREATE TABLE outpost.%I PARTITION OF outpost.%I FOR VALUES FROM (%L) TO (%L) WITH (autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=1000, autovacuum_vacuum_insert_scale_factor=0.05)', child_name, parent_name, day, day + 1);
  EXECUTE format('ALTER TABLE outpost.%I DROP CONSTRAINT retention_exclude_day', default_name);
  RAISE NOTICE 'Delivery partition % created.', child_name;
EXCEPTION
  WHEN check_violation THEN
    -- A writer inserted this day between the unlocked probe and validation.
    RAISE NOTICE 'Delivery partition % deferred: default contains this day.', child_name;
  WHEN duplicate_table OR duplicate_object OR invalid_object_definition THEN
    RAISE WARNING 'Delivery partition % conflicts with existing DDL (SQLSTATE %); skipping this day.', child_name, SQLSTATE;
  WHEN lock_not_available OR query_canceled THEN
    RAISE WARNING 'Delivery partition % busy or over budget; retrying next sweep.', child_name;
END;
$function$;

CREATE FUNCTION pg_temp.expire_delivery_day(parent_name text, child_name text) RETURNS void
LANGUAGE plpgsql AS $function$
DECLARE bounds text[];
BEGIN
  PERFORM pg_temp.lock_soon(parent_name);
  -- Do not trust a name to authorize data deletion: inspect the attached
  -- partition's actual range while holding the parent lock.
  SELECT regexp_match(pg_get_expr(c.relpartbound, c.oid),
    $re$^FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)$$re$)
    INTO bounds
    FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid
    WHERE i.inhparent = format('outpost.%I', parent_name)::regclass
      AND c.relkind = 'r' AND c.oid = to_regclass(format('outpost.%I', child_name));
  IF bounds IS NULL OR bounds[2]::timestamptz >= now() - interval '14 days' THEN
    RETURN;
  END IF;
  EXECUTE format('LOCK TABLE ONLY outpost.%I IN ACCESS EXCLUSIVE MODE NOWAIT', child_name);
  EXECUTE format('LOCK TABLE ONLY outpost.%I IN ACCESS EXCLUSIVE MODE NOWAIT', parent_name || '_default');
  -- PG17 forbids DETACH CONCURRENTLY when a DEFAULT partition is attached.
  -- Atomic detach/drop leaves no orphan on crash. No CASCADE: dependencies
  -- must fail visibly, never be removed as a side effect of retention.
  EXECUTE format('ALTER TABLE outpost.%I DETACH PARTITION outpost.%I', parent_name, child_name);
  EXECUTE format('DROP TABLE outpost.%I', child_name);
  RAISE NOTICE 'Delivery partition % dropped.', child_name;
EXCEPTION
  WHEN dependent_objects_still_exist THEN
    RAISE WARNING 'Delivery partition % retained: dependent objects prevent its drop.', child_name;
  WHEN lock_not_available OR query_canceled THEN
    RAISE WARNING 'Delivery partition % busy or over budget; retrying next sweep.', child_name;
END;
$function$;

-- The runtime and retention login must be the same owner. Ownership supplies
-- read/write access to each new child without granting anything to core roles.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid IN ('outpost.events'::regclass, 'outpost.attempts'::regclass)
      AND relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
    RAISE EXCEPTION 'Run delivery retention as the Outpost table owner';
  END IF;
END $$;

-- At most twenty old leaves per table per sweep, even after prolonged downtime.
-- Candidate selection also checks bounds so retained days cannot starve old ones.
SELECT format('SELECT pg_temp.expire_delivery_day(%L, %L)', parent_name, relname)
FROM (SELECT p.relname AS parent_name, c.relname,
    row_number() OVER (PARTITION BY p.oid ORDER BY c.relname) AS position
  FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent
  JOIN pg_class c ON c.oid = i.inhrelid
  CROSS JOIN LATERAL regexp_match(pg_get_expr(c.relpartbound, c.oid),
    $re$^FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)$$re$) AS parsed(bounds)
  WHERE p.oid IN ('outpost.events'::regclass, 'outpost.attempts'::regclass)
    AND c.relnamespace = p.relnamespace AND c.relkind = 'r'
    AND c.relname ~ ('^' || p.relname || '_p[0-9]{8}$')
    AND bounds[2]::timestamptz < now() - interval '14 days'
) expired WHERE position <= 20
\gexec

SELECT format('SELECT pg_temp.ensure_delivery_day(%L, %L::date)', parent_name, current_date + offset_days)
FROM (VALUES ('attempts'), ('events')) parents(parent_name)
CROSS JOIN generate_series(-14, 3) offset_days
ORDER BY parent_name, offset_days DESC
\gexec

SELECT pg_advisory_unlock(684693, 14);
\else
\echo Delivery partition maintenance already running; retrying next sweep.
\endif
