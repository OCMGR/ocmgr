/**
 * Cluster mutations (ADR 0002).
 *
 * Each function takes a `TenantTx`, serialises on the workspace with
 * `lock_workspace(workspace_id)` (or the matcher mutex plus its prelocked
 * member rows under the shared graph fence, ADR 0053), loads the affected members' identities and
 * open links into a `ClusterState`, runs the operation on `@ocmgr/core`'s
 * `ClusterIndex`, and writes the `ClusterDelta` it returns: link rows,
 * `identities.member_id`, `members.status` / `merged_into`, and one
 * `audit_events` row per audit record. Callers publish the returned events.
 *
 * The delta *is* the list of rows that changed, so there is one description of
 * what a mutation touches and it lives in core. `cluster-persist.ts` holds the
 * writer, the loader, and the diff writer used as its test oracle.
 *
 * Ids are database uuids throughout, so core ids and row ids coincide.
 */
import { randomUUID } from 'node:crypto';
import {
  type Actor,
  type AuditRecord,
  type CacheDiff,
  type ClusterEvent,
  ClusterIndex,
  components,
  type LinkMethod,
  stateFrom,
  verifyCache,
} from '@ocmgr/core';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  type AuditStamp,
  activityByIdentity,
  inChunks,
  linkFromRow,
  loadMembers,
  memberFromRow,
  persistDelta,
  writeAudit,
} from './cluster-persist.js';
import { clockNow } from './instant.js';
import { adoptMemberLabels, type MergedSegmentChange, type MergedTagChange } from './labels.js';
import { identities, links, members, negativeAssertions, reviewItems } from './schema/index.js';
import type { TenantTx } from './tenant.js';
import { lockWorkspace, requireGraphFence } from './workspace-lock.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Re-exported rather than redeclared: it is written where it is *used* (the
 * audit writer), and every mutation's meta extends it, so a caller building one
 * needs the name.
 */
export type { AuditStamp } from './cluster-persist.js';

export interface LinkMeta extends AuditStamp {
  /** This caller rebuilds the survivor before committing. */
  rebuildInline?: boolean;
  /** The matcher closes co-membered reviews in one batch before committing. */
  deferReviewClosure?: boolean;
  /** Matcher only: the complete affected member set is already locked FOR UPDATE. */
  memberRowsLocked?: boolean;
  reason?: string;
  confidence: number;
  method: LinkMethod;
  evidence?: Record<string, unknown>;
  createdBy: Actor;
  pinned?: boolean;
  /** Supply to make ids deterministic (tests, replay). */
  linkId?: string;
  now?: Date;
}

export interface UnlinkMeta extends AuditStamp {
  by: Actor;
  reason?: string;
  now?: Date;
  /** The caller runs `returnLabels` and records what the new members did not get. */
  labelsLater?: boolean;
}

export interface SplitMeta extends UnlinkMeta {
  /** Write negative assertions between the identity and each former sibling. */
  withNegatives?: boolean;
}

export interface MutationResult {
  /** Actual membership changes to announce in this transaction; absent on a no-op. */
  segmentChanges?: MergedSegmentChange[];
  tagChanges?: MergedTagChange[];
  events: ClusterEvent[];
  audit: AuditRecord[];
  /** `audit_events.id` per audit record, in order. */
  auditIds: string[];
}

/**
 * What `link` returns. `redundant` is set when the pair was already openly
 * linked by the time this call held the workspace lock, and then `linkId` is
 * that link's id and nothing was written.
 */
export interface LinkResult extends MutationResult {
  linkId: string;
  redundant?: true;
}

export interface RebuildResult {
  segmentChanges: MergedSegmentChange[];
  tagChanges: MergedTagChange[];
  diffs: CacheDiff[];
  /** Identities whose `member_id` was rewritten (only with `apply`). */
  repointed: string[];
  createdMembers: string[];
  tombstoned: string[];
}

// ---------------------------------------------------------------------------
// Locking and loading
// ---------------------------------------------------------------------------

