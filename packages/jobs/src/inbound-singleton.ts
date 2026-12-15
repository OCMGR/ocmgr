import type { PgBoss, SendOptions } from 'pg-boss';

export const isInboundQueue = (name: string) =>
  name === 'ingest.inbound' || name === 'piece.inbound';

const queues = "name IN ('ingest.inbound', 'piece.inbound')";

/** Check native receipt keys once per candidate chunk; single sends check once.
 * Both inbound definitions use short and callers supply nonempty receipt IDs.
 * Skip id-only admission only when a created copy exists. Short's job_i1
 * enforces one created copy per receipt per queue, but does not index retries.
 * A notification or sweep can add that created copy beside a retry from a real
 * pg-boss failure: normally one queued copy, two with one such retry. Repeated
 * real failures can leave more retries; short does not cap their count.
 * Old suffix keys do not match this lookup and drain without a rewrite.
 */
export async function queuedInboundIds(
  boss: PgBoss,
  schema: string,
  ids: readonly string[],
  db = boss.getDb(),
): Promise<Set<string>> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
  if (!ids.length) return new Set();
  // Created rows: the exact predicate and key expression of short's job_i1,
  // so the planner can probe that unique index. Do not check retries here:
  // short permits a created successor alongside retries from real failures.
  // Callers only test Set membership, so SQL need not sort/deduplicate results.
  const { rows } = await db.executeSql(
    `SELECT COALESCE(singleton_key, '') AS id FROM ${schema}.job
       WHERE ${queues} AND state = 'created' AND policy = 'short'
         AND COALESCE(singleton_key, '') = ANY($1::text[])`,
    [ids],
  );
  return new Set(rows.map((row: { id: string }) => row.id));
}

/** Recovery needs no successor while a receipt still has any live job. Keep
 * this separate from ordinary admission: active handlers must be able to send
 * their own successors and cross-queue handoffs before they complete.
 * Each UNION branch matches an existing partial index: short's job_i1,
 * ocmgr_inbound_retry_idx (0313), and ocmgr_job_active_idx (0330). The active
 * branch filters only running jobs, including those without a group.
 */
export async function liveInboundIds(
  boss: PgBoss,
  schema: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
  if (!ids.length) return new Set();
  const { rows } = await boss.getDb().executeSql(
    `SELECT COALESCE(singleton_key, '') AS id FROM ${schema}.job
       WHERE ${queues} AND state = 'created' AND policy = 'short'
         AND COALESCE(singleton_key, '') = ANY($1::text[])
     UNION ALL
     SELECT singleton_key AS id FROM ${schema}.job
       WHERE ${queues} AND state = 'retry' AND data->>'id' = ANY($1::text[])
         AND singleton_key = data->>'id'
     UNION ALL
     SELECT singleton_key AS id FROM ${schema}.job
       WHERE ${queues} AND state = 'active' AND singleton_key = ANY($1::text[])`,
    [ids],
  );
  return new Set(rows.map((row: { id: string }) => row.id));
}

export function inboundReceipt(payload: object): {
  id?: string;
  busyDeferrals?: number;
  capDeferrals?: number;
  fenceDeferrals?: number;
} {
  return payload;
}

export function isInboundDeferral(payload: object): boolean {
  const p = inboundReceipt(payload);
  return (
    p.busyDeferrals !== undefined || p.capDeferrals !== undefined || p.fenceDeferrals !== undefined
  );
}

/** A sweep may win the pending slot while a handler is still running. Promote
 * that copy's counters/deadline instead of throwing away the handler's progress.
 * Receipt/sweep sends still use native ON CONFLICT DO NOTHING and cannot reset
 * a deferred payload. Preserve an existing group; a recovery send without a
 * hint can win the slot, so fill its missing group from the deferring worker.
 * Priority, trace and all other job fields stay with the queued copy.
 */
export async function sendInbound(
  boss: PgBoss,
  schema: string,
  name: string,
  payload: object,
  options: SendOptions,
): Promise<string | null> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
  const p = inboundReceipt(payload);
  const db = options.db ?? boss.getDb();
  if (!isInboundDeferral(payload)) {
    if (p.id && (await queuedInboundIds(boss, schema, [p.id], db)).has(p.id)) return null;
    return boss.send(name, payload, options);
  }
  for (;;) {
    // Check before send as well: short's created slot excludes retry rows.
    // Raise every queued copy if real pg-boss failures raced admission.
    // Keep both branches in one UPDATE/snapshot. Created uses short's job_i1;
    // retry uses our partial receipt index. The JSON id remains a guard even
    // on the native receipt key. Do not add NOT blocked: promotion includes it.
    const { rows } = await db.executeSql(
      `UPDATE ${schema}.job SET
         data = data || jsonb_strip_nulls(jsonb_build_object(
           'busyDeferrals', greatest((data->>'busyDeferrals')::numeric, $3::numeric),
           'capDeferrals', greatest((data->>'capDeferrals')::numeric, $4::numeric),
           'fenceDeferrals', greatest((data->>'fenceDeferrals')::numeric, $8::numeric))),
         start_after = greatest(start_after, schedule.deadline),
         keep_until = greatest(keep_until, schedule.deadline + (keep_until - start_after)),
         group_id = coalesce(group_id, $6::text),
         group_tier = CASE WHEN group_id IS NULL THEN coalesce($7::text, group_tier)
           ELSE group_tier END
       FROM (SELECT CASE
         WHEN right($5::text, 1) = 'Z' OR $5::text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
           THEN $5::timestamptz ELSE now() + $5::interval END AS deadline) schedule
       WHERE ${queues} AND name = $1 AND data->>'id' = $2
         AND ((state = 'created' AND policy = 'short' AND COALESCE(singleton_key, '') = $2)
           OR state = 'retry')
       RETURNING id`,
      [
        name,
        p.id,
        p.busyDeferrals ?? null,
        p.capDeferrals ?? null,
        startAfterValue(options.startAfter),
        options.group?.id ?? null,
        options.group?.tier ?? null,
        p.fenceDeferrals ?? null,
      ],
    );
    if (rows.length) return null;
    const id = await boss.send(name, payload, options);
    if (id !== null) return id;
    // Explicit job IDs or throttle slots can conflict outside the pending set.
    // Those callers retain native rejection rather than spinning on a fixed key.
    if (options.id || options.singletonSeconds) return null;
    // The conflicting copy was fetched/completed between send and promotion.
    // Try its newly free slot; do not resend after any ambiguous DB error.
  }
}

/** Match 12.30's send normalization: relative seconds/intervals use DB time,
 * and ISO dates without a zone are UTC, independent of the host timezone. */
function startAfterValue(value: SendOptions['startAfter']): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'string') return String(value && value > 0 ? value : 0);
  if (
    /^\d{4}-\d{2}-\d{2}/.test(value) &&
    /^(?:[T ]\d{2}(?::\d{2}(?::\d{2}(?:[.,]\d+)?)?)?)?$/.test(value.slice(10))
  )
    return `${value}Z`;
  return value;
}
