/**
 * Retained accounts Slack's own user list says are bots. Nothing deletes an
 * identity or an observation (ground rule 2), so the repair classifies: a
 * member whose every account is classified stops counting
 * as community (`isOutsideCommunitySql`) and is still findable among everyone. They
 * are not staff. Whether a member is excluded is worked out from the accounts they
 * hold now, so a merge with a human account brings them straight back.
 *
 * Only `is_bot` and `USLACKBOT` are evidence.
 */
import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedSourceIdentities, notErasureTombstoneSql } from './erasedGuard.js';
import { IdentityMembershipChanged } from './ingest-member-locks.js';
import { resolveMemberId } from './member-resolution.js';
import { markDerivedDirty } from './profile-dirty.js';
import { evaluateSegmentsFor } from './segment-membership.js';
import { reconcileStaffOnlyCopies } from './sinks/organisation-cleanup.js';
import { teamMembershipChanged } from './team-membership-changed.js';

const n = schema.nonPersonAccounts;
const i = schema.identities;
const PREVIEW = 100;

export interface NonPersonEvidence {
  bots: readonly string[];
  /** Listed as people. Only matters for an account already said to be a bot. */
  people: readonly string[];
  observedAt: string;
}

/** A classification standing now. A later list or a person can end it. */
const standing = and(isNotNull(n.classifiedAt), isNull(n.clearedAt), isNull(n.redactedAt));

const accountsChanged = async (tx: TenantTx, memberIds: readonly string[]) => {
  const dissolves = await teamMembershipChanged(tx, memberIds);
  await evaluateSegmentsFor(tx, memberIds, { by: 'team.changed' });
  return dissolves;
};

/**
 * The companies a sink would be told to dissolve: excluding these members can leave
 * one with nobody but staff and bots. It writes to a customer's CRM, so a dry run has
 * to show it. Worked out by doing it and undoing it, so the count is the real path's.
 */
async function dissolvesIfClassified(
  tx: TenantTx,
  rowIds: readonly string[],
  memberIds: readonly string[],
) {
  await tx.execute(sql`savepoint non_person_preview`);
  try {
    await markClassified(tx, rowIds);
    return await reconcileStaffOnlyCopies(tx, { memberIds });
  } finally {
    await tx.execute(sql`rollback to savepoint non_person_preview`);
    await tx.execute(sql`release savepoint non_person_preview`);
  }
}

async function markClassified(tx: TenantTx, rowIds: readonly string[]) {
  for (const ids of chunk([...rowIds]))
    await tx
      .update(n)
      .set({ classifiedAt: sql`clock_timestamp()`, clearedAt: null, clearedBy: null })
      .where(inArray(n.id, ids));
}