/**
 * All cluster mutations for a workspace serialise on this lock.
 *
 * `lock_workspace()` (migration 0005) owns the hashing and the lock namespace,
 * so nothing else in the database can collide with it. The lock is
 * transaction-scoped and re-entrant, so nested mutations inside one
 * `db.tenant()` callback take it once; it is released at commit or rollback.
 *
 * Take it *first* in any transaction that mutates a cluster: a transaction that
 * row-locks members or links before reaching this call can deadlock against
 * another doing the same in a different order, and the 30 s statement timeout
 * (which does apply to the lock wait) turns that into a slow failure rather
 * than a fast one.
 */
export { lockWorkspace } from './workspace-lock.js';

async function requireIdentityRow(
  tx: TenantTx,
  id: string,
): Promise<{ id: string; memberId: string }> {
  const [row] = await tx
    .select({ id: identities.id, memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, id))
    .limit(1);
  if (row === undefined) throw new Error(`unknown identity ${id} in workspace ${tx.workspaceId}`);
  return row;
}

const idsOption = () => ({ member: () => randomUUID(), link: () => randomUUID() });

/** The two audit columns a mutation is *told*, rather than working out. */
const stampOf = (meta: AuditStamp): AuditStamp => ({
  ...(meta.groupId !== undefined ? { groupId: meta.groupId } : {}),
  ...(meta.undoOf !== undefined ? { undoOf: meta.undoOf } : {}),
});

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/** No account to name the member by, or one that an older split moved away. */
const withoutAnchor = sql`not exists (select 1 from identities i
  where i.id = members.anchor_identity_id and i.member_id = members.id)`;

/**
 * Link two identities. Across two members this merges them (survivor = higher
 * activity, tie older); within one member it only records the link. Rejected by
 * the database when an active negative assertion covers the pair's members.
 */
export async function link(
  tx: TenantTx,
  a: string,
  b: string,
  meta: LinkMeta,
): Promise<LinkResult> {
  // Compare UUIDs using the canonical spelling returned by PostgreSQL.
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (a === b) throw new Error(`cannot link ${a} to itself`);
  if (meta.memberRowsLocked) await requireGraphFence(tx, 'cluster.link');
  else await lockWorkspace(tx, 'exclusive', 'cluster.link');
  const [x, y] = a < b ? [a, b] : [b, a];
  /*
   * Decided under the lock, not before it. A caller works out that a pair
   * should be linked from a graph it read *before* queueing behind this lock,
   * and another transaction may have linked the same pair in the meantime —
   * two `match.identity` jobs, one per side of the pair, do exactly that when
   * the queue is draining a backfill. `links_open_pair_key` would refuse the
   * second insert, causing a failed job and a retry with nothing to do.
   * Return the existing link instead.
   */
  const [open] = await tx
    .select({ id: links.id })
    .from(links)
    .where(and(eq(links.aIdentityId, x), eq(links.bIdentityId, y), isNull(links.removedAt)))
    .limit(1);
  if (open !== undefined) {
    return {
      linkId: open.id,
      events: [],
      audit: [],
      auditIds: [],
      redundant: true,
    };
  }
  const ia = await requireIdentityRow(tx, a);
  const ib = await requireIdentityRow(tx, b);
  // Capture both references before any accounts move, including automatic merges.
  for (const account of [ia, ib]) {
    await tx
      .update(members)
      .set({ anchorIdentityId: account.id })
      .where(and(eq(members.id, account.memberId), withoutAnchor));
  }
  const state = await loadMembers(tx, [ia.memberId, ib.memberId]);
  const now = meta.now ?? (await clockNow(tx));
  const linkId = meta.linkId ?? randomUUID();
  const delta = ClusterIndex.from(state).link(
    {
      id: linkId,
      aIdentityId: x,
      bIdentityId: y,
      confidence: meta.confidence,
      method: meta.method,
      evidence: meta.evidence ?? {},
      createdBy: meta.createdBy,
      pinned: meta.pinned ?? false,
    },
    { now: now.toISOString(), ids: idsOption() },
  );
  if (meta.reason !== undefined) {
    const reason = meta.reason;
    delta.audit = delta.audit.map((record) => ({ ...record, reason }));
  }
  const persisted = await persistDelta(tx, delta, now, stampOf(meta));
  // The matcher can evaluate follow-up straight away, before the queued
  // profile sees the accounts. Only a pending transfer needs protection
  // from a stale miss, including one forwarded from an earlier link.
  const survivor = delta.tombstoned[0]?.mergedInto;
  if (!meta.rebuildInline && survivor) {
    await tx
      .update(members)
      .set({ derivedDirtyAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(members.id, survivor),
          isNull(members.derivedDirtyAt),
          sql`exists (select from segment_memberships where pending_for = ${survivor}::uuid)`,
        ),
      );
  }
  // A manual merge or a restored link settles queued pairs too, including skipped ones.
  for (const ids of inChunks(meta.deferReviewClosure ? [] : [...state.identities.keys()])) {
    await tx
      .update(reviewItems)
      .set({ status: 'linked', updatedAt: now })
      .where(
        and(
          inArray(reviewItems.status, ['open', 'skipped']),
          sql`(${reviewItems.aIdentityId} = any(${sql.param(ids)}::uuid[])
        or ${reviewItems.bIdentityId} = any(${sql.param(ids)}::uuid[]))`,
          sql`(select a.member_id from identities a where a.workspace_id = ${reviewItems.workspaceId} and a.id = ${reviewItems.aIdentityId})
        = (select b.member_id from identities b where b.workspace_id = ${reviewItems.workspaceId} and b.id = ${reviewItems.bIdentityId})`,
        ),
      );
  }

  return { linkId, events: delta.events, audit: delta.audit, ...persisted };
}

