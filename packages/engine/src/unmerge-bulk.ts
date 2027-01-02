import { instantKey } from './instant.js';
import { reopenSeparatedReviews } from './unmerge.js';
/**
 * Undoing a *run* rather than a merge, and being able to take that back too.
 *
 * `unmergeLink` answers "this merge is wrong". The question this file answers
 * is the one a customer asks after a bad night: *everything the matcher did on
 * Tuesday is wrong — put it back.* Doing that by hand is four hundred clicks,
 * and doing it with a loop over `unmergeLink` produces four hundred unrelated
 * audit rows, which is the same thing as an action nobody can reverse.
 *
 * So the whole design is one uuid. Every audit row a bulk undo writes carries
 * the same `audit_events.group_id`, the negative assertions it writes are
 * grouped under that same id, and `undoGroup` reads it back and reverses the
 * lot — writing a *new* group of its own, so the undo of the undo is the same
 * operation once more. Nothing here removes a row; a merge is a link, an undo
 * is a removal flag, and a re-merge is a new link with `undo_of` naming the
 * removal it reverses (ADR 0016, ground rule 2).
 *
 * Three properties are worth stating because they are what make a bulk button
 * safe to put in front of somebody:
 *
 * 1. **The dry run counts the rows the real run removes.** Both go through
 *    `linkFilter`. Pass the dry run's inclusive until and scopeVersion
 *    back to refuse a changed set of removable links.
 * 2. **Pinned merges are excluded, not refused.** A pin is somebody's explicit
 *    decision; a filter that happens to catch one should not fail the whole
 *    batch, and it must not quietly overrule the person either. They are left
 *    alone and counted, and `allowPinned` (admin plus a reason) is the only way
 *    to include them.
 * 3. **"Not the same person" is asserted from the end state, not per link.**
 *    A batch that removes three of the four links holding two accounts together
 *    has not separated anybody, and an assertion between two identities of one
 *    member would read to the database's `links_reject_negated` trigger as
 *    "this member is not itself". So the assertions are worked out once, after
 *    every removal has landed.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import {
  anyEstimateDisproved,
  bulkUnlink,
  link as createLink,
  lockWorkspace,
  type MergedSegmentChange,
  type MergedTagChange,
  schema,
  type TenantTx,
  unlink,
} from '@ocmgr/db';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { MAX_BULK_UNDO } from './constants.js';
import { erasedIdentityGuard, erasedTwinIdentities } from './erasedGuard.js';
import {
  AuditGroupNotFoundError,
  BulkUndoTooLargeError,
  PreviewChangedError,
  RequestRefusedError,
} from './errors.js';
import {
  recordMembersMerged,
  recordMergedSegmentChanges,
  recordMergedTagChanges,
} from './events-hooks.js';
import { assertGraphMembersNotErased, erasedGraphMembers } from './graph-erasure.js';
import { captureSplitMembership, recordFinalSplits } from './graph-split-events.js';
import { NOTHING_RETURNED, returnLabels } from './label-returns.js';
import { recomputeProfiles } from './profiles.js';
import { nextSkipTime, resolveReviewItem, standingNotSameGroups } from './review-decide.js';
import { joinFollowUps, mergeFollowUps } from './segment-statuses.js';
import { type LinkView, type ListLinksOptions, linkFilter, listLinks, NOTHING } from './unmerge.js';

const { auditEvents, identities, links, negativeAssertions } = schema;

/** The selection: exactly `listLinks`'s filters, minus the paging. */
export type BulkUnmergeFilter = Omit<
  ListLinksOptions,
  'limit' | 'cursor' | 'order' | 'includeRemoved'
>;

export interface BulkUnmergeOptions {
  filter: BulkUnmergeFilter;
  scopeVersion?: string;
  by: Actor;
  /**
   * Required, unlike a single undo's.
   *
   * One merge undone with no reason is a row somebody can look at and work out.
   * Four hundred is an event, and the audit trail's answer to "why is this
   * community suddenly two thousand people bigger" should not be a blank.
   */
  reason: string;
  allowRelink?: boolean;
  /** Include pinned merges. Needs `admin` and, like a single undo, a reason. */
  allowPinned?: boolean;
  /** Count and preview; write nothing. */
  dryRun?: boolean;
  /** Rows in the preview a dry run returns. */
  previewLimit?: number;
  now?: Date;
}

