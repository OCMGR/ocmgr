import { createHash } from 'node:crypto';
import { isEmptyValue } from '@ocmgr/connector-catalogue';
import {
  CrmAssertion,
  compareInstants,
  contactProfileFieldStates,
  type ObservationField,
  preciseIsoTimestamp,
} from '@ocmgr/core';
import { requireGraphFence as lockGraph, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace } from '@ocmgr/vault';
import { eq, inArray, sql } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import {
  applyCrmFieldStates,
  type CrmFieldRead,
  confirmedSnapshot,
  crmClearsRetract,
  crmTimestamp,
  latestCrmMillisecond,
  latestCrmOrder,
  newerSnapshot,
} from './crm-field-states.js';
import { maskEmailValues } from './email-masking.js';
import { erasedGuard } from './erasedGuard.js';
import { RequestRefusedError } from './errors.js';
import { lockIdentityMembers } from './ingest-member-locks.js';
import { resolveMemberId } from './member-resolution.js';

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
/** Retain-mode history omits the optional explicit-clear metadata. */
const withoutFieldStates = <T extends { fieldStates?: unknown }>(record: T) => {
  const { fieldStates: _states, ...rest } = record;
  return rest;
};
const keyOf = (r: { objectType: string; externalId: string }) => `${r.objectType}:${r.externalId}`;

async function latestAssertions(tx: TenantTx, connectionId: string, part: readonly CrmAssertion[]) {
  type Previous = Pick<
    typeof schema.crmAssertions.$inferSelect,
    'objectType' | 'externalId' | 'data' | 'digest' | 'redactedAt'
  > & { confirmedAt: string | null };

  // The same indexed latest-row probe as the single-object path, bounded to
  // one result per object. Explicit workspace equality keeps the composite
  // index usable when this tenant has not yet reached planner statistics.
  const previousRows = (
    await tx.execute<Previous>(sql`
      select latest.*, c.confirmed_at as "confirmedAt" from unnest(
        ${sql.param(part.map((r) => r.objectType))}::text[],
        ${sql.param(part.map((r) => r.externalId))}::text[]
      ) wanted(object_type, external_id)
      cross join lateral (
        select a.object_type as "objectType", a.external_id as "externalId",
          a.data, a.digest, a.redacted_at as "redactedAt"
        from (
          select a.* from crm_assertions a
          where a.workspace_id = ${tx.workspaceId}::uuid
            and a.connection_id = ${connectionId}::uuid
            and a.object_type = wanted.object_type and a.external_id = wanted.external_id
          order by ${latestCrmMillisecond} fetch first 1 row with ties
        ) a
        order by ${latestCrmOrder} limit 1
      ) latest
      left join crm_confirmations c on c.workspace_id=${tx.workspaceId}::uuid
        and c.connection_id=${connectionId}::uuid and c.object_type=latest."objectType"
        and c.external_id=latest."externalId" and c.digest=latest.digest
    `)
  ).rows;
  return new Map(
    previousRows.map((r) => {
      if (r.data) r.data = confirmedSnapshot(r.data, r.confirmedAt);
      return [keyOf(r), r];
    }),
  );
}

/** A newer CRM read may have confirmed the current value without needing
 * another observation. A delayed older fragment must not displace it.
 * Omitted fields and clears still need their historical evidence. */
export async function supersededCrmFields(
  tx: TenantTx,
  connectionId: string,
  reads: readonly CrmAssertion[],
) {
  const superseded = new Map<string, Set<ObservationField>>();
  const version = (externalId: string, at: string) => `${externalId}:${at}`;
  const isSuperseded = (externalId: string, at: string, field: ObservationField) =>
    superseded.get(version(externalId, at))?.has(field) ?? false;
  // A fragment identifies its source version by contact and observation time.
  // If that version occurs twice, use the more recent collection time.
  const contacts = new Map<string, CrmAssertion>();
  for (const read of reads) {
    if (read.objectType !== 'contact') continue;
    const key = version(
      `id:${read.externalId}`,
      preciseIsoTimestamp(read.sourceUpdatedAt ?? read.fetchedAt),
    );
    const prior = contacts.get(key);
    if (!prior || newerSnapshot(read, prior)) contacts.set(key, read);
  }
  if (!contacts.size) return isSuperseded;
  const previous = await latestAssertions(tx, connectionId, [...contacts.values()]);
  for (const [key, read] of contacts) {
    const stored = previous.get(keyOf(read))?.data;
    if (!stored || !newerSnapshot(stored, read)) continue;
    const fields = new Set<ObservationField>();
    // Without explicit states, a placeholder the mapper refused looks like a
    // value. It produced no observation, so it cannot replace a delayed one.
    const properties = Object.fromEntries(
      Object.entries(stored.properties).map(([name, value]) => [
        name,
        value !== null && isEmptyValue(value) ? null : value,
      ]),
    );
    for (const [field, state] of contactProfileFieldStates({ ...stored, properties }))
      if (state.state === 'VALUE') fields.add(field);
    superseded.set(key, fields);
  }
  return isSuperseded;
}

