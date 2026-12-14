import { isDeepStrictEqual } from 'node:util';
import type { ConnectorContext } from '@ocmgr/core';
import { lockWorkspace, type TenantDb, type TenantTx } from '@ocmgr/db';
import { invokeSinkAction, type PieceConfig, type SinkAction } from '@ocmgr/pieces-host';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { erasedGuard } from '../erasedGuard.js';
import { sinkSelects } from './configuration.js';
import { type LoadedSink, loadSink, type SinkRuntime, sinkProperties } from './runtime.js';
import { SinkFilter, sinkDeliveries } from './shared.js';

export const HubspotContact = z.object({
  body: z.object({
    id: z.string(),
    updatedAt: z.iso.datetime({ offset: true }).max(40),
    archived: z.boolean(),
    properties: z.record(z.string(), z.string().nullable()),
  }),
});

export function hubspotContactRead(loaded: LoadedSink): SinkAction {
  return {
    action: 'custom_api_call',
    method: 'GET',
    path: '/crm/v3/objects/contacts/{key}',
    query: {
      properties: [
        'email',
        loaded.mapping.sink.key_property,
        loaded.mapping.sink.merge_property,
      ].join(','),
    },
    ok_status: [200],
  };
}

/**
 * A diagnostic only: never read or change a provider contact to resolve a 409.
 * Membership audit proves a current account belonged to a merged-away member;
 * a receipt proves this sink wrote that member's contact. Neither proves who
 * owns the contact's current email, so even a known historical record requires
 * operator review. Missing legacy `moved` evidence deliberately yields no hint.
 */
export async function hubspotConflictReason(
  tx: TenantTx,
  sinkId: string,
  memberId: string,
  reason: string,
): Promise<string> {
  await tx.execute(sql`set local statement_timeout = '500ms'`);
  return hubspotConflictMessage(reason, await retiredContacts(tx, sinkId, memberId, false));
}

async function retiredContacts(tx: TenantTx, sinkId: string, memberId: string, direct: boolean) {
  return (
    await tx.execute<{ member_id: string; far_id: string }>(sql`
      with current_accounts as materialized (
        select id from identities where member_id = ${memberId}::uuid
      ), prior_members as materialized (
        select distinct a.subjects ->> 'loser' as member_id
        from audit_events a
        where a.action = 'member.merged'
          ${direct ? sql`and a.subjects ->> 'survivor' = ${memberId}` : sql``}
          and jsonb_typeof(a.subjects -> 'moved') = 'array'
          and exists (
            select 1 from current_accounts i
            where a.subjects -> 'moved' ? i.id::text
          )
      )
      select distinct d.member_id::text, d.far_id
      from prior_members p
      join members m on m.id::text = p.member_id and m.status = 'tombstone'
      join sink_deliveries d on d.member_id = m.id
      where d.sink_id = ${sinkId}::uuid and d.status = 'sent'
        and d.action = 'upsert' and d.far_id is not null
        and d.member_id <> ${memberId}::uuid
        ${direct ? sql`and m.merged_into = ${memberId}::uuid` : sql``}
      order by d.member_id::text, d.far_id
      limit 3
    `)
  ).rows;
}

// Only established contacts from this sink qualify. A split may retain a
// tombstone pointer, so require a matching direct merge and a still-owned account.
async function hubspotMergeEvidence(tx: TenantTx, sinkId: string, memberId: string) {
  await tx.execute(sql`set local statement_timeout = '500ms'`);
  const [survivor] = (
    await tx.execute<{ far_id: string }>(sql`
    select d.far_id from sink_deliveries d
    join members m on m.id = d.member_id and m.status = 'active'
    where d.sink_id = ${sinkId}::uuid and d.member_id = ${memberId}::uuid
      and d.status = 'sent' and d.action = 'upsert'
    order by d.sequence desc limit 1
  `)
  ).rows;
  if (!survivor?.far_id || !/^\d{1,30}$/.test(survivor.far_id)) return;
  const retired = (await retiredContacts(tx, sinkId, memberId, true)).filter(
    (r) => /^\d{1,30}$/.test(r.far_id) && r.far_id !== survivor.far_id,
  );
  if (retired.length) return { survivorId: survivor.far_id, retired };
}

