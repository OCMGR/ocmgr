CREATE TABLE "ops"."outbound_publications_backfill" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"last_created_at" timestamp with time zone,
	"last_id" uuid,
	"rows_scanned" bigint DEFAULT 0 NOT NULL,
	"rows_copied" bigint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_batch_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_logged_at" timestamp with time zone,
	"busy_count" integer DEFAULT 0 NOT NULL,
	"busy_since" timestamp with time zone,
	"deferred_until" timestamp with time zone,
	"deferrals" integer DEFAULT 0 NOT NULL,
	"page_size" integer DEFAULT 1000 NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "outbound_publications" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"id" uuid NOT NULL,
	"topic" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"publish_job_id" uuid,
	"publish_claimed_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"unpublished_at" timestamp with time zone,
	"publish_stopped_at" timestamp with time zone,
	"last_error" text,
	"delivery_body_changed" boolean,
	"status" text GENERATED ALWAYS AS (case
    when published_at is not null then 'published'
    when unpublished_at is not null then 'unpublished'
    when last_error is not null and attempts > 0 then 'failed'
    else 'pending' end) STORED,
	CONSTRAINT "outbound_publications_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "outbound_publications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbound_publications" ADD CONSTRAINT "outbound_publications_workspace_id_id_outbound_events_workspace_id_id_fk" FOREIGN KEY ("workspace_id","id") REFERENCES "public"."outbound_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbound_publications_pending_idx" ON "outbound_publications" USING btree ("workspace_id","created_at") WHERE published_at is null and unpublished_at is null;--> statement-breakpoint
CREATE INDEX "outbound_publications_unpublished_idx" ON "outbound_publications" USING btree ("workspace_id") WHERE published_at is null and unpublished_at is not null;--> statement-breakpoint
CREATE INDEX "outbound_publications_claimable_idx" ON "outbound_publications" USING btree ("workspace_id","created_at","id") WHERE published_at is null and unpublished_at is null and publish_stopped_at is null
      and publish_job_id is null and attempts < 9
      and (attempts = 0 or publish_claimed_at is not null);--> statement-breakpoint
CREATE INDEX "outbound_publications_publish_owner_idx" ON "outbound_publications" USING btree ("workspace_id","publish_job_id","id") WHERE publish_job_id is not null and published_at is null
      and unpublished_at is null and publish_stopped_at is null;--> statement-breakpoint
CREATE VIEW "public"."outbound_event_read" WITH (security_invoker = true) AS (select "outbound_events"."id", "outbound_events"."workspace_id", "outbound_events"."topic", "outbound_events"."actor_type", "outbound_events"."actor_client", "outbound_events"."actor_id", "outbound_events"."payload", "outbound_events"."organisation_subject_member_id", "outbound_publications"."delivery_body_changed", "outbound_events"."creation_identity_id", "outbound_events"."activity_id", "outbound_events"."redacted_at", "outbound_events"."occurred_at", "outbound_publications"."published_at", "outbound_publications"."attempts", "outbound_publications"."publish_stopped_at", "outbound_publications"."publish_job_id", "outbound_publications"."publish_claimed_at", "outbound_publications"."unpublished_at", "outbound_publications"."status", "outbound_publications"."last_error", "outbound_events"."created_at", "outbound_events"."commit_id" from "outbound_events" inner join "outbound_publications" on ("outbound_publications"."workspace_id" = "outbound_events"."workspace_id" and "outbound_publications"."id" = "outbound_events"."id"));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbound_publications" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- One-release, forward-only compatibility: new publishers write narrow state;
-- legacy publishers still writing the body ledger are forwarded below. Nothing
-- writes narrow state back to the ledger. Keep the legacy body-marker triggers
-- and columns until a later contract release retires every old worker/job.
ALTER TABLE public.outbound_publications FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Fresh heap, before backfill. Claim/attempt/completion change index predicates
-- and cannot be HOT; spare space can still reduce new-page non-HOT updates.
-- Error/body-marker-only changes can be HOT. Measure benefit on the narrow heap.
ALTER TABLE public.outbound_publications SET (fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000,
  autovacuum_vacuum_insert_scale_factor = 0.05);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.outbound_publications TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON public.outbound_publications TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE (last_error, delivery_body_changed) ON public.outbound_publications TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT (workspace_id, id, created_at, published_at, unpublished_at, status,
  attempts, publish_stopped_at, publish_job_id, publish_claimed_at)
  ON public.outbound_publications TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY outbound_publication_sweep ON public.outbound_publications
  AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
