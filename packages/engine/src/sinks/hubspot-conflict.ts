import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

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
  // Diagnostic work must not hold up finalizing an already-refused write.
  // The caller runs this in a separate transaction and falls back after rollback.
  await tx.execute(sql`set local statement_timeout = '500ms'`);
  const candidates = (
    await tx.execute<{ member_id: string; far_id: string }>(sql`
      with current_accounts as materialized (
        select id from identities where member_id = ${memberId}::uuid
      ), prior_members as materialized (
        select distinct a.subjects ->> 'loser' as member_id
        from audit_events a
        where a.action = 'member.merged'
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
      order by d.member_id::text, d.far_id
      limit 3
    `)
  ).rows;
  return hubspotConflictMessage(reason, candidates);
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
