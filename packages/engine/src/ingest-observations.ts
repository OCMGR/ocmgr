/** Stored evidence needed to deduplicate this page, rather than its entire history. */
import { MULTI_VALUED_FIELDS, type ObservationField } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

export interface IncomingObservation {
  identityId: string;
  field: ObservationField;
  value: string;
  verified: boolean;
  observedAt: string;
}

export async function observationDedupeState(
  tx: TenantTx,
  incoming: IncomingObservation[],
  crm: boolean,
) {
  const tick = crm ? sql`interval '1 microsecond'` : sql`interval '1 millisecond'`;
  const result: (IncomingObservation & {
    latestValue: string | null;
    latestVerified: boolean | null;
    seen: boolean;
  })[] = [];
  // Multi-valued fields compare every stored value regardless of time. Keep
  // one history read per identity slice: per-incoming-value probes amplify a
  // person with many addresses, and none of this path needs latest state.
  const multi = incoming.filter((f) => MULTI_VALUED_FIELDS.has(f.field));
  const key = (f: Pick<IncomingObservation, 'identityId' | 'field' | 'value' | 'verified'>) =>
    JSON.stringify([f.identityId, f.field, f.value, f.verified]);
  const present = new Set<string>();
  const fields = [...new Set(multi.map((f) => f.field))];
  for (const ids of chunk([...new Set(multi.map((f) => f.identityId))])) {
    const rows = await tx
      .select({
        identityId: schema.observations.identityId,
        field: schema.observations.field,
        value: schema.observations.value,
        verified: schema.observations.verified,
      })
      .from(schema.observations)
      .where(
        and(
          inArray(schema.observations.identityId, ids),
          inArray(schema.observations.field, fields),
          isNotNull(schema.observations.value),
        ),
      );
    for (const row of rows) if (row.value !== null) present.add(key({ ...row, value: row.value }));
  }
  for (const f of multi)
    result.push({ ...f, latestValue: null, latestVerified: null, seen: present.has(key(f)) });
  // The replay window's upper bound is computed in `incoming`, before it meets
  // `observations`: `timestamptz + interval` is not leakproof, so under row
  // level security a bound spelled inline is a filter rather than an index
  // condition, and a replay of the oldest value then reads the whole history.
  for (const batch of chunk(incoming.filter((f) => !MULTI_VALUED_FIELDS.has(f.field)))) {
    const rows = await tx.execute<{
      n: number;
      latest_value: string | null;
      latest_verified: boolean | null;
      seen: boolean;
    }>(sql`/* ingest observation dedupe state */
      with incoming as materialized (
        select (p.ordinality-1)::int n,${tx.workspaceId}::uuid workspace_id,p.*,
          p.observed_at+${tick} observed_before
        from unnest(${sql.param(batch.map((f) => f.identityId))}::uuid[],
          ${sql.param(batch.map((f) => f.field))}::observation_field[],
          ${sql.param(batch.map((f) => f.value))}::text[],
          ${sql.param(batch.map((f) => f.verified))}::boolean[],
          ${sql.param(batch.map((f) => f.observedAt))}::timestamptz[])
          with ordinality p(identity_id,field,value,verified,observed_at,ordinality)
      ), scopes as (
        select distinct workspace_id,identity_id,field from incoming
      ), latest as materialized (
        select s.identity_id,s.field,o.value,o.verified from scopes s
        join lateral (
          select value,verified from observations o
          where o.workspace_id=s.workspace_id and o.identity_id=s.identity_id
            and o.field=s.field and o.value is not null
          order by o.observed_at desc nulls last,o.created_at desc nulls last limit 1
        ) o on true
      )
      select p.n,l.value latest_value,l.verified latest_verified,
        exists(select 1 from observations o
          where o.workspace_id=p.workspace_id and o.identity_id=p.identity_id
            and o.field=p.field and o.value=p.value and o.verified=p.verified
            and o.observed_at>=p.observed_at
            and o.observed_at<p.observed_before) seen
      from incoming p left join latest l on l.identity_id=p.identity_id and l.field=p.field`);
    for (const row of rows.rows) {
      const fragment = batch[row.n];
      if (!fragment) throw new Error('observation dedupe returned an unknown fragment');
      result.push({
        ...fragment,
        latestValue: row.latest_value,
        latestVerified: row.latest_verified,
        seen: row.seen,
      });
    }
  }
  return result;
}
