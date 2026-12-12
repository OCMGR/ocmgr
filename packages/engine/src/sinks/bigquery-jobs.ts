import { randomUUID } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import type { BigQueryFence, BigQueryPendingJob, SinkOutcome } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { deterministicId, WAREHOUSE_TABLE_LOCK_CLASS } from './shared.js';

interface TableState {
  protocol?: number;
  owner?: string;
  until?: number;
  claimUntil?: number;
  job?: BigQueryPendingJob;
  legacy?: boolean;
  legacyUntil?: number;
}
const tableBusy = (): SinkOutcome => ({
  status: 'retry',
  paced: true,
  seconds: 10,
  reason: 'BigQuery table has an active write',
});

// Workers using the legacy protocol check only 'until'. Keep them out while
// a remote job is unresolved, even after the shorter local lease expires.
const REMOTE_JOB_HOLD = Date.UTC(9999, 0, 1);

export async function executeBigQueryTable(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
  table: string,
  claims: { id: string; claim?: { attempt: number; until: string } }[],
  credentialsFor: BigQueryFence['credentialsFor'],
  run: (fence: BigQueryFence) => Promise<SinkOutcome>,
): Promise<SinkOutcome> {
  const key = `warehouse:bigquery:${deterministicId(table)}`;
  const owner = randomUUID();
  const scoped = (id: string) =>
    and(eq(schema.pieceStore.connectionId, id), eq(schema.pieceStore.key, key));
  const admitted = sql`(select count(*) from sink_deliveries d join
      jsonb_to_recordset(${JSON.stringify(claims.map((r) => ({ id: r.id, attempt: r.claim?.attempt, deadline: r.claim?.until })))}::jsonb)
      as c(id uuid, attempt integer, deadline timestamptz)
      on d.id=c.id and d.attempts=c.attempt and d.leased_until=c.deadline
      where d.status='pending' and d.leased_until>clock_timestamp()) = ${claims.length} and ${claims.length}>0`;
  const claim = await db.tenant(workspaceId, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${WAREHOUSE_TABLE_LOCK_CLASS}, hashtext(${key}))`,
    );
    if (!(await tx.execute(sql`select 1 where ${admitted}`)).rows.length) return;
    const rows = await tx
      .select()
      .from(schema.pieceStore)
      .where(eq(schema.pieceStore.key, key))
      .for('update');
    const states = rows.map((r) => ({ id: r.connectionId, state: (r.value ?? {}) as TableState }));
    if (states.some(({ state }) => (state.claimUntil ?? state.until ?? 0) > Date.now())) return;
    const unfinished = states.find(({ state }) => state.job);
    const holder =
      unfinished?.id ??
      states.find(({ state }) => state.protocol === 2 && state.owner)?.id ??
      connectionId;
    const legacy = states
      .filter(({ state }) => state.protocol !== 2 || state.legacy)
      .map((r) => r.id);
    // The legacy lease contains no service-account identity. If credentials
    // could have changed since its first delivery, listing jobs as today's
    // principal only proves that principal's jobs have settled.
    let legacyUntil = states.reduce((end, { state }) => Math.max(end, state.legacyUntil ?? 0), 0);
    if (legacy.length && !legacyUntil) {
      const [hold] = (
        await tx.execute<{ until: string | null }>(sql`
        select max(least(c.updated_at,d.updated_at) + interval '8 days')::text as until
        from connections c join sinks s on s.connection_id=c.id join sink_deliveries d on d.sink_id=s.id
        where c.id = any(${sql.param(legacy)}::uuid[]) and d.created_at <= c.updated_at
          and least(c.updated_at,d.updated_at) > clock_timestamp() - interval '8 days'
          and (
            d.attempts > 1 or (d.status <> 'sent' and d.attempts > 0
              and d.id <> all(${sql.param(claims.map((r) => r.id))}::uuid[]))
            or d.last_error in ('BigQuery query is still running', 'BigQuery service unavailable',
              'BigQuery transport or configuration failed; check identifiers, credentials and location')
            or (d.last_error like 'superseded by %' and d.analytics_event is not null)
            or d.id::text in (select a.subjects->>'deliveryId' from audit_events a
              where a.action='sink.delivery_requeued' and a.after->'attempts' > '0'::jsonb)
          )

      `)
      ).rows;
      if (hold?.until) legacyUntil = Date.parse(hold.until);
    }
    const state: TableState = {
      protocol: 2,
      owner,
      until: REMOTE_JOB_HOLD,
      claimUntil: Date.now() + 60000,
      ...(unfinished?.state.job ? { job: unfinished.state.job } : {}),
      ...(legacy.includes(holder) ? { legacy: true } : {}),
      ...(legacyUntil ? { legacyUntil } : {}),
    };
    await tx
      .insert(schema.pieceStore)
      .values({ connectionId: holder, key, value: state })
      .onConflictDoUpdate({
        target: [
          schema.pieceStore.workspaceId,
          schema.pieceStore.connectionId,
          schema.pieceStore.key,
        ],
        set: { value: state },
      });
    return { holder, legacy, state };
  });
  if (!claim) return tableBusy();
  const { holder, state, legacy } = claim;
  const owned = and(scoped(holder), sql`value->>'owner' = ${owner}`);
  async function save(next: TableState) {
    const changed = await db.tenant(workspaceId, (tx) =>
      tx
        .update(schema.pieceStore)
        .set({ value: next })
        .where(owned)
        .returning({ key: schema.pieceStore.key }),
    );
    if (!changed.length) throw new Error('BigQuery table claim expired');
    Object.assign(state, next);
  }
  try {
    if ((state.legacyUntil ?? 0) > Date.now())
      return {
        status: 'retry',
        paced: true,
        seconds: 3600,
        reason: 'Waiting for BigQuery jobs submitted with previous credentials to expire',
      };
    return await run({
      previous: state.job,
      legacy,
      credentialsFor,
      checkedLegacy: async (id) => {
        if (id === holder) {
          await save({ ...state, legacy: false });
          return;
        }
        await db.tenant(workspaceId, async (tx) => {
          const [lock] = await tx
            .select({ key: schema.pieceStore.key })
            .from(schema.pieceStore)
            .where(owned)
            .for('update');
          if (!lock) throw new Error('BigQuery table claim expired');
          await tx
            .update(schema.pieceStore)
            .set({ value: { protocol: 2 } })
            .where(scoped(id));
        });
      },
      reserve: async (job) => {
        const next = { ...state, job };
        const rows = await db.tenant(workspaceId, (tx) =>
          tx
            .update(schema.pieceStore)
            .set({ value: next })
            .where(and(owned, admitted))
            .returning({ key: schema.pieceStore.key }),
        );
        if (!rows.length) throw new Error('BigQuery delivery lease expired before submission');
        Object.assign(state, next);
      },
      settle: async () => {
        const next = { ...state };
        delete next.job;
        await save(next);
        delete state.job;
      },
    });
  } finally {
    // Read the committed value: a reservation can commit even if its client
    // never receives the acknowledgement. A stale claimant cannot release it.
    await db.tenant(workspaceId, (tx) =>
      tx
        .update(schema.pieceStore)
        .set({
          value: sql`(value - 'owner') || jsonb_build_object('claimUntil', 0, 'until',
        case when value ? 'job' or value->>'legacy' = 'true' or (value->>'legacyUntil')::bigint > extract(epoch from clock_timestamp()) * 1000 then ${REMOTE_JOB_HOLD}::bigint else 0 end)`,
        })
        .where(owned),
    );
  }
}