/** Prove the collision by record ID. Never look up, merge or re-key by email. */
export async function verifiedHubspotSurvivorId(
  db: TenantDb,
  workspaceId: string,
  input: {
    ctx: ConnectorContext<PieceConfig>;
    loaded: LoadedSink;
    runtime: SinkRuntime;
    memberId: string;
    email: string;
    properties: Record<string, unknown>;
    previous: Record<string, unknown> | undefined;
    test: boolean;
    ownsClaim: SQL | undefined;
  },
): Promise<string | undefined> {
  const { ctx, loaded, runtime, memberId, email, properties, previous, ownsClaim } = input;
  const sinkId = loaded.sink.id;
  const evidence = await db.tenant(workspaceId, (tx) => hubspotMergeEvidence(tx, sinkId, memberId));
  if (!evidence || !ownsClaim) return;
  const { key_property: key, merge_property: marker } = loaded.mapping.sink;
  if (!marker) return;
  const read = async (id: string, expectedKey: string) => {
    const result = await invokeSinkAction(ctx, {
      sink: loaded.mapping,
      piece: loaded.piece,
      action: hubspotContactRead(loaded),
      tokens: { key: id },
      runtime,
    });
    if (result.status !== 'ok') return;
    const contact = HubspotContact.safeParse(result.response).data?.body;
    if (
      !contact ||
      contact.archived ||
      contact.id !== id ||
      !Object.hasOwn(contact.properties, 'email') ||
      !Object.hasOwn(contact.properties, marker) ||
      contact.properties[key] !== expectedKey
    )
      return;
    return contact.properties;
  };
  const survivor = await read(evidence.survivorId, memberId);
  const address = email.trim().toLowerCase();
  if (!survivor || survivor[marker] || survivor.email?.trim().toLowerCase() === address) return;
  for (const candidate of evidence.retired) {
    const old = await read(candidate.far_id, candidate.member_id);
    if (!old) return;
    // The independent marker delivery may still be in flight.
    if ((old[marker] && old[marker] !== memberId) || old.email?.trim().toLowerCase() !== address)
      continue;
    return db.tenant(workspaceId, async (tx) => {
      // Reads may have taken seconds. Recheck the same claim, graph, sink
      // and permitted fields before sending any of the original data again.
      await lockWorkspace(tx, 'shared', 'sink.deliver');
      const [owned] = await tx
        .select({ id: sinkDeliveries.id })
        .from(sinkDeliveries)
        .where(ownsClaim);
      if (!owned || (await erasedGuard(tx, [memberId], 'drop')).has(memberId)) return;
      const current = await loadSink(tx, sinkId, runtime);
      if (
        !current.sink.verifiedAt ||
        current.sink.deletedAt ||
        current.connection.rowVersion !== loaded.connection.rowVersion ||
        current.connection.id !== loaded.connection.id ||
        (!input.test &&
          (!current.sink.enabled ||
            !(await sinkSelects(tx, SinkFilter.parse(current.sink.filter), memberId))))
      )
        return;
      const fresh = await sinkProperties(
        tx,
        current,
        memberId,
        'upsert',
        previous ? { previous } : {},
      );
      if (!isDeepStrictEqual(fresh.properties, properties)) return;
      const confirmed = await hubspotMergeEvidence(tx, sinkId, memberId);
      if (isDeepStrictEqual(confirmed, evidence)) return evidence.survivorId;
    });
  }
}

export function hubspotConflictMessage(
  reason: string,
  candidates: { member_id: string; far_id: string }[] = [],
): string {
  // Far IDs come from provider output. Only HubSpot's numeric record IDs may
  // enter a diagnostic; never include email, response prose or arbitrary text.
  const known = candidates.filter((row) => /^[0-9]{1,30}$/.test(row.far_id));
  const history = known.length
    ? ` Previously linked retired contacts to review: ${known.map((row) => `${row.far_id} (Datum ${row.member_id})`).join(', ')}.`
    : '';
  return `${reason}. A unique contact property, often email, may belong to another HubSpot contact.${history} Check its Datum member ID and merged-into marker. Resolve the conflict in HubSpot, then send this member again. Datum will not merge or re-key contacts by email. See https://ocmgr.com/docs/sinks/crm-and-warehouse#hubspot-contact-conflicts.`;
}