GRANT SELECT ON public.outbound_event_read TO ocmgr_app, ocmgr_redactor;
--> statement-breakpoint
-- Keep outbound_first_delivery_body and outbound_changed_delivery_body on the
-- ledger for old workers and erasure. New publication writes only hit this one.
-- Never reset true evidence if an old claim restored a zero attempt count.
CREATE TRIGGER outbound_publication_first_body BEFORE UPDATE OF attempts, published_at
ON public.outbound_publications FOR EACH ROW
WHEN (OLD.delivery_body_changed IS NOT TRUE AND OLD.attempts = 0 AND OLD.published_at IS NULL
  AND (NEW.attempts > 0 OR NEW.published_at IS NOT NULL))
EXECUTE FUNCTION public.track_outbound_delivery_body('false');
--> statement-breakpoint
-- Invoker security, fixed search_path and tenant RLS. One INSERT with each body,
-- independent of the legacy UPDATE bridge. New events use pending defaults.
CREATE FUNCTION public.initialize_outbound_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.outbound_publications (workspace_id, id, topic, created_at, occurred_at)
  VALUES (NEW.workspace_id, NEW.id, NEW.topic, NEW.created_at, NEW.occurred_at);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbound_publication_insert AFTER INSERT ON public.outbound_events
FOR EACH ROW EXECUTE FUNCTION public.initialize_outbound_publication();
--> statement-breakpoint
-- Erasure changes the body, then only the authoritative publication evidence.
-- Publisher locks and the backfill take the same body-before-state order.
CREATE FUNCTION public.redact_outbound_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.outbound_publications SET last_error = NULL,
    delivery_body_changed = CASE
      WHEN OLD.payload IS DISTINCT FROM NEW.payload AND (attempts > 0 OR published_at IS NOT NULL)
      THEN true ELSE delivery_body_changed END
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbound_publication_redact AFTER UPDATE OF payload, redacted_at
ON public.outbound_events FOR EACH ROW
WHEN (OLD.payload IS DISTINCT FROM NEW.payload OR OLD.redacted_at IS DISTINCT FROM NEW.redacted_at)
EXECUTE FUNCTION public.redact_outbound_publication();
--> statement-breakpoint
-- Only an UPDATE explicitly naming a legacy state column reaches this bridge.
-- Invoker security: the old app role already has ledger UPDATE and narrow-table
-- SELECT/INSERT/UPDATE, with the same forced tenant RLS on both tables.
-- All narrow-table triggers either change NEW or update no ledger columns:
-- there is no reverse edge and no recursive trigger loop.
CREATE FUNCTION public.forward_legacy_outbound_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.outbound_publications AS p
    (workspace_id, id, topic, created_at, occurred_at, attempts, publish_job_id,
     publish_claimed_at, published_at, unpublished_at, publish_stopped_at,
     last_error, delivery_body_changed)
  VALUES
    (NEW.workspace_id, NEW.id, NEW.topic, NEW.created_at, NEW.occurred_at,
     NEW.attempts, NEW.publish_job_id, NEW.publish_claimed_at, NEW.published_at,
     NEW.unpublished_at, NEW.publish_stopped_at, NEW.last_error, NEW.delivery_body_changed)
  ON CONFLICT (workspace_id, id) DO UPDATE SET
    attempts = EXCLUDED.attempts,
    publish_job_id = EXCLUDED.publish_job_id,
    publish_claimed_at = EXCLUDED.publish_claimed_at,
    published_at = EXCLUDED.published_at,
    unpublished_at = EXCLUDED.unpublished_at,
    publish_stopped_at = EXCLUDED.publish_stopped_at,
    last_error = EXCLUDED.last_error,
    delivery_body_changed = CASE WHEN p.delivery_body_changed IS TRUE THEN true
      ELSE EXCLUDED.delivery_body_changed END;
  -- The narrow first-attempt BEFORE trigger may have set false on an UPSERT
  -- that introduced historical attempts. Restore legacy NULL (unknown) / true
  -- evidence; never clear a true marker already recorded by narrow erasure.
  -- This marker-only UPDATE fires neither the first-attempt nor legacy bridge.
  UPDATE public.outbound_publications SET delivery_body_changed = NEW.delivery_body_changed
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id
    AND delivery_body_changed IS NOT TRUE
    AND delivery_body_changed IS DISTINCT FROM NEW.delivery_body_changed;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbound_publication_legacy_update