export interface BulkUnmergeResult {
  /** The id the whole action answers to, and what `undoGroup` takes. Absent on a dry run. */
  groupId?: string;
  until?: string;
  scopeVersion?: string;
  dryRun: boolean;
  /** Merges the filter selected, pinned ones included. */
  selected: number;
  /** Merges actually removed. */
  removed: number;
  /** Selected but left alone because somebody pinned them. */
  pinned: number;
  /** Otherwise eligible links left intact because an endpoint is erased. */
  erased: number;
  /** Pairs the batch actually separated — the ones an assertion was written for. */
  separated: number;
  /** Members the batch touched, as they stand afterwards. */
  members: string[];
  /** A page of what would change (dry run) or did (real run), weakest first. */
  preview: LinkView[];
}

/** Every link id the filter selects, in a stable order. */
async function selectedLinkIds(
  tx: TenantTx,
  filter: BulkUnmergeFilter,
): Promise<{ id: string; pinned: boolean; a: string; b: string }[]> {
  const where = await linkFilter(tx, { ...filter, includeRemoved: false });
  if (where === NOTHING) return [];
  return tx
    .select({ id: links.id, pinned: links.pinned, a: links.aIdentityId, b: links.bIdentityId })
    .from(links)
    .where(where)
    .orderBy(links.confidence, links.id);
}

/** The member each of these identities is in *now*. */
async function membersOf(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const slice of chunk([...new Set(identityIds)])) {
    const rows = await tx
      .select({ id: identities.id, memberId: identities.memberId })
      .from(identities)
      .where(inArray(identities.id, slice));
    for (const r of rows) out.set(r.id, r.memberId);
  }
  return out;
}

/**
 * Write "these two are not the same person" for every pair the batch actually
 * separated, under the batch's own group id.
 *
 * One group id for the lot, as `splitIdentity`'s `withNegatives` already does,
 * because the thing a later undo has to revoke is *this action's* assertions
 * and nothing else. A pair that already carries an active assertion is left
 * alone: the table has no unique index on the pair, and a second row would
 * survive the revoke and go on blocking a merge nobody meant to block.
 */
async function assertPairsNotSame(
  tx: TenantTx,
  pairs: readonly { a: string; b: string }[],
  meta: { by: Actor; reason: string; groupId: string; now: Date; undoOf?: string },
): Promise<number> {
  let written = 0;
  const unique = new Map<string, { a: string; b: string }>();
  for (const { a, b } of pairs) {
    const [x, y] = a < b ? [a, b] : [b, a];
    unique.set(`${x}|${y}`, { a: x, b: y });
  }
  for (const slice of chunk([...unique.values()])) {
    // Every removal has already landed under the graph fence. Only the final
    // assertions are batched; graph changes and their audit rows stay ordered.
    const existing = await tx
      .select({ a: negativeAssertions.aIdentityId, b: negativeAssertions.bIdentityId })
      .from(negativeAssertions)
      .where(
        and(
          isNull(negativeAssertions.revokedAt),
          // A zipped UNNEST can repeat a stale tenant scan for every pair.
          // Exact scalar predicates retain point/bitmap index choices without
          // introducing that multiplying join.
          or(
            ...slice.map((pair) =>
              and(
                eq(negativeAssertions.aIdentityId, pair.a),
                eq(negativeAssertions.bIdentityId, pair.b),
              ),
            ),
          ),
        ),
      );
    const held = new Set(existing.map((p) => `${p.a}|${p.b}`));
    const wanted = slice.filter((p) => !held.has(`${p.a}|${p.b}`));
    if (wanted.length === 0) continue;
    const added = await tx
      .insert(negativeAssertions)
      .values(
        wanted.map((p) => ({
          aIdentityId: p.a,
          bIdentityId: p.b,
          authorType: meta.by.type,
          authorId: meta.by.id ?? null,
          ...(meta.reason === undefined ? {} : { reason: meta.reason }),
          groupId: meta.groupId,
          createdAt: meta.now,
        })),
      )
      .returning({ id: negativeAssertions.id });
    if (meta.undoOf !== undefined) {
      await tx.insert(auditEvents).values({
        actorType: meta.by.type,
        actorId: meta.by.id ?? null,
        action: 'negative_assertion.added',
        subjects: { assertionIds: added.map((row) => row.id) },
        before: { active: 0 },
        after: { active: added.length },
        ...(meta.reason === undefined ? {} : { reason: meta.reason }),
        groupId: meta.groupId,
        undoOf: meta.undoOf,
        createdAt: meta.now,
      });
    }
    written += wanted.length;
  }
  return written;
}

