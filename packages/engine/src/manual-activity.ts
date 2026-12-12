import { randomUUID } from 'node:crypto';
import { ActivityTitle, type Actor, preciseIsoTimestamp, WebhookResult } from '@ocmgr/core';
import { lockMembers, lockWorkspace, requireGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { linkCarrier } from './carriers.js';
import { erasedGuard } from './erasedGuard.js';
import { assertIngestMembersLocked, IdentityMembershipChanged } from './ingest-member-locks.js';
import { memberAnchor } from './member-anchor.js';
import { resolveMemberId } from './member-resolution.js';

/** A contribution title, never a message body. Strict before transport storage. */
export const ManualActivity = z.strictObject({
  member_id: z.uuid(),
  id: z.string().min(1).max(128),
  type: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
  title: ActivityTitle.min(1, { error: 'A title is required' }),
  ref: z.string().url().max(2048).optional(),
  occurred_at: z.iso.datetime({ offset: true }),
});
export async function manualMember(tx: TenantTx, id: string) {
  // Intake holds the vault fence against erasure and only queues transport.
  // linkManualActor repeats this check under the graph fence before attaching facts.
  const member = await resolveMemberId(tx, id);
  await erasedGuard(tx, [member]);
  return member;
}
export function manualActivityPage(payload: unknown, connectionId: string) {
  const input = ManualActivity.parse(payload);
  return WebhookResult.parse({
    fragments: [],
    activities: [
      {
        source: 'generic',
        connectionId,
        externalId: input.id,
        identityExternalId: `manual:${input.member_id}`,
        type: input.type,
        occurredAt: input.occurred_at,
        ...(input.ref ? { ref: input.ref } : {}),
        payload: { title: input.title },
      },
    ],
  });
}
/** Internal to manual push: write scope is enough, and an unrelated display name is not an identity. */
export async function manualConnection(tx: TenantTx): Promise<string> {
  // Most pushes already have a Manual connection and need no graph fence.
  // Only its first creation joins the existing connection-creation critical section.
  const find = () =>
    tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(
        and(
          eq(schema.connections.kind, 'generic'),
          sql`${schema.connections.config}->>'manual' = 'true'`,
        ),
      )
      .orderBy(schema.connections.createdAt, schema.connections.id)
      .limit(1);
  const [existing] = await find();
  if (existing) return existing.id;
  await lockWorkspace(tx, 'exclusive', 'manual.connection');
  const [raced] = await find();
  if (raced) return raced.id;
  const [created] = await tx
    .insert(schema.connections)
    .values({
      kind: 'generic',
      name: 'Manual',
      config: { connector: 'generic', manual: true },
    })
    .returning({ id: schema.connections.id });
  if (!created) throw new Error('Manual connection insert failed');
  return created.id;
}

/** Attach before ingest: this is an account on an existing person, never a new person. */
export async function linkManualActor(
  tx: TenantTx,
  payload: unknown,
  connectionId: string,
  actor: Actor = { type: 'system' },
  lockedMembers?: ReadonlySet<string>,
) {
  await requireGraphFence(tx, 'manual.actor');
  const input = ManualActivity.parse(payload);
  const target = await lockManualMember(
    tx,
    input.member_id,
    lockedMembers ? { lockedMembers } : {},
  );
  const [identity] = await tx
    .select()
    .from(schema.identities)
    .where(
      and(eq(schema.identities.connectionId, connectionId), eq(schema.identities.memberId, target)),
    )
    .orderBy(schema.identities.createdAt, schema.identities.id)
    .limit(1);
  if (identity) return { id: identity.id, externalId: identity.externalId };
  // A split leaves the old actor and its activity with the chosen member.
  // Give future contributions a fresh actor rather than undoing that split.
  const [previous] = await tx
    .select({ id: schema.identities.id })
    .from(schema.identities)
    .where(
      and(
        eq(schema.identities.connectionId, connectionId),
        eq(schema.identities.externalId, `manual:${target}`),
      ),
    )
    .limit(1);
  const externalId = previous ? `manual:${target}:${randomUUID()}` : `manual:${target}`;
  const [anchor] = await tx
    .select({ id: schema.identities.id })
    .from(schema.identities)
    .where(eq(schema.identities.memberId, target))
    .orderBy(schema.identities.createdAt, schema.identities.id)
    .limit(1);
  // A contribution must not become the account a saved member reference names.
  if (anchor) await memberAnchor(tx, target);
  /*
   * Stamped when it is written, under the lock, not at the transaction's
   * start. This account is created on a member older than
   * itself, so an erasure opens its window there at its `created_at`
   * (`erasureSubjects`). `now()` would date it by as long as this
   * transaction waited for the lock, and rows other lock-holders wrote on the
   * member in that wait would read as written while it held this account.
   * "Created with its member" (`identities.created_at = members.created_at`,
   * one ingest transaction) concerns ingest's accounts only.
   */
  const seen = sql`${preciseIsoTimestamp(input.occurred_at)}::timestamptz`;
  const [created] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind: 'generic',
      externalId,
      memberId: target,
      firstSeen: seen,
      lastSeen: seen,
      createdAt: sql`clock_timestamp()`,
    })
    .returning({ id: schema.identities.id });
  if (!created) throw new Error('Manual identity insert failed');
  if (anchor)
    await linkCarrier(tx, created.id, anchor.id, actor, {
      reason: 'Manual activity explicitly attributed to this member',
    });
  await recordEvent(tx, {
    topic: 'identity.created',
    data: {
      identity_id: created.id,
      member_id: target,
      source: 'generic',
      connection_id: connectionId,
      external_id: externalId,
    },
  });
  return { id: created.id, externalId };
}

/** Resolve again after the member lock: a shared matcher may have redirected it. */
export async function lockManualMember(
  tx: TenantTx,
  id: string,
  options: {
    erased?: 'refuse' | 'pass';
    noWait?: boolean;
    timeoutMs?: number;
    lockedMembers?: ReadonlySet<string>;
  } = {},
): Promise<string> {
  // `pass` only locks: the inbound commit leaves an erased member to ingest's
  // tombstone drop (ADR 0016), which must not turn into a failed delivery.
  const resolve =
    options.erased === 'pass' ? () => resolveMemberId(tx, id) : () => manualMember(tx, id);
  const before = await resolve();
  if (options.lockedMembers) assertIngestMembersLocked(options.lockedMembers, [before]);
  else await lockMembers(tx, [before], 'no key update', options);
  const target = await resolve();
  if (target !== before) throw new IdentityMembershipChanged();
  return target;
}