/** Caller holds the workspace fence. A person saying otherwise is not overruled here. */
export async function recordNonPersonEvidence(
  tx: TenantTx,
  connectionId: string,
  evidence: NonPersonEvidence,
  options: {
    deferDerived?: boolean;
    lockedMembers?: ReadonlySet<string>;
    /** Upload holds the users-complete row NO KEY UPDATE and connection SHARE.
     * The former excludes upload censuses, the latter excludes other censuses'
     * connection lock below. Never upgrade that SHARE lock inside intake. */
    uploadUsersLocked?: boolean;
  } = {},
) {
  const observedAt = new Date(evidence.observedAt);
  const erased = await erasedSourceIdentities(tx, connectionId, [
    ...evidence.bots,
    ...evidence.people,
  ]);
  const bots = [...new Set(evidence.bots)].filter((id) => !erased.has(id));
  const people = [...new Set(evidence.people)].filter((id) => !erased.has(id));
  // A census can reverse evidence before a bot row exists. Serialize censuses
  // on their source without storing a classification for every human in Slack.
  if (!options.uploadUsersLocked)
    await tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(eq(schema.connections.id, connectionId))
      .for('no key update');
  for (const ids of chunk(bots))
    await tx
      .insert(n)
      .values(
        ids.map((externalId) => ({
          connectionId,
          externalId,
          evidence: 'bot' as const,
          evidenceAt: observedAt,
        })),
      )
      .onConflictDoUpdate({
        target: [n.workspaceId, n.connectionId, n.externalId],
        // A list changing its mind back waits for the next repair to act on it.
        set: { evidence: 'bot', evidenceAt: observedAt },
        setWhere: isNull(n.redactedAt),
      });
  const reversed: string[] = [];
  for (const ids of chunk(people)) {
    const said = and(
      eq(n.connectionId, connectionId),
      inArray(n.externalId, ids),
      eq(n.evidence, 'bot'),
      isNull(n.redactedAt),
    );
    const excluded = await tx
      .select({ externalId: n.externalId })
      .from(n)
      .where(and(said, standing));
    reversed.push(...excluded.flatMap((row) => row.externalId ?? []));
    await tx
      .update(n)
      .set({
        evidence: 'person',
        evidenceAt: observedAt,
        clearedAt: sql`coalesce(${n.clearedAt}, case when ${n.classifiedAt} is not null then ${observedAt.toISOString()}::timestamptz end)`,
        clearedBy: sql`coalesce(${n.clearedBy}, case when ${n.classifiedAt} is not null then 'evidence' end)`,
      })
      .where(said);
  }
  if (reversed.length === 0) return;
  // It changes who counts, with no person behind it, so the audit row says the system.
  const members = new Map<string, string[]>();
  for (const ids of chunk(reversed))
    for (const row of await tx
      .select({ id: i.id, memberId: i.memberId })
      .from(i)
      .where(and(eq(i.connectionId, connectionId), inArray(i.externalId, ids))))
      members.set(row.memberId, [...(members.get(row.memberId) ?? []), row.id]);
  if (members.size === 0) return;
  // Upload intake locks owners before waiting for the users gate, and ingest
  // pages lock them before the connection. Another commit could create a named
  // account in that interval; retry from the
  // beginning instead of evaluating an unlocked member or extending locks out
  // of UUID order. The retry rolls back the evidence changes above as well.
  if (options.lockedMembers && [...members.keys()].some((id) => !options.lockedMembers?.has(id)))
    throw new IdentityMembershipChanged();
  await tx.insert(schema.auditEvents).values(
    [...members].map(([memberId, identityIds]) => ({
      actorType: 'system' as const,
      action: 'non_person.reversed',
      subjects: { memberId, identityIds },
    })),
  );
  if (options.deferDerived) {
    await markDerivedDirty(tx, [...members.keys()]);
    await evaluateSegmentsFor(tx, [...members.keys()], { by: 'team.changed' });
  } else await accountsChanged(tx, [...members.keys()]);
}

