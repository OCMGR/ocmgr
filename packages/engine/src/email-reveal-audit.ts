import type { Actor } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

export const RevealSurface = z.enum(['web', 'rest', 'cli', 'mcp']);
export type RevealSurface = z.infer<typeof RevealSurface>;
export const EmailUnmask = z.literal('emails');

// Separate from graph, delivery, idempotency and operational locks.
const EMAIL_REVEAL_LOCK_CLASS = 20261020;

/**
 * Commit before returning addresses. Member reads serialize overlapping
 * batches per actor/surface so concurrent reads share coverage; exports record
 * one count for the call. Only IDs or counts enter the append-only trail.
 */
export async function auditEmailReveal(
  tx: TenantTx,
  memberIds: readonly string[] | { memberCount: number },
  actor: Actor,
  surface: RevealSurface,
): Promise<void> {
  // Exports coalesce all pages into one count-only receipt. Each call is a
  // separate disclosure; equal counts do not imply the same member selection.
  if ('memberCount' in memberIds) {
    if (memberIds.memberCount === 0) return;
    await tx.insert(schema.auditEvents).values({
      action: 'member.emails_revealed',
      actorType: actor.type,
      actorId: actor.id ?? null,
      subjects: { memberCount: memberIds.memberCount },
      after: { surface },
      createdAt: sql`clock_timestamp()`,
    });
    return;
  }
  const ids = [...new Set(memberIds)].sort();
  if (ids.length === 0) return;
  const caller = JSON.stringify([actor.type, actor.id ?? null, surface]);
  await tx.execute(sql`
    select pg_advisory_xact_lock(${EMAIL_REVEAL_LOCK_CLASS}, hashtext(
      current_setting('app.workspace_id') || ${caller}))
  `);
  // Sample the window after acquiring the lock, with a stable expression that
  // can use audit_events_created_idx; now() would be the transaction's start.
  const recent = await tx.execute<{ memberId: string }>(sql`
    select distinct jsonb_array_elements_text(subjects->'memberIds') as "memberId"
    from ${schema.auditEvents}
    where action = 'member.emails_revealed'
      and actor_type = ${actor.type}
      and actor_id is not distinct from ${actor.id ?? null}
      and "after"->>'surface' = ${surface}
      and created_at > statement_timestamp() - interval '15 minutes'
      and subjects->'memberIds' ?| array[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::text[]
  `);
  const covered = new Set(recent.rows.map((row) => row.memberId));
  const pending = ids.filter((id) => !covered.has(id));
  if (pending.length === 0) return;
  await tx.insert(schema.auditEvents).values({
    action: 'member.emails_revealed',
    actorType: actor.type,
    actorId: actor.id ?? null,
    subjects: { memberIds: pending },
    // Existing metadata storage; list_audit projects this as surface.
    after: { surface },
    createdAt: sql`clock_timestamp()`,
  });
}