export async function recordCrmAssertions(
  tx: TenantTx,
  connectionId: string,
  raw: CrmAssertion[],
  options: { lockedMembers?: ReadonlySet<string> } = {},
) {
  const records = z.array(CrmAssertion).max(200).parse(raw);
  if (!records.length) return;
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (connection?.config.connector !== 'piece:hubspot')
    throw new RequestRefusedError(
      'USAGE',
      'CRM assertions require a HubSpot connection.',
      'Name a piece:hubspot connection; `ocmgr connection list` shows their ids.',
    );
  const retract = crmClearsRetract(connection.config);
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  await lockGraph(tx, 'crm.assertions');
  // Erasure is excluded; the shared matcher can still move account ownership.
  const externalIds = [
    ...new Set(records.filter((r) => r.objectType === 'contact').map((r) => `id:${r.externalId}`)),
  ];
  const contacts = externalIds.length
    ? await tx
        .select({
          id: schema.identities.id,
          externalId: schema.identities.externalId,
          memberId: schema.identities.memberId,
        })
        .from(schema.identities)
        .where(
          sql`${schema.identities.connectionId}=${connectionId} and ${inArray(schema.identities.externalId, externalIds)}`,
        )
    : [];
  // Reuse the first read, lock, then re-read: a shared matcher can merge these
  // contacts while we wait. Two identity reads are necessary (ADR 0053).
  const ownership = await lockIdentityMembers(
    tx,
    contacts.map((row) => row.id),
    contacts,
    options,
  );
  for (const contact of contacts) contact.memberId = ownership.get(contact.id) ?? contact.memberId;
  // Also covers company assertions and absent first assertions. All CRM writers
  // take this connection lock before reading the previous digest/field states.
  await tx
    .select({ id: schema.connections.id })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('no key update');
  const byExternal = new Map(contacts.map((i) => [i.externalId, i]));
  const erased = await erasedGuard(
    tx,
    contacts.map((i) => i.memberId),
    'drop',
  );
  // A repeated object must see the preceding insert's actual database state,
  // including source/fetch time ordering and digest conflicts. Flush before it;
  // different objects can share a read and an insert without changing history.
  const batches: CrmAssertion[][] = [];
  let batch: CrmAssertion[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const identity =
      record.objectType === 'contact' ? byExternal.get(`id:${record.externalId}`) : undefined;
    if (record.objectType === 'contact' && (!identity || erased.has(identity.memberId))) continue;
    const key = keyOf(record);
    if (seen.has(key)) {
      batches.push(batch);
      batch = [];
      seen.clear();
    }
    batch.push(record);
    seen.add(key);
  }
  if (batch.length) batches.push(batch);
  for (const part of batches) {
    const previousByKey = await latestAssertions(tx, connectionId, part);
    const confirmations: PgInsertValue<typeof schema.crmConfirmations>[] = [];
    const pending: PgInsertValue<typeof schema.crmAssertions>[] = [];
    const fieldReads: CrmFieldRead[] = [];
    for (const record of part) {
      const identity =
        record.objectType === 'contact' ? byExternal.get(`id:${record.externalId}`) : undefined;
      if (record.objectType === 'contact' && (!identity || erased.has(identity.memberId))) continue;
      const { fetchedAt, ...stable } = retract ? record : withoutFieldStates(record);
      const previous = previousByKey.get(keyOf(record));
      if (previous?.redactedAt) continue;
      // Before the replay checks below: an older read still settles the field,
      // by the newest snapshot, now that its own fragments may have landed.
      if (retract && identity)
        fieldReads.push({ identityId: identity.id, read: record, stored: previous?.data ?? null });
      // Use the same latest source snapshot as listCrmAssertions, even when
      // a delayed page was fetched before the snapshot it supersedes.
      if (previous?.data) {
        if (newerSnapshot(previous.data, record)) continue;
        const { fetchedAt: _fetched, ...prior } = retract
          ? previous.data
          : withoutFieldStates(previous.data);
        // Old snapshots may store blanks. A change in representation alone
        // must not append a new snapshot or change the digest chain.
        prior.properties = CrmAssertion.shape.properties.parse(prior.properties);
        if (canonical(prior) === canonical(stable)) {
          if (compareInstants(fetchedAt, previous.data.fetchedAt) > 0)
            confirmations.push({
              connectionId,
              objectType: record.objectType,
              externalId: record.externalId,
              digest: previous.digest,
              confirmedAt: fetchedAt,
            });
          continue;
        }
      }
      const digest = createHash('sha256')
        .update((previous?.digest ?? '') + canonical(stable))
        .digest('hex');
      pending.push({
        connectionId,
        identityId: identity?.id ?? null,
        objectType: record.objectType,
        externalId: record.externalId,
        digest,
        data: retract ? record : { ...stable, fetchedAt },
        fetchedAt: crmTimestamp(fetchedAt),
        sourceUpdatedAt: record.sourceUpdatedAt ? crmTimestamp(record.sourceUpdatedAt) : null,
      });
    }
    if (pending.length) await tx.insert(schema.crmAssertions).values(pending).onConflictDoNothing();
    if (confirmations.length) {
      const c = schema.crmConfirmations;
      await tx
        .insert(c)
        .values(confirmations)
        .onConflictDoUpdate({
          target: [c.workspaceId, c.connectionId, c.objectType, c.externalId],
          set: { digest: sql`excluded.digest`, confirmedAt: sql`excluded.confirmed_at` },
        });
    }
    if (fieldReads.length) await applyCrmFieldStates(tx, connectionId, fieldReads);
  }
}
export const ListCrmAssertionsInput = z.strictObject({
  connectionId: z.uuid().optional(),
  memberId: z.uuid().optional(),
  objectType: z.enum(['contact', 'company']).optional(),
  externalId: z.string().regex(/^\d+$/).optional(),
  domain: z.string().max(253).optional(),
  includeData: z.boolean().default(false),
  unmask: z
    .literal('emails')
    .optional()
    .describe(
      'Reveal addresses in CRM facts; requires write scope. Omit to mask addresses, including inside other properties.',
    ),
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,8})$/)
    .optional(),
});
export const CrmAssertionView = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  objectType: z.enum(['contact', 'company']),
  externalId: z.string(),
  source: z.literal('hubspot'),
  sourceUpdatedAt: z.iso.datetime().nullable(),
  fetchedAt: z.iso.datetime(),
  // Scope the record link to the same personal-data read as its properties.
  data: CrmAssertion.extend({
    hubspotPortalId: z
      .string()
      .regex(/^[0-9]+$/)
      .optional(),
  }).optional(),
});
export const ListCrmAssertionsOutput = z.strictObject({
  records: z.array(CrmAssertionView),
  nextCursor: z.string().optional(),
});
/** Latest source facts only; joins follow current identity ownership after graph repairs. */
export async function listCrmAssertions(tx: TenantTx, raw: z.input<typeof ListCrmAssertionsInput>) {
  const input = ListCrmAssertionsInput.parse(raw);
  const offset = input.cursor ? Number(input.cursor) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid CRM assertion cursor');
  const memberId = input.memberId ? await resolveMemberId(tx, input.memberId) : null;
  const rows = (
    await tx.execute(sql`
    with ranked as (
      select a.*, rank() over (
        partition by connection_id,object_type,external_id order by ${latestCrmMillisecond}
      ) as source_rank
      from crm_assertions a
      where redacted_at is null and data is not null
      ${input.connectionId ? sql`and connection_id=${input.connectionId}::uuid` : sql``}
    ), latest as (
      select distinct on (connection_id,object_type,external_id) a.*
      from ranked a
      where source_rank=1
      order by connection_id,object_type,external_id,${latestCrmOrder}
    ), owned as (
      select a.* from latest a join identities i on i.id=a.identity_id
      where i.member_id=${memberId}::uuid
    )
    select a.* ${
      input.includeData
        ? sql`, (select c.config->>'hubspotPortalId' from connections c
      where c.workspace_id=a.workspace_id and c.id=a.connection_id) as portal_id`
        : sql``
    }
    from latest a where true
    ${input.objectType ? sql`and a.object_type=${input.objectType}` : sql``}
    ${input.externalId ? sql`and a.external_id=${input.externalId}` : sql``}
    ${input.domain ? sql`and lower(a.data->'properties'->>'domain')=${input.domain.toLowerCase()}` : sql``}
    ${
      memberId
        ? sql`and (a.id in (select id from owned) or (a.object_type='company' and exists (
      select 1 from owned o where o.connection_id=a.connection_id and o.data->'companyIds' ? a.external_id
    )))`
        : sql``
    }
    order by a.connection_id,a.object_type,a.external_id limit ${input.limit + 1} offset ${offset}
  `)
  ).rows as unknown as (typeof schema.crmAssertions.$inferSelect & {
    portal_id?: string | null;
    connection_id: string;
    object_type: 'contact' | 'company';
    external_id: string;
    data: CrmAssertion;
  })[];
  return ListCrmAssertionsOutput.parse({
    records: rows.slice(0, input.limit).map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      objectType: r.object_type,
      externalId: r.external_id,
      source: 'hubspot',
      sourceUpdatedAt: r.data.sourceUpdatedAt ? preciseIsoTimestamp(r.data.sourceUpdatedAt) : null,
      fetchedAt: preciseIsoTimestamp(r.data.fetchedAt),
      ...(input.includeData
        ? {
            data: {
              ...(input.unmask === 'emails' ? r.data : maskEmailValues(r.data)),
              ...(r.portal_id && /^[0-9]+$/.test(r.portal_id)
                ? { hubspotPortalId: r.portal_id }
                : {}),
            },
          }
        : {}),
    })),
    ...(rows.length > input.limit ? { nextCursor: String(offset + input.limit) } : {}),
  });
}
