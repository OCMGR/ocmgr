/**
 * Loading a cluster out of the database and writing one back.
 *
 * Deliberately **not** re-exported from `./index.js`: this is the inside of
 * `cluster.ts`, and the only other caller is the equivalence test that checks
 * `persistDelta` against `persistDiff`.
 *
 * Two writers live here. `persistDelta` is the one the mutations use: core's
 * `ClusterIndex` already knows exactly which rows an operation touched, so it
 * writes those and reads nothing back. `persistDiff` compares a whole
 * before/after `ClusterState`; it is the oracle the delta writer is tested
 * against and must not be called in anger.
 *
 * Both preserve one write order, and it is not cosmetic:
 *
 *   1. links — the negative-assertion trigger reads `identities.member_id` as
 *      it stood *before* the merge, so an inserted link must land while the
 *      identities still point where they did;
 *   2. new members — before any identity is repointed at one;
 *   3. identity repoints;
 *   4. member status / `merged_into`.
 */
import {
  type Actor,
  type AuditRecord,
  type ClusterDelta,
  type ClusterMember,
  type ClusterState,
  type Link,
  type LinkMethod,
  RECORDED_MILESTONE_TYPES,
  stateFrom,
} from '@ocmgr/core';
import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import {
  adoptMemberLabels,
  type MergedSegmentChange,
  type MergedTagChange,
  recordLabelsNotCarried,
} from './labels.js';
import { activityEvents, auditEvents, identities, links, members } from './schema/index.js';
import type { TenantTx } from './tenant.js';

type LinkRow = typeof links.$inferSelect;
type MemberRow = typeof members.$inferSelect;

function actorOf(type: Actor['type'], id: string | null): Actor {
  return id === null ? { type } : { type, id };
}

export function linkFromRow(r: LinkRow): Link {
  return {
    id: r.id,
    aIdentityId: r.aIdentityId,
    bIdentityId: r.bIdentityId,
    confidence: r.confidence,
    method: r.method as LinkMethod,
    evidence: r.evidence,
    createdBy: actorOf(r.createdByType, r.createdById),
    pinned: r.pinned,
    createdAt: r.createdAt.toISOString(),
    ...(r.removedAt !== null ? { removedAt: r.removedAt.toISOString() } : {}),
    ...(r.removedByType !== null ? { removedBy: actorOf(r.removedByType, r.removedById) } : {}),
    ...(r.reason !== null ? { reason: r.reason } : {}),
  };
}

export function memberFromRow(r: MemberRow): ClusterMember {
  return {
    id: r.id,
    status: r.status,
    ...(r.anchorIdentityId != null ? { anchorIdentityId: r.anchorIdentityId } : {}),
    createdAt: r.createdAt.toISOString(),
    ...(r.mergedInto !== null ? { mergedInto: r.mergedInto } : {}),
  };
}

/**
 * The most ids one `IN` list carries. Every element of a Drizzle `inArray` is
 * a bind parameter, and the wire protocol counts those in an Int16: a
 * statement with more than 65,535 of them is refused before it runs. The
 * nightly rebuild (and `restore --decisions`, which ends in one) reads every
 * identity in a workspace, so a list sized by a workspace rather than by one
 * cluster goes through `inChunks`.
 */
export const IN_LIST_MAX = 10_000;

/** `items` in slices of at most `size`, for `IN` lists. */
export function inChunks<T>(items: readonly T[], size = IN_LIST_MAX): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function activityByIdentity(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const ids of inChunks([...new Set(identityIds)])) {
    const rows = await tx
      .select({ identityId: activityEvents.identityId, n: sql<number>`count(*)::int` })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.identityId, ids),
          notInArray(activityEvents.type, [...RECORDED_MILESTONE_TYPES]),
        ),
      )
      .groupBy(activityEvents.identityId);
    for (const r of rows) out.set(r.identityId, r.n);
  }
  return out;
}