/**
 * Soft-remove a link and re-split its member into components. The database
 * refuses when the link is pinned and `by` is a system or import actor.
 * Removing an already-removed link is a no-op.
 */
export async function unlink(
  tx: TenantTx,
  linkId: string,
  meta: UnlinkMeta,
): Promise<MutationResult> {
  await lockWorkspace(tx, 'exclusive', 'cluster.unlink');
  const [row] = await tx.select().from(links).where(eq(links.id, linkId)).limit(1);
  if (row === undefined) throw new Error(`unknown link ${linkId} in workspace ${tx.workspaceId}`);
  if (row.removedAt !== null) return { events: [], audit: [], auditIds: [] };
  const owner = await requireIdentityRow(tx, row.aIdentityId);
  const state = await loadMembers(tx, [owner.memberId]);
  const now = meta.now ?? (await clockNow(tx));
  const delta = ClusterIndex.from(state).unlink(row.id, meta.by, {
    now: now.toISOString(),
    ids: idsOption(),
    ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
  });
  const persisted = await persistDelta(tx, delta, now, stampOf(meta), meta.labelsLater);
  return { events: delta.events, audit: delta.audit, ...persisted };
}

/**
 * Remove several links as **one** action.
 *
 * The difference from a loop over `unlink` is a single uuid: every audit row
 * the batch writes carries the same `group_id`, which is what makes the batch
 * itself a thing that can be named afterwards and taken back. A bulk undo that
 * cannot be undone is a bigger button on the same footgun, and the whole reason
 * this exists rather than a `for` loop at each call site.
 *
 * The lock is taken once, here, and re-entered (harmlessly) by each `unlink`.
 * Taking it per link would let another writer merge something between two
 * removals of one batch, so the batch would have removed links from a graph
 * that no longer stood still while it worked.
 *
 * Order is the caller's, and it is preserved: removals are not commutative in
 * their *reporting* — each one re-splits the member it leaves behind — even
 * though the final shape of the graph is the same whichever order they run in.
 */