/**
 * The question `links_reject_negated` asks, asked *before* the insert.
 *
 * The trigger is a `BEFORE INSERT` that raises, and a raise inside a Postgres
 * transaction aborts the whole of it — so a single pair somebody has since
 * marked "not the same" would take four hundred restorable merges down with it,
 * and `undoGroup` would answer `INTERNAL` having done nothing. Asking first
 * turns that into one `skipped` row and a reversal that does the rest.
 *
 * It is the trigger's predicate, member for member, including the third arm:
 * an assertion recorded against this exact identity pair blocks the link even
 * when the two are already in one member.
 */
async function blockingAssertion(
  tx: TenantTx,
  aIdentityId: string,
  bIdentityId: string,
): Promise<boolean> {
  const bounded = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${identities}`, label: 'undo_identities' },
    { select: sql`select id from ${negativeAssertions}`, label: 'undo_negatives' },
  ]);
  // Correlate both key columns to the assertion. A constant workspace alone
  // lets the stale planner repeat a whole-tenant range for every endpoint.
  const endpoints = bounded
    ? sql`join lateral (select member_id from ${identities}
        where workspace_id=n.workspace_id and id=n.a_identity_id offset 0) ia on true
      join lateral (select member_id from ${identities}
        where workspace_id=n.workspace_id and id=n.b_identity_id offset 0) ib on true`
    : sql`join ${identities} ia on ia.id = n.a_identity_id
      join ${identities} ib on ib.id = n.b_identity_id`;
  const { rows } = await tx.execute<{ id: string }>(sql`
    select n.id
    from ${negativeAssertions} n
    ${endpoints}
    where n.revoked_at is null
      and (
        (ia.member_id = (select member_id from ${identities} where id = ${aIdentityId}::uuid)
         and ib.member_id = (select member_id from ${identities} where id = ${bIdentityId}::uuid))
        or
        (ia.member_id = (select member_id from ${identities} where id = ${bIdentityId}::uuid)
         and ib.member_id = (select member_id from ${identities} where id = ${aIdentityId}::uuid))
        or (n.a_identity_id = ${aIdentityId}::uuid and n.b_identity_id = ${bIdentityId}::uuid)
        or (n.a_identity_id = ${bIdentityId}::uuid and n.b_identity_id = ${aIdentityId}::uuid)
      )
    limit 1
  `);
  return rows.length > 0;
}

/**
 * Undo every merge the filter selects, as one action.
 *
 * The order of operations is the reason this is not a loop over `unmergeLink`:
 * the removals all land first, under one lock and one group id, and only then
 * is the graph asked which pairs actually came apart. Asking per link would
 * assert that two accounts are different people on the strength of a removal
 * that three later removals in the same batch had not happened yet.
 */
export async function bulkUnmerge(
  tx: TenantTx,
  options: BulkUnmergeOptions,
): Promise<BulkUnmergeResult> {
  if (options.dryRun && options.scopeVersion !== undefined)
    throw new RequestRefusedError('USAGE', 'Use scope_version only when confirming a bulk undo.');
  // The schema accepts "  "; an empty reason is a USAGE error, not INTERNAL.
  const reason = options.reason.trim();
  if (reason === '') {
    throw new RequestRefusedError(
      'USAGE',
      'a bulk undo needs a reason: it is the only thing the audit trail can say about why several hundred merges disappeared',
    );
  }
  // First, as every cluster mutation requires: the reads below are of rows this
  // transaction is about to write.
  await lockWorkspace(tx, 'exclusive', 'members.bulk.unmerge');
  const now = options.now ?? new Date();

  const filter = { ...options.filter };
  if (options.dryRun && filter.until === undefined) {
    // now() predates the lock wait. Never pass the inclusive bound through JS Date.
    const clock = await tx.execute<{ at: string }>(sql`
      select ${instantKey(sql`clock_timestamp()`)} as at`);
    const at = clock.rows[0]?.at;
    if (!at) throw new Error('Missing database clock');
    filter.until = at;
  }
  const all = await selectedLinkIds(tx, filter);
  // Pinned merges are excluded rather than refused (see the file header), and
  // the count is reported so a caller can say "and four we left alone" instead
  // of silently doing less than it was asked to.
  const currentMembers = await membersOf(
    tx,
    all.flatMap((l) => [l.a, l.b]),
  );
  const erasedMembers = await erasedGraphMembers(tx, currentMembers.values());
  const touchesErased = (l: (typeof all)[number]) =>
    erasedMembers.has(currentMembers.get(l.a) ?? '') ||
    erasedMembers.has(currentMembers.get(l.b) ?? '');
  const eligible = options.allowPinned === true ? all : all.filter((l) => !l.pinned);
  const pinned = all.length - eligible.length;
  const erased = eligible.filter(touchesErased).length;
  const targets = eligible.filter((l) => !touchesErased(l));
  // A stale confirmation must not disclose even the new count. A fresh
  // preview still reports the size limit. Pin policy acts via membership,
  // while allowRelink only affects the assertions after removal.
  const review: Pick<BulkUnmergeResult, 'scopeVersion' | 'until'> = {};
  if (options.dryRun || options.scopeVersion !== undefined) {
    // UUIDs have fixed width. Sort a copy to preserve weakest-first preview order.
    const ids = targets.map((t) => t.id).sort();
    const version = createHash('sha256').update(ids.join('')).digest('hex');
    if (options.scopeVersion !== undefined && options.scopeVersion !== version)
      throw new PreviewChangedError();
    if (options.dryRun && filter.until !== undefined) {
      review.until = filter.until;
      review.scopeVersion = version;
    }
  }
  if (targets.length > MAX_BULK_UNDO) throw new BulkUndoTooLargeError(targets.length);

  const previewLimit = Math.max(1, Math.min(options.previewLimit ?? 25, 200));
  /*
   * Open links only, on both runs, because both are read *here* — before
   * anything has been removed — and every row this call will touch is still
   * open at this point. Including removed ones would fill the page a real run
   * reports with merges an *earlier* action took away: they match the filter,
   * they are the weakest rows there are, and this run did not touch them.
   */
  const preview =
    targets.length === 0
      ? []
      : (
          await listLinks(
            tx,
            {
              ...filter,
              includeRemoved: false,
              order: 'weakest',
              limit: previewLimit,
            },
            targets.slice(0, previewLimit).map((t) => t.id),
          )
        ).links;

  if (targets.length === 0) {
    return {
      ...review,
      dryRun: options.dryRun === true,
      selected: all.length,
      removed: 0,
      pinned,
      erased,
      separated: 0,
      members: [],
      preview,
    };
  }

  // The pairs, read before anything is removed: afterwards the rows still say
  // which two accounts they held, but the *order* the batch ran in is gone.
  const pairs: { a: string; b: string }[] = [];
  for (const slice of chunk(targets.map((t) => t.id))) {
    const rows = await tx
      .select({ a: links.aIdentityId, b: links.bIdentityId })
      .from(links)
      .where(inArray(links.id, slice));
    pairs.push(...rows);
  }
  const involved = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
  const before = await membersOf(tx, involved);
  await assertGraphMembersNotErased(tx, before.values());
  if (options.dryRun === true) {
    return {
      ...review,
      dryRun: true,
      selected: all.length,
      removed: 0,
      pinned,
      erased,
      separated: 0,
      members: [],
      preview,
    };
  }

  const groupId = randomUUID();
  const splitBefore = await captureSplitMembership(tx, before.values());
  const { results } = await bulkUnlink(
    tx,
    targets.map((t) => t.id),
    { by: options.by, reason, groupId, now, labelsLater: true },
  );
  const returned = await returnLabels(tx, splitBefore, { now, groupId });
  const removed = results.filter((r) => r.auditIds.length > 0).length;

  const after = await membersOf(tx, involved);
  const separatedPairs = pairs.filter((p) => {
    const a = after.get(p.a);
    const b = after.get(p.b);
    return a !== undefined && b !== undefined && a !== b;
  });
  if (options.allowRelink === true)
    await reopenSeparatedReviews(tx, separatedPairs, options.by, splitBefore);
  if (options.allowRelink !== true && separatedPairs.length > 0) {
    await assertPairsNotSame(tx, separatedPairs, { by: options.by, reason, groupId, now });
  }

  /*
   * `member.split` (ADR 0017), once per member the batch actually broke up.
   *
   * Per *member* rather than per link: a member that lost six links and came
   * apart into three people is one change of shape, and six events describing
   * intermediate states the graph was never in is what `recordMembersMerged`
   * exists to avoid on the other side of the same operation.
   */
  await recordFinalSplits(tx, splitBefore, options.allowRelink !== true);

  const members = [...new Set([...before.values(), ...after.values()])];
  if (separatedPairs.length > 0)
    await recomputeProfiles(tx, members, {
      membershipChanged: true,
      mergeFollowUps: returned.followUps,
    });
  await returned.announce();
  return {
    groupId,
    dryRun: false,
    selected: all.length,
    removed,
    pinned,
    erased,
    separated: separatedPairs.length,
    members,
    preview,
  };
}

// ---------------------------------------------------------------------------
// Taking the bulk action back
// ---------------------------------------------------------------------------

export interface UndoGroupResult {
  /** The action that was reversed. */
  undoneGroupId: string;
  /** The id *this* reversal answers to, so it can be reversed in turn. */
  groupId: string;
  /** A receipt for an attempt with no reversible changes. */
  unchanged?: true;
  reviewsChanged?: number;
  skippedReviewItemIds?: string[];
  /** Merges put back. */
  relinked: number;
  /** Merges taken away again — a group that was itself an undo. */
  removed: number;
  /** "Not the same person" assertions this reversal revoked. */
  revoked: number;
  /** Rows of the group nothing could be done about, with why. */
  skipped: { linkId: string; reason: string }[];
  members: string[];
}

interface GroupRow {
  id: string;
  action: string;
  subjects: Record<string, unknown>;
}

const subjectId = (row: GroupRow, key: string): string | undefined => {
  const v = row.subjects[key];
  return typeof v === 'string' ? v : undefined;
};

/** The workspace lock serializes decisions. Only reverse the version that this
 * event wrote, even if the item has since been skipped a second time. */
async function reverseSkip(
  tx: TenantTx,
  row: GroupRow,
  reviewItemId: string,
  meta: { by: Actor; reason: string; groupId: string; now: Date },
): Promise<boolean> {
  const { reviewItems } = schema;
  const [item] = await tx
    .select({
      a: reviewItems.aIdentityId,
      b: reviewItems.bIdentityId,
      status: reviewItems.status,
      score: reviewItems.score,
      updatedAt: reviewItems.updatedAt,
      beforeStatus: sql<string | null>`${auditEvents.before}->>'status'`,
      afterStatus: sql<string | null>`${auditEvents.after}->>'status'`,
    })
    .from(reviewItems)
    .innerJoin(auditEvents, eq(auditEvents.id, row.id))
    .where(and(eq(reviewItems.id, reviewItemId), eq(reviewItems.updatedAt, auditEvents.createdAt)));
  if (!item || item.status !== item.afterStatus) return false;
  const previous = schema.REVIEW_STATUSES.find((status) => status === item.beforeStatus);
  if (!previous) return false;
  const endpoints = [item.a, item.b];
  const members = await membersOf(tx, endpoints);
  const aMember = members.get(item.a);
  const bMember = members.get(item.b);
  // `standingNotSameGroups`, as a decision asks it, rather than
  // `blockingAssertion`: that one reads every assertion in the workspace per
  // pair, and a batch can hold 500 skips under the workspace lock.
  if (
    aMember === undefined ||
    bMember === undefined ||
    aMember === bMember ||
    (await erasedGraphMembers(tx, members.values())).size > 0 ||
    (await erasedTwinIdentities(tx, endpoints)).size > 0 ||
    (await standingNotSameGroups(tx, aMember, bMember)).length > 0
  )
    return false;

  const { by, groupId, reason } = meta;
  if (row.action === 'review.skip_undone') {
    // Use the normal decision path for redo, including its history and event.
    await resolveReviewItem(tx, {
      reviewItemId,
      decision: 'skip',
      actor: by,
      groupId,
      now: meta.now,
      reason,
      undoOf: row.id,
    });
  } else {
    const now = nextSkipTime(meta.now, item.updatedAt);
    await tx
      .update(reviewItems)
      .set({ status: previous, skippedAtScore: null, updatedAt: now })
      .where(eq(reviewItems.id, reviewItemId));
    await tx.insert(auditEvents).values({
      actorType: by.type,
      actorId: by.id ?? null,
      action: 'review.skip_undone',
      subjects: { reviewItemId, aIdentityId: item.a, bIdentityId: item.b },
      before: { status: item.status, score: item.score },
      after: { status: previous },
      undoOf: row.id,
      reason,
      groupId,
      createdAt: now,
    });
  }
  return true;
}

/**
 * Reverse everything one group id names.
 *
 * The group's rows say what happened, so reversing them needs no memory of what
 * the graph looked like: a `link.removed` is put back by linking the pair
 * again, and a `link.added` — which is what a *previous* `undoGroup` wrote — is
 * taken away again. That symmetry is the whole point: undo, undo of the undo,
 * and undo of that are one function, and a person who clicked the big button
 * twice is not stranded.
 *
 * Two things happen before any link is written. The batch's own negative
 * assertions are revoked, because the database refuses a link between members
 * an assertion covers and the assertions were written *by the thing being
 * undone*. And a new group id is minted, so this reversal is itself one action
 * with one name.
 *
 * A pair that has been merged again since — by hand, or by a later match run —
 * is skipped rather than duplicated: `links_open_pair_key` is unique over open
 * links, and the graph already says what this was trying to say.
 */
export async function undoGroup(
  tx: TenantTx,
  undoneGroupId: string,
  meta: { by: Actor; reason?: string; allowRelink?: boolean; now?: Date },
): Promise<UndoGroupResult> {
  await lockWorkspace(tx, 'exclusive', 'members.bulk.undo');
  const now = meta.now ?? new Date();
  const rows = (await tx
    .select({ id: auditEvents.id, action: auditEvents.action, subjects: auditEvents.subjects })
    .from(auditEvents)
    .where(eq(auditEvents.groupId, undoneGroupId))
    .orderBy(auditEvents.createdAt, auditEvents.id)) as GroupRow[];
  if (rows.length === 0) throw new AuditGroupNotFoundError(undoneGroupId);

  const groupId = randomUUID();
  const reason = meta.reason ?? `Undo of ${undoneGroupId}`;
  const revokedRows = await tx
    .update(negativeAssertions)
    .set({ revokedAt: now })
    .where(and(eq(negativeAssertions.groupId, undoneGroupId), isNull(negativeAssertions.revokedAt)))
    .returning({ id: negativeAssertions.id });
  if (revokedRows.length > 0) {
    await tx.insert(auditEvents).values({
      actorType: meta.by.type,
      actorId: meta.by.id ?? null,
      action: 'negative_assertion.revoked',
      subjects: { assertionIds: revokedRows.map((row) => row.id), undoneGroupId },
      before: { active: revokedRows.length },
      after: { active: 0 },
      reason,
      groupId,
      createdAt: now,
    });
  }

  const skipped: { linkId: string; reason: string }[] = [];
  const erasedLinkPairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const touched = new Set<string>();
  const merged: { survivor: string; loser: string; method: string; linkId?: string }[] = [];
  const segmentChanges: MergedSegmentChange[] = [];
  const tagChanges: MergedTagChange[] = [];
  /** Pairs this reversal removed a link from. */
  const removedPairs: { a: string; b: string }[] = [];
  // Snapshot complete source members before the first mutation. A later
  // removal can act on an intermediate component created by an earlier one.
  const removalMembers = new Set<string>();
  for (const ids of chunk(
    rows
      .filter((row) => row.action === 'link.added')
      .flatMap((row) => {
        const id = subjectId(row, 'linkId');
        return id === undefined ? [] : [id];
      }),
  )) {
    const endpoints = await tx
      .select({ a: links.aIdentityId, b: links.bIdentityId })
      .from(links)
      .where(inArray(links.id, ids));
    for (const member of (
      await membersOf(
        tx,
        endpoints.flatMap((row) => [row.a, row.b]),
      )
    ).values())
      removalMembers.add(member);
  }
  const splitBefore = await captureSplitMembership(tx, removalMembers);
  let relinked = 0;
  let removed = 0;
  let reviewsChanged = 0;
  const skippedReviewItemIds: string[] = [];

  for (const row of rows) {
    if (
      (row.action === 'review.decided' && row.subjects.decision === 'skip') ||
      row.action === 'review.skip_undone'
    ) {
      const id = subjectId(row, 'reviewItemId');
      if (id && (await reverseSkip(tx, row, id, { by: meta.by, groupId, reason, now })))
        reviewsChanged++;
      else if (id) skippedReviewItemIds.push(id);
      continue;
    }
    const linkId = subjectId(row, 'linkId');
    if (linkId === undefined) continue;
    const [original] = await tx.select().from(links).where(eq(links.id, linkId)).limit(1);
    if (original === undefined) {
      skipped.push({ linkId, reason: 'that merge is no longer in this workspace' });
      continue;
    }
    if (row.action === 'link.removed' || row.action === 'link.added') {
      const members = await membersOf(tx, [original.aIdentityId, original.bIdentityId]);
      if ((await erasedGraphMembers(tx, members.values())).size > 0) {
        erasedLinkPairs.add(pairKey(original.aIdentityId, original.bIdentityId));
        skipped.push({ linkId, reason: 'an account belongs to an erased member' });
        continue;
      }
    }

    if (row.action === 'link.removed') {
      // A twin can be erased while its holder remains live. Restoring a link
      // through that account is a new merge decision, just like review/manual
      // linking, and cannot use an erased endpoint. Removing existing links
      // remains allowed so live accounts can be split away from valueless twins.
      if ((await erasedTwinIdentities(tx, [original.aIdentityId, original.bIdentityId])).size > 0) {
        erasedLinkPairs.add(pairKey(original.aIdentityId, original.bIdentityId));
        skipped.push({ linkId, reason: 'an account was erased on another member' });
        continue;
      }
      const [open] = await tx
        .select({ id: links.id })
        .from(links)
        .where(
          and(
            isNull(links.removedAt),
            or(
              and(
                eq(links.aIdentityId, original.aIdentityId),
                eq(links.bIdentityId, original.bIdentityId),
              ),
              and(
                eq(links.aIdentityId, original.bIdentityId),
                eq(links.bIdentityId, original.aIdentityId),
              ),
            ),
          ),
        )
        .limit(1);
      if (open !== undefined) {
        skipped.push({ linkId, reason: 'those accounts are merged again already' });
        continue;
      }
      /*
       * Somebody has said, since, that these two are not the same people —
       * with a decision of their own, so not an assertion this reversal
       * revoked. The database would refuse the link and take the whole
       * transaction with it, so the pair is skipped and named instead: a
       * reversal that restores 399 of 400 and says which one it could not is
       * worth far more than one that restores none.
       */
      if (await blockingAssertion(tx, original.aIdentityId, original.bIdentityId)) {
        skipped.push({
          linkId,
          reason: 'somebody has since said those accounts are not the same person',
        });
        continue;
      }
      const sides = await membersOf(tx, [original.aIdentityId, original.bIdentityId]);
      const fromA = sides.get(original.aIdentityId);
      const fromB = sides.get(original.bIdentityId);
      /*
       * A new link row rather than clearing `removed_at` on the old one.
       *
       * The removal is a fact that happened and stays on the row that records
       * it; re-merging is a second fact, with its own actor, its own time and
       * `undo_of` naming the removal it reverses. Un-removing would leave an
       * audit trail describing a removal of a link that is not removed.
       */
      const applied = await createLink(tx, original.aIdentityId, original.bIdentityId, {
        confidence: original.confidence,
        method: original.method as 'manual',
        evidence: {
          ...(original.evidence as Record<string, unknown>),
          restored_from: linkId,
          restored_group: undoneGroupId,
          ...(meta.reason === undefined ? {} : { reason: meta.reason }),
        },
        createdBy: meta.by,
        ...(meta.reason === undefined ? {} : { reason: meta.reason }),
        pinned: original.pinned,
        groupId,
        undoOf: row.id,
        now,
      });
      tagChanges.push(...(applied.tagChanges ?? []));
      for (const change of applied.segmentChanges ?? []) segmentChanges.push(change);
      relinked += 1;
      for (const id of [fromA, fromB]) if (id !== undefined) touched.add(id);
      const after = await membersOf(tx, [original.aIdentityId, original.bIdentityId]);
      const survivor = after.get(original.aIdentityId);
      if (survivor !== undefined) {
        touched.add(survivor);
        for (const loser of [fromA, fromB]) {
          if (loser !== undefined && loser !== survivor) {
            // The link this reversal made, not the removed one it restores:
            // a subscriber reading `link_id` looks up the merge that holds.
            merged.push({ survivor, loser, method: original.method, linkId: applied.linkId });
          }
        }
      }
      continue;
    }

    if (row.action === 'link.added') {
      if (original.removedAt !== null) {
        skipped.push({ linkId, reason: 'that merge has already been undone' });
        continue;
      }
      const sides = await membersOf(tx, [original.aIdentityId, original.bIdentityId]);
      for (const id of sides.values()) touched.add(id);
      await unlink(tx, linkId, {
        by: meta.by,
        reason: meta.reason ?? `Undo of ${undoneGroupId}`,
        groupId,
        undoOf: row.id,
        now,
        labelsLater: true,
      });
      removed += 1;
      /*
       * The pair, and where it stood *before* this reversal touched it. The
       * assertion is not written here: property 3 of this file's header applies
       * to a reversal exactly as it applies to the batch it reverses. A member
       * held together by a triangle of links comes apart only on the third
       * removal, and asking after each one writes an assertion for that pair
       * alone — leaving the other two free for the next `match --all` to merge
       * straight back, which is the reversal quietly not sticking.
       */
      removedPairs.push({ a: original.aIdentityId, b: original.bIdentityId });
    }
  }

  // Restore explicit revocations after all link removals: a mixed reversal can
  // first need to separate these accounts. New rows preserve the old revocation
  // and give this action its own assertions, which the next undo can revoke.
  let restoredAssertions = 0;
  for (const row of rows) {
    if (row.action !== 'negative_assertion.revoked') continue;
    const ids = row.subjects.assertionIds;
    if (!Array.isArray(ids)) continue;
    for (const slice of chunk(ids.filter((id): id is string => typeof id === 'string'))) {
      const assertions = await tx
        .select({ a: negativeAssertions.aIdentityId, b: negativeAssertions.bIdentityId })
        .from(negativeAssertions)
        .where(inArray(negativeAssertions.id, slice));
      // An erased link skipped above cannot be reversed through its companion
      // assertion either. Independent assertion-only reversals still refuse an
      // erased endpoint and roll back, as explicit review decisions do.
      const restorable = assertions.filter((pair) => !erasedLinkPairs.has(pairKey(pair.a, pair.b)));
      if (restorable.length === 0) continue;
      const current = await membersOf(
        tx,
        restorable.flatMap((pair) => [pair.a, pair.b]),
      );
      await assertGraphMembersNotErased(tx, current.values());
      await erasedIdentityGuard(
        tx,
        restorable.flatMap((pair) => [pair.a, pair.b]),
      );
      if (restorable.some((pair) => current.get(pair.a) === current.get(pair.b))) {
        throw new RequestRefusedError(
          'CONFLICT',
          'Cannot restore a not-same assertion between accounts that are now merged.',
          'Split those accounts before reversing this assertion revocation.',
        );
      }
      restoredAssertions += await assertPairsNotSame(tx, restorable, {
        by: meta.by,
        reason,
        groupId,
        now,
        undoOf: row.id,
      });
    }
  }

  let returned = NOTHING_RETURNED;
  // Now that every removal in the group has landed, ask the graph which pairs
  // actually came apart — once, from the end state.
  if (removedPairs.length > 0) {
    const involved = [...new Set(removedPairs.flatMap((p) => [p.a, p.b]))];
    const after = await membersOf(tx, involved);
    for (const id of after.values()) touched.add(id);
    returned = await returnLabels(tx, splitBefore, { now, groupId });
    const separated = removedPairs.filter((p) => {
      const a = after.get(p.a);
      const b = after.get(p.b);
      return a !== undefined && b !== undefined && a !== b;
    });
    if (meta.allowRelink === true)
      await reopenSeparatedReviews(tx, separated, meta.by, splitBefore);
    if (meta.allowRelink !== true && separated.length > 0) {
      await assertPairsNotSame(tx, separated, {
        by: meta.by,
        reason: meta.reason ?? `Undo of ${undoneGroupId}`,
        groupId,
        now,
      });
    }
    // `member.split` once per member the reversal broke up, as `bulkUnmerge`
    // does on the other side of the same operation.
    await recordFinalSplits(tx, splitBefore, meta.allowRelink !== true);
  }

  await recordMergedSegmentChanges(tx, segmentChanges);
  await recordMergedTagChanges(tx, tagChanges);
  if (relinked > 0 || removed > 0)
    await recomputeProfiles(tx, [...touched], {
      membershipChanged: true,
      mergeFollowUps: joinFollowUps(returned.followUps, mergeFollowUps(segmentChanges, merged)),
    });
  await returned.announce();
  await recordMembersMerged(tx, merged, now);

  // A retry can find every link already restored. Keep the required group id
  // usable without pointing it at changes made by a different request. The row
  // names no account, so erasure could not find a typed reason on it: it has none.
  const unchanged =
    removed === 0 &&
    relinked === 0 &&
    reviewsChanged === 0 &&
    revokedRows.length === 0 &&
    restoredAssertions === 0;
  if (unchanged) {
    await tx.insert(auditEvents).values({
      actorType: meta.by.type,
      actorId: meta.by.id ?? null,
      action: 'bulk.undo_skipped',
      subjects: { undoneGroupId },
      groupId,
      createdAt: now,
    });
  }
  return {
    undoneGroupId,
    groupId,
    ...(unchanged ? { unchanged: true } : {}),
    ...(reviewsChanged || skippedReviewItemIds.length
      ? { reviewsChanged, skippedReviewItemIds }
      : {}),
    relinked,
    removed,
    revoked: revokedRows.length,
    skipped,
    members: [...touched],
  };
}

/** How many merges a filter selects, without listing them. Used by the confirm. */
export async function countLinks(tx: TenantTx, filter: BulkUnmergeFilter): Promise<number> {
  const where = await linkFilter(tx, { ...filter, includeRemoved: false });
  if (where === NOTHING) return 0;
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(links).where(where);
  return row?.n ?? 0;
}

export { MAX_BULK_UNDO } from './constants.js';
export { AuditGroupNotFoundError, BulkUndoTooLargeError } from './errors.js';
