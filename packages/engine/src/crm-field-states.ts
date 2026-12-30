/**
 * Explicit CRM clears as current evidence (ADR 0045).
 *
 * A confirmed clear stops one source identity's earlier values for one field
 * contributing to current views. Observations stay append-only and matcher
 * evidence does not move; `crm_field_states` is a projection of what provider
 * reads said, opt-in per connection, and every reader goes through the two
 * functions here so the golden record and organisation derivation cannot
 * disagree.
 */
import {
  advanceSourceField,
  CRM_CLEAR_MODE_KEY,
  CrmAssertion,
  compareInstants,
  compareSourceFieldReads,
  contactProfileFieldStates,
  microsecondBound,
  type ObservationField,
  preciseIsoTimestamp,
  type SourceFieldRecord,
  type SourceRetractions,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';

const { connections, crmClearRebuilds, crmFieldStates } = schema;

// Match observation storage. Rounding up can put a clear after the value
// that followed it, or move it into a different replay window.
export const crmTimestamp = (at: string) => sql`${microsecondBound(at, 'floor')}::timestamptz`;

// Older snapshots stored milliseconds, newer ones store microseconds. Compare
// the common precision first, then the remaining fraction from the validated
// UTC JSON. A missing source clock uses collection time, matching the
// mapper and newerSnapshot. Trim trailing zeros so equivalent spellings tie.
// Select by latestCrmMillisecond first to avoid reading JSON for old rows.
export const latestCrmMillisecond = sql`date_trunc('milliseconds', coalesce(a.source_updated_at, a.fetched_at)) desc`;
export const latestCrmOrder = sql`
  ${latestCrmMillisecond},
  rtrim(split_part(coalesce(a.data->>'sourceUpdatedAt', a.data->>'fetchedAt'), '.', 2), '0Z') collate "C" desc,
  date_trunc('milliseconds', a.fetched_at) desc,
  rtrim(split_part(a.data->>'fetchedAt', '.', 2), '0Z') collate "C" desc,
  a.id desc`;

export function crmClearsRetract(config: Readonly<Record<string, unknown>> | null): boolean {
  return config?.[CRM_CLEAR_MODE_KEY] === 'retract';
}

const OPTED_IN = sql`c.config->>${sql.raw(`'${CRM_CLEAR_MODE_KEY}'`)} = 'retract'`;

/**
 * Whether observation `o` is retracted: at or before its identity's latest
 * clear of that field, on a connection still opted in. `o` must have
 * `workspace_id`, `identity_id`, `field` and `observed_at`. The probe is the
 * table's primary key, and the table only holds fields actually cleared.
 */
export function observationRetractedSql(o: SQL): SQL {
  return sql`exists (select 1 from ${crmFieldStates} s
    join ${connections} c on c.workspace_id = s.workspace_id and c.id = s.connection_id
    where s.workspace_id = ${o}.workspace_id and s.identity_id = ${o}.identity_id
      and s.field = ${o}.field and ${o}.observed_at <= s.cleared_at and ${OPTED_IN})`;
}

/** The same test for the golden record, over one array of identity ids. */
export async function loadCrmRetractions(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<SourceRetractions> {
  const out = new Map<string, Map<ObservationField, string>>();
  if (identityIds.length === 0) return out;
  const { rows } = await tx.execute<{
    identity_id: string;
    field: ObservationField;
    cleared_at: string;
  }>(sql`
    select s.identity_id, s.field, s.cleared_at::text from ${crmFieldStates} s
    join ${connections} c on c.workspace_id = s.workspace_id and c.id = s.connection_id
    where s.workspace_id = ${tx.workspaceId}::uuid
      and s.identity_id = any(${sql.param([...identityIds])}::uuid[]) and ${OPTED_IN}`);
  for (const row of rows) {
    const fields = out.get(row.identity_id) ?? new Map<ObservationField, string>();
    fields.set(row.field, preciseIsoTimestamp(row.cleared_at));
    out.set(row.identity_id, fields);
  }
  return out;
}

/** One source identity's field, as the maps in this file and the ingest loop key it. */
export const crmFieldKey = (identityId: string, field: string): string =>
  JSON.stringify([identityId, field]);

async function storedRecords(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<Map<string, SourceFieldRecord>> {
  const rows = await tx.execute<{
    identity_id: string;
    field: string;
    state: 'VALUE' | 'CLEARED';
    cleared_at: string;
    source_updated_at: string | null;
    property_updated_at: string | null;
    fetched_at: string;
  }>(sql`
    select identity_id, field, state, cleared_at::text, source_updated_at::text, property_updated_at::text, fetched_at::text
    from ${crmFieldStates}
    where workspace_id = ${tx.workspaceId}::uuid
      and identity_id = any(${sql.param([...new Set(identityIds)])}::uuid[])`);
  const iso = (v: string | null) => (v === null ? null : preciseIsoTimestamp(v));
  return new Map(
    rows.rows.map((r) => [
      crmFieldKey(r.identity_id, r.field),
      {
        state: r.state,
        clearedAt: iso(r.cleared_at) as string,
        sourceUpdatedAt: iso(r.source_updated_at),
        propertyUpdatedAt: iso(r.property_updated_at),
        fetchedAt: iso(r.fetched_at) as string,
      },
    ]),
  );
}

/** One contact read being applied, beside the newest snapshot stored before it. */
export interface CrmFieldRead {
  identityId: string;
  read: CrmAssertion;
  stored: CrmAssertion | null;
}

export function newerSnapshot(a: CrmAssertion, b: CrmAssertion): boolean {
  return (
    compareSourceFieldReads({ ...a, propertyUpdatedAt: null }, { ...b, propertyUpdatedAt: null }) >
    0
  );
}

/** A snapshot as of its latest confirmation. That changes how the next read is
 * ordered, never the original fetch time shown in the snapshot history. */
export function confirmedSnapshot(data: CrmAssertion, confirmedAt: string | null): CrmAssertion {
  return confirmedAt === null ? data : { ...data, fetchedAt: confirmedAt };
}

/**
 * Settle each read's fields. A delayed read cannot decide anything: the newest
 * snapshot does, and it is reconsidered here because the delayed read's own
 * fragments may have just given a clear something to retract. Writes only what
 * changed, in one statement per page, under the caller's graph fence.
 */
export async function applyCrmFieldStates(
  tx: TenantTx,
  connectionId: string,
  reads: readonly CrmFieldRead[],
): Promise<void> {
  const settled = reads.map(({ identityId, read, stored }) => {
    const parsed = stored === null ? null : CrmAssertion.safeParse(stored);
    const newest = parsed?.success && newerSnapshot(parsed.data, read) ? parsed.data : read;
    return { identityId, newest, states: contactProfileFieldStates(newest) };
  });
  const records = await storedRecords(
    tx,
    settled.map((s) => s.identityId),
  );
  // Only a clear with no row yet needs to know whether it has anything to retract.
  const wanted = settled.flatMap(({ identityId, states }) =>
    [...states]
      .filter(([field, s]) => s.state === 'CLEARED' && !records.has(crmFieldKey(identityId, field)))
      .map(([field]) => ({ identityId, field })),
  );
  const evidence = new Set<string>();
  if (wanted.length) {
    const { rows } = await tx.execute<{ identity_id: string; field: string }>(sql`
      select w.identity_id, w.field from unnest(
        ${sql.param(wanted.map((w) => w.identityId))}::uuid[],
        ${sql.param(wanted.map((w) => w.field))}::observation_field[]
      ) w(identity_id, field)
      where exists (select 1 from observations o
        where o.workspace_id = ${tx.workspaceId}::uuid and o.identity_id = w.identity_id
          and o.field = w.field and o.value is not null)`);
    for (const row of rows) evidence.add(crmFieldKey(row.identity_id, row.field));
  }
  const writes: PgInsertValue<typeof crmFieldStates>[] = [];
  for (const { identityId, newest, states } of settled) {
    for (const [field, state] of states) {
      const k = crmFieldKey(identityId, field);
      const next = advanceSourceField(
        records.get(k),
        {
          state: state.state,
          sourceUpdatedAt: newest.sourceUpdatedAt,
          propertyUpdatedAt: state.propertyUpdatedAt,
          fetchedAt: newest.fetchedAt,
        },
        evidence.has(k),
      );
      if (next === null) continue;
      const when = (at: string | null) => (at === null ? null : crmTimestamp(at));
      writes.push({
        connectionId,
        identityId,
        field,
        state: next.state,
        clearedAt: crmTimestamp(next.clearedAt),
        sourceUpdatedAt: when(next.sourceUpdatedAt),
        propertyUpdatedAt: when(next.propertyUpdatedAt),
        fetchedAt: crmTimestamp(next.fetchedAt),
      });
    }
  }
  if (writes.length === 0) return;
  await tx
    .insert(crmFieldStates)
    .values(writes)
    .onConflictDoUpdate({
      target: [crmFieldStates.workspaceId, crmFieldStates.identityId, crmFieldStates.field],
      set: {
        state: sql`excluded.state`,
        clearedAt: sql`excluded.cleared_at`,
        sourceUpdatedAt: sql`excluded.source_updated_at`,
        propertyUpdatedAt: sql`excluded.property_updated_at`,
        fetchedAt: sql`excluded.fetched_at`,
      },
    });
}

/**
 * Turn a connection's recorded clears into work for `crm_clears.rebuild`, in one
 * statement each, under the caller's graph fence. The rows go now rather than
 * after the rebuild: reads do not advance them while the setting is off, so
 * keeping them would retract a value set in that window when it comes back on.
 */
export async function queueCrmClearRebuild(tx: TenantTx, connectionId: string): Promise<void> {
  await tx.execute(sql`
    insert into ${crmClearRebuilds} (identity_id, connection_id)
    select distinct identity_id, connection_id from ${crmFieldStates}
    where workspace_id = ${tx.workspaceId}::uuid and connection_id = ${connectionId}::uuid
    on conflict do nothing`);
  await tx.delete(crmFieldStates).where(eq(crmFieldStates.connectionId, connectionId));
}

/** A field this page's read set again after a clear, ready for the fragment loop. */
export interface CrmReassertion {
  clearedAt: string;
  /** The instant the read's fragments carry, or null when they carry the collection time. */
  observedAt: string | null;
}

/**
 * The (identity, field) pairs on this page whose read holds a value and is newer
 * than a standing clear, by `crmFieldKey`.
 */
export async function crmReassertions(
  tx: TenantTx,
  connectionId: string,
  assertions: readonly CrmAssertion[],
  identityIdOf: (externalId: string) => string | undefined,
): Promise<Map<string, CrmReassertion>> {
  const out = new Map<string, CrmReassertion>();
  const contacts = assertions.flatMap((assertion) => {
    const identityId =
      assertion.objectType === 'contact' ? identityIdOf(`id:${assertion.externalId}`) : undefined;
    return identityId === undefined ? [] : [{ identityId, assertion }];
  });
  if (contacts.length === 0) return out;
  const [connection] = await tx
    .select({ config: connections.config })
    .from(connections)
    .where(eq(connections.id, connectionId))
    .limit(1);
  if (!crmClearsRetract(connection?.config ?? null)) return out;
  const records = await storedRecords(
    tx,
    contacts.map((c) => c.identityId),
  );
  if (records.size === 0) return out;
  const tied = new Map<string, { identityId: string; assertion: CrmAssertion }>();
  for (const { identityId, assertion } of contacts) {
    for (const [field, state] of contactProfileFieldStates(assertion)) {
      const record = records.get(crmFieldKey(identityId, field));
      if (record?.state !== 'CLEARED' || state.state !== 'VALUE') continue;
      const read = {
        sourceUpdatedAt: assertion.sourceUpdatedAt,
        propertyUpdatedAt: state.propertyUpdatedAt,
        fetchedAt: assertion.fetchedAt,
      };
      if (compareSourceFieldReads(read, record) <= 0) continue;
      const key = crmFieldKey(identityId, field);
      const at = microsecondBound(assertion.sourceUpdatedAt ?? assertion.fetchedAt, 'floor');
      if (compareInstants(at, record.clearedAt) <= 0) tied.set(key, { identityId, assertion });
      else tied.delete(key);
      out.set(key, {
        clearedAt: record.clearedAt,
        observedAt: assertion.sourceUpdatedAt,
      });
    }
  }
  // A restore at the clear time must be moved forward one database tick.
  // Before doing that, check the original timestamps in one batch so a
  // delayed value rounded to that same tick cannot undo a later clear.
  if (tied.size) {
    const ids = [...new Set([...tied.values()].map((v) => v.identityId))];
    const { rows } = await tx.execute<{
      identity_id: string;
      data: CrmAssertion;
      confirmed_at: string | null;
    }>(sql`
      select distinct on (a.identity_id) a.identity_id, a.data, c.confirmed_at
      from crm_assertions a
      left join crm_confirmations c on c.workspace_id = a.workspace_id
        and c.connection_id = a.connection_id and c.object_type = a.object_type
        and c.external_id = a.external_id and c.digest = a.digest
      where a.workspace_id = ${tx.workspaceId}::uuid and a.connection_id = ${connectionId}::uuid
        and a.identity_id = any(${sql.param(ids)}::uuid[])
        and a.redacted_at is null and a.data is not null
      order by a.identity_id, ${latestCrmOrder}`);
    const latest = new Map(
      rows.map((r) => [r.identity_id, confirmedSnapshot(r.data, r.confirmed_at)]),
    );
    for (const [key, { identityId, assertion }] of tied) {
      const snapshot = latest.get(identityId);
      if (snapshot && newerSnapshot(snapshot, assertion)) out.delete(key);
    }
  }
  return out;
}