export async function classifyNonPersonAccounts(
  tx: TenantTx,
  input: {
    dryRun?: boolean;
    includeCleared?: boolean;
    by: Actor;
  },
) {
  await lockWorkspace(tx, 'exclusive', 'nonperson.classify');
  const slack = await tx
    .select({ id: schema.connections.id })
    .from(schema.connections)
    .where(eq(schema.connections.kind, 'slack'));
  const evidenced = await tx
    .select({
      id: n.id,
      connectionId: n.connectionId,
      externalId: n.externalId,
      classifiedAt: n.classifiedAt,
      clearedAt: n.clearedAt,
      clearedBy: n.clearedBy,
    })
    .from(n)
    .where(and(eq(n.evidence, 'bot'), isNull(n.redactedAt)));
  const key = (connectionId: string, externalId: string | null) =>
    `${connectionId}\n${externalId ?? ''}`;
  const rows = new Map(evidenced.map((row) => [key(row.connectionId, row.externalId), row]));
  const withEvidence = new Set(evidenced.map((row) => row.connectionId));

  /* Every member holding an evidenced account, with every account they hold now. */
  const holders = new Set<string>();
  for (const ids of chunk(evidenced.flatMap((row) => row.externalId ?? [])))
    for (const row of await tx
      .select({ connectionId: i.connectionId, externalId: i.externalId, memberId: i.memberId })
      .from(i)
      .where(and(inArray(i.externalId, ids), notErasureTombstoneSql(sql`${i.memberId}`))))
      if (rows.has(key(row.connectionId, row.externalId))) holders.add(row.memberId);
  const accounts = new Map<string, { id: string; connectionId: string; externalId: string }[]>();
  for (const ids of chunk([...holders]))
    for (const row of await tx
      .select({
        id: i.id,
        connectionId: i.connectionId,
        externalId: i.externalId,
        memberId: i.memberId,
      })
      .from(i)
      .where(inArray(i.memberId, ids)))
      accounts.set(row.memberId, [...(accounts.get(row.memberId) ?? []), row]);

  const result = {
    dryRun: input.dryRun === true,
    evidencedAccounts: evidenced.length,
    classifiedAccounts: 0,
    alreadyClassifiedAccounts: 0,
    clearedByPersonAccounts: 0,
    excludedMembers: 0,
    excludedMemberIds: [] as string[],
    organisationDissolves: 0,
    organisationDissolveIds: [] as string[],
    mixedMembers: 0,
    mixedMemberIds: [] as string[],
    connectionsWithoutEvidence: slack.map((row) => row.id).filter((id) => !withEvidence.has(id)),
  };
  const excluded: { memberId: string; rowIds: string[]; identityIds: string[] }[] = [];
  for (const [memberId, held] of accounts) {
    const heldRows = held.flatMap(
      (account) => rows.get(key(account.connectionId, account.externalId)) ?? [],
    );
    const heldBack = heldRows.filter(
      (row) => row.clearedBy === 'person' && input.includeCleared !== true,
    );
    result.clearedByPersonAccounts += heldBack.length;
    // A human account, or one a person said is human: flag it and change nothing.
    if (heldRows.length - heldBack.length !== held.length) {
      if (heldBack.length === heldRows.length) continue;
      result.mixedMembers += 1;
      if (result.mixedMemberIds.length < PREVIEW) result.mixedMemberIds.push(memberId);
      continue;
    }
    const fresh = heldRows.filter((row) => row.classifiedAt === null || row.clearedAt !== null);
    result.alreadyClassifiedAccounts += heldRows.length - fresh.length;
    if (fresh.length === 0) continue;
    result.classifiedAccounts += fresh.length;
    result.excludedMembers += 1;
    if (result.excludedMemberIds.length < PREVIEW) result.excludedMemberIds.push(memberId);
    excluded.push({
      memberId,
      rowIds: fresh.map((row) => row.id),
      identityIds: held.map((account) => account.id),
    });
  }
  const said = (dissolves: readonly { organisationId?: string | null }[]) => {
    result.organisationDissolves = dissolves.length;
    result.organisationDissolveIds = [
      ...new Set(dissolves.flatMap((row) => row.organisationId ?? [])),
    ].slice(0, PREVIEW);
    return result;
  };
  if (excluded.length === 0) return result;
  const rowIds = excluded.flatMap((member) => member.rowIds);
  const memberIds = excluded.map((member) => member.memberId);
  if (result.dryRun) return said(await dissolvesIfClassified(tx, rowIds, memberIds));
  await markClassified(tx, rowIds);
  const actor = { actorType: input.by.type, actorId: input.by.id ?? null };
  for (const batch of chunk(excluded))
    await tx.insert(schema.auditEvents).values(
      batch.map((member) => ({
        ...actor,
        action: 'non_person.classified',
        subjects: { memberId: member.memberId, identityIds: member.identityIds },
      })),
    );
  return said(await accountsChanged(tx, memberIds));
}

export async function clearNonPersonAccount(
  tx: TenantTx,
  input: { memberId: string; reason?: string; by: Actor },
) {
  await lockWorkspace(tx, 'exclusive', 'nonperson.clear');
  const memberId = await resolveMemberId(tx, input.memberId);
  const held = await tx
    .select({ id: i.id, connectionId: i.connectionId, externalId: i.externalId })
    .from(i)
    .where(eq(i.memberId, memberId));
  const cleared: string[] = [];
  for (const account of held) {
    const rows = await tx
      .update(n)
      .set({ clearedAt: sql`clock_timestamp()`, clearedBy: 'person' })
      .where(
        and(
          eq(n.connectionId, account.connectionId),
          eq(n.externalId, account.externalId),
          standing,
        ),
      )
      .returning({ id: n.id });
    if (rows.length) cleared.push(account.id);
  }
  if (cleared.length) {
    await tx.insert(schema.auditEvents).values({
      actorType: input.by.type,
      actorId: input.by.id ?? null,
      action: 'non_person.cleared',
      subjects: { memberId, identityIds: cleared },
      // The column erasure clears (ADR 0016): a reason can name the person.
      ...(input.reason ? { reason: input.reason } : {}),
    });
    await accountsChanged(tx, [memberId]);
  }
  return { memberId, clearedAccounts: cleared.length };
}
