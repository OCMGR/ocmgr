import { type ActivityEvent, gradualQueryEventKey } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

/** A previous Gradual key either dropped the event selector or kept an
 * arbitrary tracking query. The old hash alone cannot tell two registrations
 * apart. Compare the original URL at the same account, time and activity type. */
export async function gradualReplays(
  tx: TenantTx,
  connectionId: string,
  activities: readonly ActivityEvent[],
  idOf: (account: string) => string,
) {
  // Look up each account/time/type once, even for a simultaneous batch of
  // registrations. Match the stored references to the new keys in memory.
  const groups = new Map<string, Map<string, string>>();
  const candidates = [];
  for (const a of activities) {
    if (!a.type.startsWith('gradual.event_') || !a.ref) continue;
    const key = gradualQueryEventKey(a.ref);
    if (!key) continue;
    const identity = idOf(a.identityExternalId);
    const group = JSON.stringify([identity, a.occurredAt, a.type]);
    if (!groups.has(group)) {
      groups.set(group, new Map());
      candidates.push({ groupId: group, identity, at: a.occurredAt, type: a.type });
    }
    groups.get(group)?.set(key, a.externalId);
  }
  const replayed = new Set<string>();
  for (const batch of chunk(candidates)) {
    const { rows } = await tx.execute<{ groupId: string; id: string; ref: string }>(sql`
      select p."groupId",a.external_id as id,a.ref
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
        as p("groupId" text,identity uuid,at timestamptz,type text)
      join activity_events a on a.workspace_id=${tx.workspaceId}::uuid
        and a.identity_id=p.identity and a.occurred_at=p.at and a.type=p.type
        and a.connection_id=${connectionId}::uuid and a.ref is not null`);
    for (const row of rows) {
      const key = gradualQueryEventKey(row.ref);
      const id = key && groups.get(row.groupId)?.get(key);
      if (id && id !== row.id) replayed.add(id);
    }
  }
  return replayed;
}