/** Identities, members and open links of the given members, as a core state. */
export async function loadMembers(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<ClusterState> {
  const ids = [...new Set(memberIds)];
  const identityRows = await tx
    .select({ id: identities.id, memberId: identities.memberId })
    .from(identities)
    .where(inArray(identities.memberId, ids));
  const memberRows = await tx.select().from(members).where(inArray(members.id, ids));
  const identityIds = identityRows.map((i) => i.id);
  // Two lists per statement, so half a chunk each. A link whose ends fall in
  // different chunks is read twice and kept once.
  const linkById = new Map<string, LinkRow>();
  for (const chunk of inChunks(identityIds, IN_LIST_MAX / 2)) {
    const rows = await tx
      .select()
      .from(links)
      .where(
        and(
          isNull(links.removedAt),
          or(inArray(links.aIdentityId, chunk), inArray(links.bIdentityId, chunk)),
        ),
      );
    for (const r of rows) linkById.set(r.id, r);
  }
  const linkRows = [...linkById.values()];
  const activity = await activityByIdentity(tx, identityIds);
  return stateFrom(
    identityRows.map((i) => ({
      id: i.id,
      memberId: i.memberId,
      activity: activity.get(i.id) ?? 0,
    })),
    memberRows.map(memberFromRow),
    linkRows.map(linkFromRow),
  );
}

function toDate(iso: string | undefined, fallback: Date): Date {
  return iso === undefined ? fallback : new Date(iso);
}

/** `removedAt: 'removed'` is core's placeholder when no clock was supplied. */
function removalDate(link: Link, now: Date): Date {
  return toDate(link.removedAt === 'removed' ? undefined : link.removedAt, now);
}

function insertLinkValues(l: Link, now: Date) {
  return {
    id: l.id as string,
    aIdentityId: l.aIdentityId,
    bIdentityId: l.bIdentityId,
    confidence: l.confidence,
    method: l.method,
    evidence: l.evidence,
    createdByType: l.createdBy.type,
    createdById: l.createdBy.id ?? null,
    pinned: l.pinned,
    createdAt: toDate(l.createdAt, now),
  };
}

/**
 * Runs of consecutive entries sharing a key, so a merge that moves forty
 * identities onto one member is one UPDATE rather than forty. Consecutive
 * rather than global: `splitIdentity` removes several links in a row and an
 * identity can be repointed more than once, so the sequence has to stand.
 */
function runsOf<T, K>(items: readonly T[], key: (item: T) => K): [K, T[]][] {
  const runs: [K, T[]][] = [];
  for (const item of items) {
    const k = key(item);
    const last = runs.at(-1);
    if (last !== undefined && last[0] === k) last[1].push(item);
    else runs.push([k, [item]]);
  }
  return runs;
}

/**
 * Write exactly the rows one cluster operation changed.
 *
 * The delta comes straight from `ClusterIndex`, so this reads nothing and
 * touches nothing the operation did not: no before/after state, and no work
 * proportional to the size of the clusters involved.
 */
export async function persistDelta(
  tx: TenantTx,
  delta: Omit<ClusterDelta, 'events'>,
  now: Date,
  stamp: AuditStamp = {},
  /** The caller gives back what a merge carried, and then records what stays. */
  labelsLater = false,
): Promise<{
  auditIds: string[];
  segmentChanges?: MergedSegmentChange[];
  tagChanges?: MergedTagChange[];
}> {
  for (const l of delta.addedLinks) {
    await tx.insert(links).values(insertLinkValues(l, now));
  }
  for (const l of delta.removedLinks) {
    const by = l.removedBy ?? { type: 'system' as const };
    await tx
      .update(links)
      .set({
        removedAt: removalDate(l, now),
        removedByType: by.type,
        removedById: by.id ?? null,
        reason: l.reason ?? null,
      })
      .where(eq(links.id, l.id as string));
  }
  for (const m of delta.createdMembers) {
    await tx.insert(members).values({
      id: m.id,
      status: m.status,
      mergedInto: m.mergedInto ?? null,
      anchorIdentityId: m.anchorIdentityId ?? null,
      createdAt: toDate(m.createdAt, now),
    });
  }
  for (const [to, moves] of runsOf(delta.moved, (m) => m.to)) {
    for (const ids of inChunks([...new Set(moves.map((m) => m.identityId))])) {
      await tx.update(identities).set({ memberId: to }).where(inArray(identities.id, ids));
    }
  }
  for (const [mergedInto, batch] of runsOf(delta.tombstoned, (t) => t.mergedInto)) {
    for (const ids of inChunks([...new Set(batch.map((t) => t.memberId))])) {
      await tx
        .update(members)
        .set({ status: 'tombstone', mergedInto })
        .where(inArray(members.id, ids));
    }
  }
  /**
   * Labels last, after the identities and the tombstones have settled (ADR
   * 0023). A merge unions the loser's tags, segments and custom values onto the
   * survivor; a split, which creates a member and moves identities onto it
   * without tombstoning anything, carries none here and says so in the audit
   * trail. The engine gives back what a merge had carried (`labelsLater`).
   */
  const { segmentChanges, tagChanges } = await adoptMemberLabels(
    tx,
    delta.tombstoned.map((t) => ({ from: t.memberId, to: t.mergedInto })),
    now,
    stamp,
  );
  const tombstoned = new Set(delta.tombstoned.map((t) => t.memberId));
  const created = new Set(delta.createdMembers.map((m) => m.id));
  const splits = new Map<string, string>();
  for (const move of delta.moved) {
    // Only a move *onto a member this operation invented* is a split; a move
    // onto an existing member is the merge the loop above has already handled.
    if (!created.has(move.to) || tombstoned.has(move.from) || move.from === move.to) continue;
    if (!splits.has(move.to)) splits.set(move.to, move.from);
  }
  if (!labelsLater)
    await recordLabelsNotCarried(
      tx,
      [...splits].map(([newMemberId, from]) => ({ newMemberId, from })),
      now,
    );
  return {
    auditIds: await writeAudit(tx, delta.audit, now, stamp),
    ...(tagChanges.length > 0 ? { tagChanges } : {}),
    ...(segmentChanges.length > 0 ? { segmentChanges } : {}),
  };
}

/**
 * The test oracle: everything that differs between `before` and `after`.
 *
 * An independent description of what a mutation changes, which the equivalence
 * test replays alongside `persistDelta`. Do not use it in a mutation.
 */
export async function persistDiff(
  tx: TenantTx,
  before: ClusterState,
  after: ClusterState,
  audit: readonly AuditRecord[],
  now: Date,
): Promise<string[]> {
  const beforeLinks = new Map(before.links.map((l) => [l.id as string, l]));
  for (const l of after.links) {
    const id = l.id as string;
    const prev = beforeLinks.get(id);
    if (prev === undefined) {
      await tx.insert(links).values(insertLinkValues(l, now));
    } else if (prev.removedAt === undefined && l.removedAt !== undefined) {
      const by = l.removedBy ?? { type: 'system' as const };
      await tx
        .update(links)
        .set({
          removedAt: removalDate(l, now),
          removedByType: by.type,
          removedById: by.id ?? null,
          reason: l.reason ?? null,
        })
        .where(eq(links.id, id));
    }
  }

  for (const m of after.members.values()) {
    if (!before.members.has(m.id)) {
      await tx.insert(members).values({
        id: m.id,
        status: m.status,
        mergedInto: m.mergedInto ?? null,
        anchorIdentityId: m.anchorIdentityId ?? null,
        createdAt: toDate(m.createdAt, now),
      });
    }
  }

  for (const i of after.identities.values()) {
    const prev = before.identities.get(i.id);
    if (prev === undefined || prev.memberId !== i.memberId) {
      await tx.update(identities).set({ memberId: i.memberId }).where(eq(identities.id, i.id));
    }
  }

  for (const m of after.members.values()) {
    const prev = before.members.get(m.id);
    if (prev !== undefined && (prev.status !== m.status || prev.mergedInto !== m.mergedInto)) {
      await tx
        .update(members)
        .set({ status: m.status, mergedInto: m.mergedInto ?? null })
        .where(eq(members.id, m.id));
    }
  }

  return writeAudit(tx, audit, now);
}

/** What an audit row needs; every core `AuditRecord` satisfies it. */
type AuditInput = { action: string; actor: Actor; at?: string; reason?: string } & Record<
  string,
  unknown
>;

/**
 * The two columns a mutation cannot work out for itself: which larger action
 * these rows belong to, and which earlier row this one reverses.
 *
 * Both are `null` on nearly every audit row ever written, and deliberately so.
 * `groupId` is minted only where several rows are one thing somebody did and
 * the whole of it has to be undoable as a unit (`bulkUnlink`); `undoOf` is set
 * only where the row exists *because* of a named earlier one. Defaulting either
 * to a fresh uuid would make "was this part of something bigger" unanswerable.
 */
export interface AuditStamp {
  groupId?: string;
  undoOf?: string;
}

export async function writeAudit(
  tx: TenantTx,
  audit: readonly AuditInput[],
  now: Date,
  stamp: AuditStamp = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (const record of audit) {
    const { action, actor, at, reason, ...subjects } = record;
    const [row] = await tx
      .insert(auditEvents)
      .values({
        action,
        actorType: actor.type,
        actorId: actor.id ?? null,
        subjects,
        reason: reason ?? null,
        groupId: stamp.groupId ?? null,
        undoOf: stamp.undoOf ?? null,
        createdAt: toDate(at, now),
      })
      .returning({ id: auditEvents.id });
    if (row === undefined) throw new Error('audit insert returned no row');
    ids.push(row.id);
  }
  return ids;
}
