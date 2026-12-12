import type { TenantDb, Tx } from '@ocmgr/db';
import { SINK_KINDS } from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';

// Always installed inside the same checked-out transaction as the read.
export async function guardTelemetryQuery(tx: Tx) {
  await tx.execute(sql`set local statement_timeout = '2s'`);
}

// Every dimension is bounded. At a cap, counts are lower bounds and the sampler is partial.
export const BACKLOG_ROW_CAP = 50_000;
export const BACKLOG_SCOPE_CAP = 1000;

/** Loose index walk, as in events.sweep, but includes stopped/owned pending rows.
 * History deliberately marked unpublished is not work awaiting publication. */
export const OUTBOUND_BACKLOG_SQL = sql`
  with recursive scopes(workspace_id, n) as (
    (select workspace_id, 1 from outbound_publications
      where published_at is null and unpublished_at is null
      order by workspace_id limit 1)
    union all
    select next.workspace_id, previous.n + 1 from scopes previous
    cross join lateral (
      select workspace_id from outbound_publications
      where published_at is null and unpublished_at is null
        and workspace_id > previous.workspace_id
      order by workspace_id limit 1
    ) next where previous.n < ${BACKLOG_SCOPE_CAP + 1}
  )
  select count(*)::int as workspaces,
    coalesce(sum(p.pending), 0)::float8 as pending,
    coalesce(max(p.oldest), 0)::float8 as oldest,
    coalesce(bool_or(p.pending >= ${BACKLOG_ROW_CAP}), false) as capped
  from scopes cross join lateral (
    select count(*)::int as pending,
      extract(epoch from now() - min(created_at))::float8 as oldest
    from (select created_at from outbound_publications
      where workspace_id = scopes.workspace_id
        and published_at is null and unpublished_at is null
      order by created_at limit ${BACKLOG_ROW_CAP}) tail
  ) p`;

/** Sink catalogue is small; delivery history is never walked. Each lateral
 * seek uses sink_deliveries_sink_status_created_idx, including archived sinks. */
export function sinkBacklogSql(workspaceId: string, scopes = BACKLOG_SCOPE_CAP) {
  return sql`select s.kind, p.pending, p.oldest from
    (select id, kind from sinks where workspace_id = ${workspaceId}::uuid
      order by id limit ${scopes + 1}) s
    cross join lateral (
      select count(*)::int as pending,
        extract(epoch from now() - min(created_at))::float8 as oldest
      from (select created_at from sink_deliveries
        where workspace_id = ${workspaceId}::uuid and sink_id = s.id and status = 'pending'
        order by created_at limit ${BACKLOG_ROW_CAP}) tail
    ) p`;
}
export async function sinkBacklog(db: TenantDb, stopped: () => boolean = () => false) {
  const catalog = await db.sweeper(async (tx) => {
    await guardTelemetryQuery(tx);
    return tx.execute<{ id: string }>(
      sql`select workspace_id as id from sinks
        order by workspace_id, id limit ${BACKLOG_SCOPE_CAP + 1}`,
    );
  });
  const values = new Map<string, { pending: number; oldest: number }>(
    SINK_KINDS.map((kind) => [kind, { pending: 0, oldest: 0 }]),
  );
  // The sweeper can see sink IDs across tenants. Count delivery rows only
  // through the tenant handle, and spend the scope budget on actual sinks.
  const workspaces = new Set(catalog.rows.slice(0, BACKLOG_SCOPE_CAP).map((row) => row.id));
  let partial = catalog.rows.length > BACKLOG_SCOPE_CAP;
  let remaining = BACKLOG_SCOPE_CAP;
  for (const id of workspaces) {
    if (stopped() || remaining === 0) {
      partial = true;
      break;
    }
    const result = await db.tenant(id, async (tx) => {
      await guardTelemetryQuery(tx);
      return tx.execute<{ kind: string; pending: number; oldest: number | null }>(
        sinkBacklogSql(id, remaining),
      );
    });
    partial ||= result.rows.length > remaining;
    const selected = result.rows.slice(0, remaining);
    remaining -= selected.length;
    for (const row of selected) {
      const value = values.get(row.kind);
      if (!value) {
        partial = true;
        continue;
      }
      value.pending += Number(row.pending);
      value.oldest = Math.max(value.oldest, Number(row.oldest ?? 0));
      partial ||= Number(row.pending) >= BACKLOG_ROW_CAP;
    }
  }
  return { values, partial };
}
