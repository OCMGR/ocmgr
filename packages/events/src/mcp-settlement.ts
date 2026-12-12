import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

export const MCP_CREATION_MAX_WAIT_MS = 5 * 60_000;

// Domain settlement is OCMGR's responsibility, before dispatch.
// The deadline uses recording time, never an imported source occurrence time.
export async function mcpCreationState(
  tx: TenantTx,
  eventId: string,
  now = new Date(),
): Promise<'ready' | 'pending' | 'suppressed'> {
  const result = await tx.execute<{ state: 'ready' | 'pending' | 'suppressed' }>(sql`
    select case
      when m.merged_into is not null or exists (
        select 1 from outbound_events merged
        where merged.topic = 'member.merged'
          and merged.payload->>'member_id' = m.id::text
          and merged.created_at >= e.created_at
      ) or exists (
        select 1 from identities previous where previous.member_id = m.id
          and previous.created_at < m.created_at
      ) then 'suppressed'
      when e.created_at + interval '5 minutes' <= ${now}::timestamptz then 'ready'
      when exists (select 1 from identities i where i.member_id = m.id
        and i.initial_matched_at is null) then 'pending'
      else 'ready' end as state
    from outbound_events e
    left join members m on m.id = (e.payload->>'member_id')::uuid
    where e.id = ${eventId} and e.topic = 'member.created'`);
  return result.rows[0]?.state ?? 'ready';
}