export async function bulkUnlink(
  tx: TenantTx,
  linkIds: readonly string[],
  meta: UnlinkMeta & { groupId: string },
): Promise<{ groupId: string; results: MutationResult[] }> {
  await lockWorkspace(tx, 'exclusive', 'cluster.bulk.unlink');
  const results: MutationResult[] = [];
  for (const linkId of linkIds) {
    results.push(await unlink(tx, linkId, meta));
  }
  return { groupId: meta.groupId, results };
}

/**
 * "Split this identity out": remove every open link touching it and, with
 * `withNegatives`, assert it is not any of its former siblings (one group id,
 * so a later revoke undoes the lot; none when it had no siblings, since then
 * nothing was asserted). One audit event.
 */
export async function splitIdentity(
  tx: TenantTx,
  identityId: string,
  meta: SplitMeta,
): Promise<MutationResult & { negativeGroupId?: string }> {
  await lockWorkspace(tx, 'exclusive', 'cluster.split');
  const identity = await requireIdentityRow(tx, identityId);
  const state = await loadMembers(tx, [identity.memberId]);
  const now = meta.now ?? (await clockNow(tx));
  /*
   * A group id is minted only when there is someone to assert apart from. An
   * account already on its own has no former siblings, so `withNegatives`
   * writes no rows — and a group id handed back for it would name nothing,
   * which a caller then offers to revoke and the audit row records as if a
   * decision had been written down.
   */
  const hasSiblings = [...state.identities.values()].some(
    (i) => i.memberId === identity.memberId && i.id !== identity.id,
  );
  const negativeGroupId = meta.withNegatives === true && hasSiblings ? randomUUID() : undefined;
  const delta = ClusterIndex.from(state).splitIdentity(identity.id, meta.by, {
    now: now.toISOString(),
    ids: idsOption(),
    ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
    ...(negativeGroupId !== undefined ? { negativeGroupId } : {}),
  });
  const persisted = await persistDelta(tx, delta, now, stampOf(meta), meta.labelsLater);
  // A per-registration connection can contribute thousands of identities to
  // one account. Each assertion binds seven values, so bound the write as
  // well as the identity reads while retaining this transaction and group.
  for (const negatives of inChunks(delta.negatives, 1000)) {
    await tx.insert(negativeAssertions).values(
      negatives.map((n) => ({
        aIdentityId: n.aIdentityId,
        bIdentityId: n.bIdentityId,
        authorType: n.author.type,
        authorId: n.author.id ?? null,
        reason: n.reason ?? null,
        groupId: n.groupId,
        createdAt: now,
      })),
    );
  }
  return {
    events: delta.events,
    audit: delta.audit,
    ...persisted,
    ...(negativeGroupId !== undefined ? { negativeGroupId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Nightly rebuild-and-diff
// ---------------------------------------------------------------------------

/**
 * Recompute components from open links for the whole workspace and report
 * identities whose cached `member_id` disagrees. With `apply`, repoint them:
 * each member is claimed by the highest-activity component holding it, each
 * component keeps the best claimed member (activity, then age, then id) or gets
 * a fresh one, and members left empty are tombstoned into the member that
 * took their identities.
 */
export async function rebuildMemberCache(
  tx: TenantTx,
  workspaceId: string,
  options: { apply?: boolean; now?: Date } = {},
): Promise<RebuildResult> {
  if (workspaceId !== tx.workspaceId) {
    throw new Error(`transaction is scoped to ${tx.workspaceId}, not ${workspaceId}`);
  }
  await lockWorkspace(tx, 'exclusive', 'cluster.cache');
  const identityRows = await tx
    .select({ id: identities.id, memberId: identities.memberId })
    .from(identities);
  const memberRows = await tx.select().from(members);
  const linkRows = await tx.select().from(links).where(isNull(links.removedAt));
  const activity = await activityByIdentity(
    tx,
    identityRows.map((i) => i.id),
  );
  const state = stateFrom(
    identityRows.map((i) => ({
      id: i.id,
      memberId: i.memberId,
      activity: activity.get(i.id) ?? 0,
    })),
    memberRows.map(memberFromRow),
    linkRows.map(linkFromRow),
  );
  const diffs = verifyCache(state);
  const result: RebuildResult = {
    diffs,
    repointed: [],
    createdMembers: [],
    tombstoned: [],
    segmentChanges: [],
    tagChanges: [],
  };
  if (diffs.length === 0 || options.apply !== true) return result;

  const now = options.now ?? (await clockNow(tx));
  const badIdentities = new Set(diffs.map((d) => d.identityId));
  const comps = components(badIdentities, state.links).filter((c) => c.length > 0);
  const activityOf = (ids: readonly string[]) =>
    ids.reduce((acc, id) => acc + (state.identities.get(id)?.activity ?? 0), 0);

  // Claim: each member goes to its highest-activity component.
  const claim = new Map<string, number>();
  const claimScore = new Map<string, number>();
  comps.forEach((c, idx) => {
    const perMember = new Map<string, string[]>();
    for (const id of c) {
      const m = state.identities.get(id)?.memberId as string;
      const list = perMember.get(m);
      if (list === undefined) perMember.set(m, [id]);
      else list.push(id);
    }
    for (const [m, ids] of perMember) {
      const score = activityOf(ids);
      const best = claimScore.get(m);
      if (best === undefined || score > best) {
        claim.set(m, idx);
        claimScore.set(m, score);
      }
    }
  });

  const memberById = new Map(memberRows.map((m) => [m.id, m]));
  const affectedMembers = new Set<string>();
  /** Identities to repoint, grouped by the member that takes them. */
  const moves = new Map<string, string[]>();
  /** Old member → how many of its identities each canonical took. */
  const lostTo = new Map<string, Map<string, number>>();
  for (const [idx, c] of comps.entries()) {
    const cached = [...new Set(c.map((id) => state.identities.get(id)?.memberId as string))];
    for (const m of cached) affectedMembers.add(m);
    const candidates = cached.filter(
      (m) => claim.get(m) === idx && memberById.get(m)?.status === 'active',
    );
    candidates.sort((x, y) => {
      const ax = activityOf(c.filter((id) => state.identities.get(id)?.memberId === x));
      const ay = activityOf(c.filter((id) => state.identities.get(id)?.memberId === y));
      if (ax !== ay) return ay - ax;
      const cx = memberById.get(x)?.createdAt.getTime() ?? 0;
      const cy = memberById.get(y)?.createdAt.getTime() ?? 0;
      if (cx !== cy) return cx - cy;
      return x < y ? -1 : 1;
    });
    let canonical = candidates[0];
    if (canonical === undefined) {
      canonical = randomUUID();
      await tx.insert(members).values({ id: canonical, status: 'active', createdAt: now });
      result.createdMembers.push(canonical);
    }
    for (const id of c) {
      const from = state.identities.get(id)?.memberId;
      if (from === canonical) continue;
      const batch = moves.get(canonical);
      if (batch === undefined) moves.set(canonical, [id]);
      else batch.push(id);
      result.repointed.push(id);
      if (from !== undefined) {
        const tally = lostTo.get(from) ?? new Map<string, number>();
        tally.set(canonical, (tally.get(canonical) ?? 0) + 1);
        lostTo.set(from, tally);
      }
    }
  }
  // While each account is still where it was: the one that a member's labels
  // go with. A member that ends here does not get it, because a guess there
  // would pass for evidence of which account the id named (`rebuiltAnchor`).
  // One that takes accounts does, as in `link`: later nothing says any more
  // which of its accounts keeps the id when they part.
  const origins = new Map<string, string>();
  for (const chunk of inChunks([...new Set([...lostTo.keys(), ...moves.keys()])])) {
    const rows = await tx
      .select({
        id: members.id,
        account: sql<string | null>`(select i.id from identities i where i.member_id = members.id
          order by i.id is not distinct from members.anchor_identity_id desc, i.first_seen, i.id limit 1)`,
      })
      .from(members)
      .where(inArray(members.id, chunk));
    for (const r of rows) if (r.account !== null) origins.set(r.id, r.account);
  }
  for (const canonical of moves.keys()) {
    const account = origins.get(canonical);
    if (account !== undefined)
      await tx
        .update(members)
        .set({ anchorIdentityId: account })
        .where(and(eq(members.id, canonical), withoutAnchor));
  }
  for (const [canonical, ids] of moves) {
    for (const chunk of inChunks(ids)) {
      await tx.update(identities).set({ memberId: canonical }).where(inArray(identities.id, chunk));
    }
  }

  // Members that lost every identity are tombstoned into the one that took them.
  // The target must be a member that actually took this member's identities:
  // a tombstone with no `merged_into` is an id that resolves to nothing, and
  // the `members_tombstone_has_target` check rejects it.
  const affected = [...affectedMembers];
  const remaining = new Map<string, number>();
  for (const chunk of inChunks(affected)) {
    const rows = await tx
      .select({ memberId: identities.memberId, n: sql<number>`count(*)::int` })
      .from(identities)
      .where(inArray(identities.memberId, chunk))
      .groupBy(identities.memberId);
    for (const r of rows) remaining.set(r.memberId, r.n);
  }
  const tombstones = new Map<string, string[]>();
  for (const m of affected) {
    if (memberById.get(m)?.status !== 'active') continue;
    if ((remaining.get(m) ?? 0) > 0) continue;
    // Ties go to the lexicographically smaller id so a rebuild is reproducible.
    let target: string | undefined;
    let best = 0;
    for (const [candidate, n] of lostTo.get(m) ?? []) {
      if (candidate === m) continue;
      if (n > best || (n === best && target !== undefined && candidate < target)) {
        target = candidate;
        best = n;
      }
    }
    // No successor: leave the member active and empty rather than write a dead
    // end. It holds nothing, and the next rebuild retries it.
    if (target === undefined) continue;
    const batch = tombstones.get(target);
    if (batch === undefined) tombstones.set(target, [m]);
    else batch.push(m);
    result.tombstoned.push(m);
  }
  for (const [target, ids] of tombstones) {
    for (const chunk of inChunks(ids)) {
      await tx
        .update(members)
        .set({ status: 'tombstone', mergedInto: target })
        .where(inArray(members.id, chunk));
    }
    // The rebuild is the second writer of `merged_into`, so it owes the labels
    // the same union `persistDelta` gives them (ADR 0023). Without this, a
    // member whose merge was only noticed by the nightly rebuild would lose its
    // tags to a row that no longer resolves.
    const adopted = await adoptMemberLabels(
      tx,
      ids.map((from) => ({ from, to: target, origin: origins.get(from) })),
      now,
    );
    result.tagChanges.push(...adopted.tagChanges);
    for (const change of adopted.segmentChanges) result.segmentChanges.push(change);
  }

  /*
   * Which member each repointed account left and which it joined.
   * `repointed` alone says an account moved and not from where,
   * which is the one thing a later erasure needs to know about it: the rows
   * written against its old member while it was there are that person's.
   */
  const moved = new Map<string, Map<string, string[]>>();
  for (const [to, ids] of moves) {
    for (const id of ids) {
      const from = state.identities.get(id)?.memberId as string;
      const byTo = moved.get(from) ?? new Map<string, string[]>();
      const list = byTo.get(to) ?? [];
      list.push(id);
      byTo.set(to, list);
      moved.set(from, byTo);
    }
  }
  const rebuildMoves = [...moved]
    .flatMap(([from, byTo]) =>
      [...byTo].map(([to, identities]) => ({ from, to, identities: identities.sort() })),
    )
    .sort((x, y) => (x.from === y.from ? (x.to < y.to ? -1 : 1) : x.from < y.from ? -1 : 1));
  await writeAudit(
    tx,
    [
      {
        action: 'cache.rebuilt',
        actor: { type: 'system' },
        diffs: diffs.length,
        repointed: result.repointed,
        moves: rebuildMoves,
        createdMembers: result.createdMembers,
        tombstoned: result.tombstoned,
        at: now.toISOString(),
      },
    ],
    now,
  );
  return result;
}