AFTER UPDATE OF attempts, publish_job_id, publish_claimed_at, published_at,
  unpublished_at, publish_stopped_at, last_error ON public.outbound_events
FOR EACH ROW EXECUTE FUNCTION public.forward_legacy_outbound_publication();
--> statement-breakpoint
-- Operational progress, not tenant content. Only the fixed maintenance function
-- writes it. App reads expose this workspace's progress through existing ops.
GRANT SELECT ON ops.outbound_publications_backfill TO ocmgr_app, ocmgr_sweeper;
--> statement-breakpoint
-- Sweeper may invoke a bounded owner operation, not UPDATE the event ledger or
-- invent publication state. The owner remains subject to FORCE RLS; the fixed
-- workspace setting and explicit predicates apply to every tenant read/write.
CREATE FUNCTION ops.copy_outbound_publications_batch(ws uuid, batch_size integer DEFAULT 1000)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  progress ops.outbound_publications_backfill%ROWTYPE;
  page record;
  began timestamptz := clock_timestamp();
  finished timestamptz;
  resume_at timestamptz;
  duration_ms double precision;
  pause_ms double precision;
  log_due boolean;
  page_rows integer;
BEGIN
  -- Also honours the last page's rest after a restart or workspace change.
  SELECT max(next_batch_at) INTO resume_at FROM ops.outbound_publications_backfill;
  IF resume_at > began THEN
    RETURN jsonb_build_object('kind', 'wait', 'waitMs',
      ceil(extract(epoch FROM resume_at - began) * 1000));
  END IF;
  PERFORM set_config('app.workspace_id', ws::text, true);
  IF NOT EXISTS (SELECT FROM public.workspaces WHERE id = ws) THEN
    RAISE EXCEPTION 'Publication backfill workspace does not exist';
  END IF;
  INSERT INTO ops.outbound_publications_backfill (workspace_id) VALUES (ws)
    ON CONFLICT (workspace_id) DO NOTHING;
  SELECT * INTO STRICT progress FROM ops.outbound_publications_backfill
    WHERE workspace_id = ws FOR UPDATE;
  IF progress.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('kind', 'complete');
  END IF;
  -- The stored size survives deferrals, restarts and successor jobs.
  page_rows := least(greatest(batch_size, 1), 1000, progress.page_size);

  -- One range scan, including the first page; no OR-null branch or second heap
  -- read. The same materialized page feeds INSERT and the durable cursor.
  -- Legacy state upserts alone need no row lock, but payload-only erasure does:
  -- it updates the body marker without naming a legacy state column, and its
  -- narrow UPDATE cannot repair a not-yet-inserted publication. Lock body before
  -- state, as both erasure and legacy writers do. Never SKIP LOCKED: that would
  -- advance the cursor beyond an uncopied row. NOWAIT: publishers and erasure
  -- lock in other row orders, so the copy must never wait while holding earlier
  -- rows of its page. A busy row fails the whole page (55P03); the busy note
  -- halves page_size, never skipping a row or advancing the cursor.
  WITH batch AS MATERIALIZED (
    SELECT workspace_id, id, topic, created_at, occurred_at, attempts,
      publish_job_id, publish_claimed_at, published_at, unpublished_at,
      publish_stopped_at, last_error, delivery_body_changed
    FROM public.outbound_events
    WHERE workspace_id = ws
      AND (created_at, id) > (coalesce(progress.last_created_at, '-infinity'::timestamptz),
        coalesce(progress.last_id, '00000000-0000-0000-0000-000000000000'::uuid))
    ORDER BY created_at, id LIMIT page_rows FOR UPDATE NOWAIT
  ), ins AS (
    INSERT INTO public.outbound_publications (workspace_id, id, topic, created_at,
      occurred_at, attempts, publish_job_id, publish_claimed_at, published_at,
      unpublished_at, publish_stopped_at, last_error, delivery_body_changed)
    SELECT workspace_id, id, topic, created_at, occurred_at, attempts, publish_job_id,
      publish_claimed_at, published_at, unpublished_at, publish_stopped_at, last_error,
      delivery_body_changed FROM batch ORDER BY created_at, id
    ON CONFLICT (workspace_id, id) DO NOTHING
    RETURNING id
  )
  SELECT (SELECT count(*) FROM batch) AS scanned, (SELECT count(*) FROM ins) AS copied,
    (SELECT created_at FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_at,
    (SELECT id FROM batch ORDER BY created_at DESC, id DESC LIMIT 1) AS last_id
  INTO page;

  finished := clock_timestamp();
  duration_ms := extract(epoch FROM finished - began) * 1000;
  pause_ms := greatest(200, duration_ms * CASE WHEN duration_ms > 1000 THEN 5 ELSE 2 END);
  log_due := progress.last_logged_at IS NULL OR
    finished - progress.last_logged_at >= interval '30 seconds' OR page.scanned = 0;
  UPDATE ops.outbound_publications_backfill SET
    last_created_at = coalesce(page.last_at, last_created_at),
    last_id = coalesce(page.last_id, last_id),
    rows_scanned = rows_scanned + page.scanned,
    rows_copied = rows_copied + page.copied,
    updated_at = finished,
    next_batch_at = finished + pause_ms * interval '1 millisecond',
    last_logged_at = CASE WHEN log_due THEN finished ELSE last_logged_at END,
    busy_count = 0, busy_since = NULL, deferred_until = NULL, deferrals = 0,
    page_size = least(1000, page_rows * 2),
    completed_at = CASE WHEN page.scanned = 0 THEN finished ELSE NULL END
  WHERE workspace_id = ws
  RETURNING * INTO progress;
  RETURN jsonb_build_object('kind', 'batch', 'workspaceId', ws,
    'scanned', page.scanned, 'copied', page.copied,
    'rowsScanned', progress.rows_scanned, 'rowsCopied', progress.rows_copied,
    'lastCreatedAt', progress.last_created_at::text, 'lastId', progress.last_id,
    'completed', progress.completed_at IS NOT NULL, 'logDue', log_due,
    'pageRows', page_rows,
    'rowsPerSecond', progress.rows_copied /
      greatest(0.001, extract(epoch FROM finished - progress.started_at)),
    'waitMs', ceil(pause_ms));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ops.copy_outbound_publications_batch(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ops.copy_outbound_publications_batch(uuid, integer) TO ocmgr_sweeper;
--> statement-breakpoint
-- A busy page rolls back everything, so its contention is recorded here, in the
-- job's next transaction. Each busy page halves the stored page size, down to
-- 50 rows. Once a 50-row page is busy, the workspace waits (10 s, doubling per
-- busy floor page to 5 min) and moves behind the others, so one hot workspace
-- cannot starve the walk. Its small size is kept for the retry. A copied page
-- clears the streak and doubles the size. The cursor never moves here.
CREATE FUNCTION ops.note_outbound_publications_busy(ws uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  progress ops.outbound_publications_backfill%ROWTYPE;
  noted timestamptz := clock_timestamp();
  floor_busy boolean;
  warn boolean;
BEGIN
  PERFORM set_config('app.workspace_id', ws::text, true);
  IF NOT EXISTS (SELECT FROM public.workspaces WHERE id = ws) THEN
    RAISE EXCEPTION 'Publication backfill workspace does not exist';
  END IF;
  INSERT INTO ops.outbound_publications_backfill (workspace_id) VALUES (ws)
    ON CONFLICT (workspace_id) DO NOTHING;
  SELECT * INTO STRICT progress FROM ops.outbound_publications_backfill
    WHERE workspace_id = ws FOR UPDATE;
  IF progress.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('busyCount', 0, 'deferred', false, 'warn', false);
  END IF;
  -- The page that failed used page_size (the job never asks for more).
  floor_busy := progress.page_size <= 50;
  -- Deferrals are at least 10 s apart and double, so warning on each is bounded.
  warn := floor_busy;
  UPDATE ops.outbound_publications_backfill SET
    busy_count = busy_count + 1,
    busy_since = coalesce(busy_since, noted),
    updated_at = noted,
    page_size = greatest(50, page_size / 2),
    deferrals = deferrals + CASE WHEN floor_busy THEN 1 ELSE 0 END,
    deferred_until = CASE WHEN floor_busy THEN noted +
      least(300, 10 * power(2, least(deferrals, 5))) * interval '1 second'
      ELSE deferred_until END
  WHERE workspace_id = ws
  RETURNING * INTO progress;
  RETURN jsonb_build_object('busyCount', progress.busy_count,
    'pageSize', progress.page_size,
    'busySince', progress.busy_since::text,
    'deferred', progress.deferred_until IS NOT NULL AND progress.deferred_until > noted,
    'deferredUntil', progress.deferred_until::text,
    'lastCreatedAt', progress.last_created_at::text, 'lastId', progress.last_id,
    'warn', warn);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ops.note_outbound_publications_busy(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ops.note_outbound_publications_busy(uuid) TO ocmgr_sweeper;
