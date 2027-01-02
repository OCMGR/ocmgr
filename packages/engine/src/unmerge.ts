import { z } from 'zod';
import { AUDIT_ACTIONS } from './audit-actions.js';
import {
  accountLinkSql,
  carrierConnectionIds,
  carrierIdentitySql,
  linkCarrier,
} from './carriers.js';
import { MergeMembersInputError } from './errors.js';
import { ActorFilterValidation } from './query-enums.js';
import { captureAccountCounts } from './segment-transition-details.js';
/**
 * Unmerge: taking a merge back, and finding the ones worth taking back.
 *
 * Every merge is a link row with an actor, a method, a confidence and the
 * evidence the scorer recorded; `unlink` soft-removes one and re-splits its
 * member into components; `splitIdentity` pulls a single account out of a
 * member and can assert it is not any of its former siblings (ADR 0016,
 * `@ocmgr/db`). The three reads and two writes let a person find a wrong merge
 * and undo it themselves.
 *
 * The reads exist because "undo this merge" is only self-service if you can see
 * what to undo. `listLinks` orders by lowest confidence first on purpose: the
 * auto-merges most likely to be wrong are the ones the matcher was least sure
 * about, so a customer auditing a week of ingestion reads down the list until
 * the merges stop looking suspicious and stops there.
 *
 * The writes return what actually changed — which members exist afterwards,
 * which identities moved — rather than an acknowledgement, because the caller
 * is usually about to tell somebody what it did.
 */

import { randomUUID } from 'node:crypto';
import { usesOAuthInstanceApp } from '@ocmgr/connector-oauth';
import { type Actor, type ConnectionHealth, preciseIsoTimestamp, VerifyResult } from '@ocmgr/core';
import {
  clockNow,
  inSet,
  lockWorkspace,
  schema,
  splitIdentity,
  type TenantTx,
  unlink,
} from '@ocmgr/db';
import { ProviderId } from '@ocmgr/enrichment-core';
import { enrichmentMapping } from '@ocmgr/enrichment-mcp';
import {
  and,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { chunk } from './chunk.js';
import { snapshotCredentialReader } from './credentials.js';
import { RevealSurface } from './email-reveal-audit.js';
import { enrichmentSignInMode } from './enrichment-credentials.js';
import { erasedIdentities, notErasedIdentitySql } from './erasedGuard.js';
import { IdentityNotFoundError, LinkNotFoundError, PinnedLinkError } from './errors.js';
import { isProvenanceConnection } from './fragments.js';
import { assertGraphMembersNotErased } from './graph-erasure.js';
import { captureSplitMembership, recordFinalSplits } from './graph-split-events.js';
import { gatewayRotationStatus } from './hookdeck.js';
import { failedAt, replayedAfterFailure } from './inbound-replays.js';
import { instantKey, parseInstantBound } from './instant.js';
import { returnLabels } from './label-returns.js';
import { resolveMemberId, resolveMemberIds } from './member-resolution.js';
import { PIECE_WALK_WARNING_KEY, pieceSourceFailed } from './piece-store.js';
import { recomputeProfiles } from './profiles.js';
import { clampLimit, decodeCursor, encodeCursor } from './query-helpers.js';
import { reviewSavepoint } from './review-decide.js';
import { accountLabel, maskEmailsIn } from './review-export.js';
import { IMPORT_RESTART_REQUIRED, importRestartRequired } from './run-error.js';
import { isZeroPageClose, NOT_ZERO_PAGE_CLOSE } from './runs.js';
import type { SetupRuntime } from './setup.js';
import { missingSetupInputs, slackInstanceOffered } from './setup-inputs.js';
import { sourceHealth } from './source-health.js';

const { auditEvents, connections, identities, links, negativeAssertions } = schema;

// ---------------------------------------------------------------------------
// Reading links
// ---------------------------------------------------------------------------

export interface LinkActor {
  via?: Record<string, unknown>;
  type: string;
  id?: string;
}

export interface LinkView {
  linkId: string;
  memberId: string;
  aIdentityId: string;
  bIdentityId: string;
  /** `source:externalId` for each side — the form evidence lines already use. */
  aLabel: string;
  bLabel: string;
  confidence: number;
  method: string;
  pinned: boolean;
  createdBy: LinkActor;
  createdAt: string;
  removedAt?: string;
  removedBy?: LinkActor;
  reason?: string;
  mergeReason?: string;
  removalReason?: string;
  /** One line per fact the scorer recorded when the link was made. */
  evidence: string[];
}

export interface ListLinksOptions {
  /** Only links holding this member together. Tombstones follow to the survivor. */
  memberId?: string;
  /** `system` for auto-merges, `user` for a person's decisions, `import`, `api`. */
  createdBy?: string;
  /** `deterministic`, `probabilistic`, `manual`, … as `links.method` records it. */
  method?: string;
  /** Only links created at or after this instant (ISO 8601). */
  since?: string;
  /**
   * Only links created at or before this instant (ISO 8601).
   *
   * The other end of `since`, and the one a bulk undo needs: "everything last
   * night's run did" is a window, and a filter open at the top would also
   * catch every merge a person has made by hand since.
   */
  until?: string;
  /**
   * Only links with an account from this connection on either side.
   *
   * This is how "undo what that CSV import merged" is actually spelled. A link
   * carries no run id — it is made by the matcher some time *after* an ingest,
   * from keys the ingest wrote — so the honest selection for an import is its
   * connection plus a window, and inventing a `links.ingest_run_id` would be a
   * column that lied on every link the matcher made from two sources at once.
   */
  connectionId?: string;
  /** Only links at or below this confidence — the auto-merges worth auditing. */
  maxConfidence?: number;
  /** Include links already removed, so an undo is visible as well as undoable. */
  includeRemoved?: boolean;
  /**
   * `weakest` is lowest confidence first, which is the review order; `newest` is
   * most recent first, which is the "what did last night's run do" order.
   */
  order?: 'weakest' | 'newest';
  limit?: number;
  cursor?: string;
}

export interface ListLinksResult {
  links: LinkView[];
  total: number;
  nextCursor?: string;
}

const actorOf = (type: string | null, id: string | null): LinkActor | undefined =>
  type === null ? undefined : { type, ...(id === null ? {} : { id }) };

/**
 * A filter that selects nothing, told apart from "no filter at all".
 *
 * `and()` of zero conditions is `undefined`, which is every row — so a filter
 * that narrowed to an empty set (a member with no identities, a connection with
 * none) has to say so with something other than "no conditions". A sentinel
 * rather than a `false` condition because the callers want to skip the query
 * entirely, not run one that is guaranteed to return nothing.
 */
export const NOTHING = Symbol('selects no links');

/**
 * The `where` behind `listLinks`, `countLinks` and the bulk undo's selection.
 *
 * One builder, so "the rows the dry run counted" and "the rows the undo
 * removes" cannot be two different questions — which is the failure mode a
 * bulk action can least afford.
 */
export async function linkFilter(
  tx: TenantTx,
  options: ListLinksOptions,
): Promise<SQL | undefined | typeof NOTHING> {
  const { createdBy } = ActorFilterValidation.parse(options);
  const conditions: SQL[] = [accountLinkSql(sql`${links}`)];
  if (options.includeRemoved !== true) conditions.push(isNull(links.removedAt) as SQL);
  if (createdBy !== undefined) {
    conditions.push(eq(links.createdByType, createdBy));
  }
  if (options.method !== undefined) conditions.push(eq(links.method, options.method));
  if (options.since !== undefined) {
    conditions.push(
      sql`${links.createdAt} >= ${parseInstantBound('since', options.since)}::timestamptz`,
    );
  }
  if (options.until !== undefined) {
    conditions.push(
      sql`${links.createdAt} <= ${parseInstantBound('until', options.until)}::timestamptz`,
    );
  }
  if (options.maxConfidence !== undefined) {
    conditions.push(lte(links.confidence, options.maxConfidence));
  }
  if (options.memberId !== undefined) {
    const resolved = await resolveMemberId(tx, options.memberId);
    const own = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(eq(identities.memberId, resolved));
    const ids = own.map((i) => i.id);
    // A member with no identities has no links, and an empty `in ()` is an
    // error in some drivers rather than an empty result. Say so directly.
    if (ids.length === 0) return NOTHING;
    // Registration histories can exceed the protocol's 65,535 parameter cap.
    // Bind each endpoint's UUID set once, rather than one placeholder per ID.
    conditions.push(sql`(${links.aIdentityId} = any(${sql.param(ids)}::uuid[])
      or ${links.bIdentityId} = any(${sql.param(ids)}::uuid[]))`);
  }
  if (options.connectionId !== undefined) {
    // A subquery rather than a join: a link matches when *either* side came
    // from the connection, and joining twice to say that would double every
    // row a `count(*)` then counted.
    conditions.push(sql`(
      exists (select 1 from ${identities} i
              where i.id = ${links.aIdentityId} and i.connection_id = ${options.connectionId}::uuid)
      or exists (select 1 from ${identities} i
                 where i.id = ${links.bIdentityId} and i.connection_id = ${options.connectionId}::uuid)
    )`);
  }
  return conditions.length === 0 ? undefined : and(...conditions);
}

/**
 * `evidence.evidence` is the scorer's line list; anything else is not shown.
 * The lines quote the values a link was made on ("verified email
 * ada@example.com on …"), so addresses are masked as `explain_link` and the
 * review queue mask them: this is a read-scope listing of every merge.
 */
function evidenceLines(blob: unknown): string[] {
  if (typeof blob !== 'object' || blob === null) return [];
  const lines = (blob as { evidence?: unknown }).evidence;
  return Array.isArray(lines)
    ? lines.filter((l): l is string => typeof l === 'string').map(maskEmailsIn)
    : [];
}

/**
 * Links, filtered and ordered, with both sides labelled.
 *
 * The member id on each row is the member the *a* side currently belongs to.
 * For an open link that is the merged member, which is what a caller wants; for
 * a removed one it is wherever the a side ended up, which is the honest answer
 * to "where did this go".
 */
export async function listLinks(
  tx: TenantTx,
  options: ListLinksOptions = {},
  /** Internal bulk preview: hydrate only the already selected mutable links. */
  onlyIds?: readonly string[],
): Promise<ListLinksResult> {
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);

  const filter = await linkFilter(tx, options);
  if (filter === NOTHING || onlyIds?.length === 0) return { links: [], total: 0 };
  const where = onlyIds === undefined ? filter : and(filter, inArray(links.id, [...onlyIds]));

  const [counted] = await tx.select({ n: sql<number>`count(*)::int` }).from(links).where(where);
  const total = counted?.n ?? 0;

  const rows = await tx
    .select({
      ...getTableColumns(links),
      createdAt: instantKey(sql`${links.createdAt}`),
      removedAt: instantKey(sql`${links.removedAt}`),
    })
    .from(links)
    .where(where)
    .orderBy(
      options.order === 'newest' ? desc(links.createdAt) : links.confidence,
      // A stable tiebreak, so paging a run of equal-confidence links does not
      // show the same row twice and skip another.
      links.id,
    )
    .limit(limit)
    .offset(offset);

  const involved = [...new Set(rows.flatMap((r) => [r.aIdentityId, r.bIdentityId]))];
  const labels = new Map<string, { label: string; memberId: string }>();
  for (const slice of chunk(involved)) {
    const found = await tx
      .select({
        id: identities.id,
        source: identities.sourceKind,
        externalId: identities.externalId,
        memberId: identities.memberId,
      })
      .from(identities)
      .where(inArray(identities.id, slice));
    for (const i of found) {
      labels.set(i.id, { label: accountLabel(i.source, i.externalId), memberId: i.memberId });
    }
  }
  // Erasure clears `links.evidence` (migration 0159); a link naming an erased
  // account withholds its lines here as well, as `explainMember` does.
  const erased = await erasedIdentities(tx, involved);

  return {
    links: rows.map((row) => {
      const a = labels.get(row.aIdentityId);
      const b = labels.get(row.bIdentityId);
      const removedBy = actorOf(row.removedByType, row.removedById);
      const storedReason = (row.evidence as { reason?: unknown } | null)?.reason;
      const withheld = erased.has(row.aIdentityId) || erased.has(row.bIdentityId);
      const mergeReason =
        !withheld && typeof storedReason === 'string' ? maskEmailsIn(storedReason) : undefined;
      const removalReason = !withheld && row.reason !== null ? maskEmailsIn(row.reason) : undefined;
      return {
        linkId: row.id,
        memberId: a?.memberId ?? '',
        aIdentityId: row.aIdentityId,
        bIdentityId: row.bIdentityId,
        aLabel: a?.label ?? row.aIdentityId,
        bLabel: b?.label ?? row.bIdentityId,
        confidence: row.confidence,
        method: row.method,
        pinned: row.pinned,
        createdBy: actorOf(row.createdByType, row.createdById) ?? { type: 'system' },
        createdAt: preciseIsoTimestamp(row.createdAt),
        ...(row.removedAt === null ? {} : { removedAt: preciseIsoTimestamp(row.removedAt) }),
        ...(removedBy === undefined ? {} : { removedBy }),
        ...(mergeReason === undefined ? {} : { reason: mergeReason, mergeReason }),
        ...(removalReason === undefined ? {} : { reason: removalReason, removalReason }),
        evidence: withheld ? [] : evidenceLines(row.evidence),
      };
    }),
    total,
    ...(offset + rows.length < total ? { nextCursor: encodeCursor(offset + rows.length) } : {}),
  };
}

export interface UnmergeResult {
  linkId: string;
  /** False when the link was already removed; nothing was written. */
  removed: boolean;
  /** The member the link used to hold together. */
  memberId: string;
  /** The members that exist now — one if the pair was held by other links too. */
  members: string[];
  /** `audit_events.id` for the removal, which is what a later undo names. */
  auditIds: string[];
  /** The two sides, as `source:externalId`. */
  a: string;
  b: string;
  /**
   * Set when the removal separated the two accounts *and* recorded that they
   * are not the same person, which is the default. Revoking this group is what
   * lets the matcher propose them again.
   */
  negativeGroupId?: string;
}

/**
 * Record "these two are not the same person" for a pair, unless something
 * already says so. Returns the group id, or `undefined` when nothing was
 * written.
 *
 * The pair is stored in the canonical order the table's check constraint
 * demands, and an existing active assertion is left alone rather than
 * duplicated — the table has no unique index on the pair, so this is the guard.
 */
async function assertNotSame(
  tx: TenantTx,
  aIdentityId: string,
  bIdentityId: string,
  meta: { by: Actor; reason?: string; now: Date },
): Promise<string | undefined> {
  const [x, y] =
    aIdentityId < bIdentityId ? [aIdentityId, bIdentityId] : [bIdentityId, aIdentityId];
  const [existing] = await tx
    .select({ id: negativeAssertions.id })
    .from(negativeAssertions)
    .where(
      and(
        eq(negativeAssertions.aIdentityId, x as string),
        eq(negativeAssertions.bIdentityId, y as string),
        isNull(negativeAssertions.revokedAt),
      ),
    )
    .limit(1);
  if (existing !== undefined) return undefined;
  const groupId = randomUUID();
  await tx.insert(negativeAssertions).values({
    aIdentityId: x as string,
    bIdentityId: y as string,
    authorType: meta.by.type,
    authorId: meta.by.id ?? null,
    reason: meta.reason ?? null,
    groupId,
    createdAt: meta.now,
  });
  return groupId;
}

/**
 * "Undo this merge."
 *
 * Removing one link is not the same as separating two people: a member held
 * together by four links loses one and stays one member. That is the honest
 * result and the one this returns — `members` is what the workspace contains
 * afterwards, so a UI can say "still one person, three links left" rather than
 * implying a split that did not happen.
 *
 * Removing an already-removed link is a no-op rather than an error, because the
 * button that calls this is the kind a person double-clicks.
 *
 * **It records that the two are not the same person, by default.** Nothing in
 * the matcher looks at removed links — `match` consults `negative_assertions`
 * and nothing else — so without this the next `match --all` re-creates exactly
 * the merge somebody just undid, and the undo silently expires. The assertion
 * is only written when the removal actually *separated* the pair: while other
 * links still hold them in one member they are, by the graph's own account, one
 * person, and an assertion between two identities of the same member would read
 * to the database's `links_reject_negated` trigger as "this member is not
 * itself" and refuse every future link into it.
 *
 * `allowRelink` is the opt-out, for the case the model cannot tell from the
 * outside: a merge undone because the *evidence* was thin should be
 * reconsidered when better evidence arrives.
 */
export async function unmergeLink(
  tx: TenantTx,
  linkId: string,
  meta: { by: Actor; reason?: string; allowPinned?: boolean; allowRelink?: boolean },
): Promise<UnmergeResult> {
  // First, as `@ocmgr/db`'s cluster mutations require: everything below
  // reads rows this transaction is about to write, and taking the lock after
  // the reads is what turns two concurrent undos into a deadlock or a stale
  // answer.
  await lockWorkspace(tx, 'exclusive', 'members.unmerge');
  const [row] = await tx.select().from(links).where(eq(links.id, linkId)).limit(1);
  if (row === undefined) throw new LinkNotFoundError(linkId);
  if (row.pinned && row.removedAt === null) {
    if (meta.allowPinned !== true) throw new PinnedLinkError(linkId, 'not-permitted');
    if (meta.reason === undefined || meta.reason.trim() === '') {
      throw new PinnedLinkError(linkId, 'no-reason');
    }
  }

  const sides = await tx
    .select({
      id: identities.id,
      source: identities.sourceKind,
      externalId: identities.externalId,
      memberId: identities.memberId,
    })
    .from(identities)
    .where(inArray(identities.id, [row.aIdentityId, row.bIdentityId]));
  const label = (id: string) => {
    const found = sides.find((s) => s.id === id);
    return found === undefined ? id : accountLabel(found.source, found.externalId);
  };
  const before = sides.find((s) => s.id === row.aIdentityId)?.memberId ?? '';
  if (row.removedAt === null)
    await assertGraphMembersNotErased(
      tx,
      sides.map((side) => side.memberId),
    );

  const splitBefore =
    row.removedAt === null ? await captureSplitMembership(tx, [before]) : new Map<string, string>();
  const accountCounts = await captureAccountCounts(tx, [before]);
  const now = await clockNow(tx);
  const result = await unlink(tx, linkId, {
    by: meta.by,
    now,
    labelsLater: true,
    ...(meta.reason === undefined ? {} : { reason: meta.reason }),
  });

  const after = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(inArray(identities.id, [row.aIdentityId, row.bIdentityId]));
  const members = [...new Set(after.map((r) => r.memberId))];

  // Only a removal that actually separated them asserts anything, and only a
  // removal that happened: re-asserting on a double-click would write a second
  // group for a pair that already has one (`assertNotSame` also guards that).
  const separated = row.removedAt === null && members.length > 1;
  const negativeGroupId =
    separated && meta.allowRelink !== true
      ? await assertNotSame(tx, row.aIdentityId, row.bIdentityId, {
          by: meta.by,
          now,
          ...(meta.reason === undefined ? {} : { reason: meta.reason }),
        })
      : undefined;

  if (separated && meta.allowRelink)
    await reopenSeparatedReviews(
      tx,
      [{ a: row.aIdentityId, b: row.bIdentityId }],
      meta.by,
      now,
      splitBefore,
    );
  if (separated && meta.allowRelink !== true)
    await rejectUndoneReview(
      tx,
      { a: row.aIdentityId, b: row.bIdentityId },
      {
        by: meta.by,
        now,
        linkId,
        ...(meta.reason === undefined ? {} : { reason: meta.reason }),
        ...(negativeGroupId === undefined ? {} : { negativeGroupId }),
      },
    );
  const returned = await returnLabels(tx, splitBefore, { now });
  if (separated)
    await recomputeProfiles(tx, members, {
      membershipChanged: true,
      accountChange: { before: accountCounts, cause: 'unmerge' },
      mergeFollowUps: returned.followUps,
      now,
    });

  /*
   * `member.split` (ADR 0017), in this transaction.
   *
   * Only for accounts this call moved: `recordFinalSplits` compares each
   * account's member before and after, so undoing one of three links holding
   * a member together moves nobody and announces nothing, and undoing a link
   * that was already removed captures nothing (`splitBefore` is empty) and
   * announces nothing a second time. No separate guard is needed.
   */
  await recordFinalSplits(tx, splitBefore, negativeGroupId !== undefined, now);
  await returned.announce();

  return {
    linkId,
    removed: row.removedAt === null,
    memberId: before,
    members,
    auditIds: result.auditIds,
    a: label(row.aIdentityId),
    b: label(row.bIdentityId),
    ...(negativeGroupId === undefined ? {} : { negativeGroupId }),
  };
}

export interface SplitResult {
  identityId: string;
  label: string;
  /** The member it was part of. */
  fromMemberId: string;
  /** The member it is on its own now; it may retain the original member id. */
  toMemberId: string;
  /** Every resulting member, including siblings separated by this operation. */
  members: string[];
  /** Links removed to get it out. */
  linksRemoved: number;
  /**
   * Set when `neverAgain` was asked for and the account had former siblings:
   * the group id of the negative assertions written, which is what revoking
   * them later names. Absent when nothing was asserted.
   */
  negativeGroupId?: string;
  auditIds: string[];
}

/**
 * "Split this identity out."
 *
 * The blunter instrument, and the right one when a member has collected several
 * accounts and only one of them is wrong: it removes every open link touching
 * that identity in one audit event, rather than making somebody undo four
 * merges in the right order.
 *
 * `neverAgain` additionally records that this identity is not any of its former
 * siblings, so the matcher stops re-proposing what a person has already said no
 * to. It is off by default: an account pulled out because the *evidence* was
 * thin should still be reconsidered when better evidence arrives, and only the
 * person doing the splitting knows which of the two cases this is.
 */
export async function splitMemberIdentity(
  tx: TenantTx,
  identityId: string,
  meta: {
    by: Actor;
    reason?: string;
    neverAgain?: boolean;
    allowPinned?: boolean;
    /**
     * The member the caller believes this account belongs to — `POST
     * /v1/members/{id}/split` passes the id in the path. A mismatch is refused
     * rather than obeyed: the address named one person and the write would have
     * happened to another, and the audit row would say so afterwards.
     */
    expectMemberId?: string;
    dryRun?: boolean;
  },
): Promise<SplitResult & { dryRun?: boolean }> {
  if (meta.dryRun) {
    const result = await reviewSavepoint(tx, true, (nested) =>
      splitMemberIdentity(nested, identityId, { ...meta, dryRun: false }),
    );
    const { negativeGroupId: _group, ...preview } = result;
    return { ...preview, dryRun: true, auditIds: [] };
  }
  await lockWorkspace(tx, 'exclusive', 'members.split');
  const [identity] = await tx
    .select({
      id: identities.id,
      source: identities.sourceKind,
      externalId: identities.externalId,
      memberId: identities.memberId,
    })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);
  if (identity === undefined) throw new IdentityNotFoundError(identityId);

  if (meta.expectMemberId !== undefined) {
    // Through `resolveMemberId`, so a tombstoned id in the URL still names the
    // survivor rather than reading as somebody else's member.
    const expected = await resolveMemberId(tx, meta.expectMemberId);
    if (expected !== identity.memberId) {
      // The same error as "no such identity", on purpose: a caller must not be
      // able to walk member ids by watching which mismatches answer differently.
      throw new IdentityNotFoundError(identityId);
    }
  }

  identityId = identity.id;
  const touching = await tx
    .select({
      id: links.id,
      pinned: links.pinned,
      a: links.aIdentityId,
      b: links.bIdentityId,
      account: accountLinkSql(sql`${links}`),
    })
    .from(links)
    .where(
      and(
        isNull(links.removedAt),
        or(eq(links.aIdentityId, identityId), eq(links.bIdentityId, identityId)),
      ),
    );
  // A carrier (a correction, an enrichment fact, a manual activity) is pinned
  // to the member's oldest account when it is added. It is the member's, not
  // that account's: splitting the account out must neither be refused as if a
  // person had pinned a merge nor strand the facts as a member with no account.
  // Splitting a carrier itself is still the way to move its facts elsewhere.
  const [self] = await tx
    .select({ carrier: carrierIdentitySql(sql`${identities}`) })
    .from(identities)
    .where(eq(identities.id, identityId));
  const carriers = self?.carrier ? [] : touching.filter((l) => !l.account);
  const open = self?.carrier ? touching : touching.filter((l) => l.account);
  if (carriers.length > 0 && open.length === 0) {
    // The member's only account: there is nobody to separate it from.
    return {
      identityId,
      label: accountLabel(identity.source, identity.externalId),
      fromMemberId: identity.memberId,
      toMemberId: identity.memberId,
      members: [identity.memberId],
      linksRemoved: 0,
      auditIds: [],
    };
  }

  // A split removes every open link touching the account at once, pinned ones
  // included, so it is the wider version of the same decision `unmergeLink`
  // guards and it is guarded the same way.
  const pinned = open.find((l) => l.pinned);
  if (open.length > 0) await assertGraphMembersNotErased(tx, [identity.memberId]);
  if (pinned !== undefined) {
    if (meta.allowPinned !== true) throw new PinnedLinkError(pinned.id, 'not-permitted');
    if (meta.reason === undefined || meta.reason.trim() === '') {
      throw new PinnedLinkError(pinned.id, 'no-reason');
    }
  }

  if (carriers.length > 0) {
    // Re-pin the member's carriers to the oldest of the accounts that stay,
    // before the split removes every link touching this one.
    const [anchor] = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(
        and(
          eq(identities.memberId, identity.memberId),
          sql`${identities.id} <> ${identityId}`,
          sql`not ${carrierIdentitySql(sql`${identities}`)}`,
          notErasedIdentitySql(sql`${identities.id}`),
        ),
      )
      .orderBy(identities.createdAt, identities.id)
      .limit(1);
    if (anchor !== undefined)
      for (const carrier of carriers) {
        const carrierId = carrier.a === identityId ? carrier.b : carrier.a;
        await linkCarrier(tx, carrierId, anchor.id, meta.by, { reanchoredFrom: identityId });
        await unlink(tx, carrier.id, {
          by: meta.by,
          reason: 'carrier re-pinned to an account that stays with the member',
        });
      }
  }

  const splitBefore = open.length
    ? await captureSplitMembership(tx, [identity.memberId])
    : new Map<string, string>();
  const accountCounts = await captureAccountCounts(tx, [identity.memberId]);
  const now = await clockNow(tx);
  const result = await splitIdentity(tx, identityId, {
    by: meta.by,
    now,
    labelsLater: true,
    ...(meta.reason === undefined ? {} : { reason: meta.reason }),
    ...(meta.neverAgain === true ? { withNegatives: true } : {}),
  });

  const [after] = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);

  const toMemberId = after?.memberId ?? identity.memberId;
  // The selected account can keep the original id, and removing an
  // articulation account can create several other members. Core's events
  // describe all of those components; the selected account alone does not.
  const newMemberIds = [
    ...new Set(result.events.flatMap((event) => (event.type === 'member.split' ? event.to : []))),
  ];
  const members = [identity.memberId, ...newMemberIds];
  const returned = await returnLabels(tx, splitBefore, { now });
  if (newMemberIds.length > 0)
    await recomputeProfiles(tx, members, {
      membershipChanged: true,
      accountChange: { before: accountCounts, cause: 'split' },
      mergeFollowUps: returned.followUps,
      now,
    });
  await recordFinalSplits(tx, splitBefore, result.negativeGroupId !== undefined, now);
  await returned.announce();

  return {
    identityId,
    label: accountLabel(identity.source, identity.externalId),
    fromMemberId: identity.memberId,
    toMemberId,
    members,
    linksRemoved: open.length,
    ...(result.negativeGroupId === undefined ? {} : { negativeGroupId: result.negativeGroupId }),
    auditIds: result.auditIds,
  };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface AuditView {
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  id: string;
  action: string;
  actor: LinkActor & { clientId?: string; clientName?: string };
  subjects: Record<string, unknown>;
  reason?: string;
  groupId?: string;
  /** Set when this event undid another one; the id of the event it reversed. */
  undoOf?: string;
  createdAt: string;
  surface?: RevealSurface;
  /**
   * The two accounts a merge row (`link.added`, `link.removed`) joined or
   * separated, with the member each belongs to now — so a History row can say
   * which merge it is and whose. Labels are masked as the review
   * queue masks them; names are the members' current display names.
   */
  accounts?: AuditAccount[];
  members?: { memberId: string; name?: string }[];
  /** On `identity.split`: the member the account went to, or its survivor since. */
  movedTo?: { memberId: string; name?: string };
  /** On `link.added`: this merge has since been undone, so there is nothing left to undo. */
  undone?: true;
}

export interface AuditAccount {
  identityId: string;
  label: string;
  memberId: string;
  name?: string;
}

export const AuditKind = z.enum(['merges', 'undone', 'splits', 'erasure-refusals']);
export const AUDIT_KIND_ACTIONS: Record<z.infer<typeof AuditKind>, readonly string[]> = {
  merges: ['link.added', 'member.merged', 'members.merged'],
  undone: ['link.removed'],
  splits: ['member.split', 'identity.split'],
  'erasure-refusals': ['member.write_refused'],
};

/**
 * Events about a person's own access: their grants, keys, factors and provisioning,
 * and the personal data they revealed. A viewer sees only their own.
 */
export const PERSON_ACCESS_ACTION_PREFIXES = [
  'workspace_user.',
  'api_key.',
  'scim.person.',
  'agent.authorised',
  'agent.disconnected',
  'agent.reconnected',
  'member.emails_revealed',
  'member.fields_resolved',
] as const;

export interface ListAuditOptions {
  /**
   * A viewer's own actor. Workspace history stays readable, but other people's
   * access events are left out and other actors are shown without an id.
   */
  viewer?: Actor;
  kind?: z.infer<typeof AuditKind>;
  /** Exact recorded action. */
  action?: string;
  actorType?: string;
  since?: string;
  limit?: number;
  cursor?: string;
}

export interface ListAuditResult {
  events: AuditView[];
  total: number;
  nextCursor?: string;
}

/**
 * Removed links that attached a correction or an added fact, not an account.
 *
 * Read once, before the trail. Looked up per audit row instead, a workspace
 * imported since the last ANALYZE read all its links again for every removal,
 * and History timed out.
 */
async function removedAttachmentIds(tx: TenantTx): Promise<string[]> {
  if ((await carrierConnectionIds(tx)).length === 0) return [];
  const rows = await tx
    .select({ id: links.id })
    .from(links)
    .where(and(isNotNull(links.removedAt), sql`not ${accountLinkSql(sql`${links}`)}`));
  return rows.map((row) => row.id);
}

/**
 * The workspace's audit trail, newest first.
 *
 * This is what "History" behind the review queue reads, and it is deliberately
 * the whole trail rather than a decisions table: a merge a person accepted and
 * a merge the nightly run made are the same kind of fact, and separating them
 * in the UI would hide exactly the rows somebody auditing wants to see.
 */
export async function listAudit(
  tx: TenantTx,
  options: ListAuditOptions = {},
): Promise<ListAuditResult> {
  const { actorType } = ActorFilterValidation.parse(options);
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);

  const viewer = options.viewer;
  const isViewer = (type: string | null, id: string | null) =>
    viewer !== undefined && type === viewer.type && id !== null && id === viewer.id;
  const viewerCondition = viewer
    ? sql`not (
        (${sql.join(
          PERSON_ACCESS_ACTION_PREFIXES.map((prefix) =>
            prefix.endsWith('.')
              ? sql`${auditEvents.action} like ${`${prefix}%`}`
              : sql`${auditEvents.action} = ${prefix}`,
          ),
          sql` or `,
        )})
        and not ${
          viewer.id
            ? sql`(${auditEvents.actorType} = ${viewer.type} and ${auditEvents.actorId} = ${viewer.id})`
            : sql`false`
        }
      )`
    : undefined;
  const conditions = [viewerCondition];
  // Moving a correction during a split unlinks its old attachment. Keep the
  // raw event available by exact action, but don't count it as a merge undo.
  if (options.kind === 'undone' || (options.kind === undefined && options.action === undefined)) {
    const internal = await removedAttachmentIds(tx);
    if (internal.length > 0)
      conditions.push(sql`(${auditEvents.action} <> 'link.removed'
        or coalesce(${auditEvents.subjects}->>'linkId', '') <> all(${sql.param(internal)}::text[]))`);
  }
  if (options.kind !== undefined)
    conditions.push(
      inArray(auditEvents.action, [...AUDIT_KIND_ACTIONS[AuditKind.parse(options.kind)]]),
    );
  if (options.action !== undefined) {
    const known = new Set<string>(AUDIT_ACTIONS);
    if (!known.has(options.action)) {
      const [recorded] = await tx
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .where(and(viewerCondition, eq(auditEvents.action, options.action)))
        .limit(1);
      if (recorded) known.add(recorded.action);
    }
    if (!known.has(options.action))
      throw new MergeMembersInputError(
        `Unknown audit action "${options.action}". Use kind merges, undone, splits or erasure-refusals (--kind), or a recorded action: ${[...known].sort().join(', ')}`,
      );
    conditions.push(eq(auditEvents.action, options.action));
  }
  if (actorType !== undefined) {
    conditions.push(eq(auditEvents.actorType, actorType));
  }
  if (options.since !== undefined) {
    conditions.push(
      sql`${auditEvents.createdAt} >= ${parseInstantBound('since', options.since)}::timestamptz`,
    );
  }
  const where = conditions.length === 0 ? undefined : and(...conditions);

  const [counted] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(auditEvents)
    .where(where);
  const total = counted?.n ?? 0;

  const rows = await tx
    .select({
      ...getTableColumns(auditEvents),
      createdAt: instantKey(sql`${auditEvents.createdAt}`),
    })
    .from(auditEvents)
    .where(where)
    .orderBy(sql`${auditEvents.createdAt} desc nulls last`, desc(auditEvents.id))
    .limit(limit)
    .offset(offset);

  const relatedLinks = [
    ...new Set(
      rows
        .map((row) => row.subjects?.linkId)
        .filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)),
    ),
  ];
  const endpoints = new Map<string, { a: string; b: string }>();
  const removedLinks = new Set<string>();
  for (const slice of chunk(relatedLinks)) {
    const found = await tx
      .select({
        id: links.id,
        a: links.aIdentityId,
        b: links.bIdentityId,
        removed: sql<boolean>`${links.removedAt} is not null`,
      })
      .from(links)
      .where(inArray(links.id, slice));
    for (const { id, a, b, removed } of found) {
      endpoints.set(id, { a, b });
      if (removed) removedLinks.add(id);
    }
  }
  const decorated = rows.map((row) => ({
    ...row,
    subjects: { ...row.subjects, ...endpoints.get(String(row.subjects?.linkId)) },
  }));
  const accounts = await auditAccounts(tx, decorated);
  const memberSubjects = (subjects: Record<string, unknown>) =>
    [
      subjects.memberId,
      subjects.survivor,
      subjects.loser,
      subjects.from,
      ...(Array.isArray(subjects.memberIds) ? subjects.memberIds : []),
      ...(Array.isArray(subjects.to) ? subjects.to : [subjects.to]),
    ].filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id));
  const memberIds = [...new Set(rows.flatMap((row) => memberSubjects(row.subjects ?? {})))];
  const foundMembers = memberIds.length
    ? await tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(inArray(schema.members.id, memberIds))
    : [];
  const resolved = await resolveMemberIds(
    tx,
    foundMembers.map((m) => m.id),
  );
  const names = new Map<string, string>();
  for (const account of accounts.values())
    if (account.name) names.set(account.memberId, account.name);
  for (const slice of chunk([...new Set(resolved.values())])) {
    const profiles = await tx
      .select({ id: schema.memberProfiles.memberId, attrs: schema.memberProfiles.attrs })
      .from(schema.memberProfiles)
      .where(inArray(schema.memberProfiles.memberId, slice));
    for (const profile of profiles)
      if (typeof profile.attrs.name === 'string')
        names.set(profile.id, maskEmailsIn(profile.attrs.name));
  }
  const person = (memberId: string) => ({
    memberId,
    ...(names.has(memberId) ? { name: names.get(memberId) as string } : {}),
  });
  return {
    events: rows.map((row, index) => {
      const movedTo =
        row.action === 'identity.split' ? resolved.get(String(row.subjects?.to)) : undefined;
      // The moved accounts on member.merged include one of the link endpoints.
      const named = [...new Set(linkSubjects(decorated[index] ?? row))]
        .map((id) => accounts.get(id))
        .filter((account): account is AuditAccount => account !== undefined);
      const surface =
        row.action === 'member.emails_revealed'
          ? RevealSurface.safeParse((row.after as Record<string, unknown> | null)?.surface)
          : undefined;
      return {
        id: row.id,
        action: row.action,
        actor:
          viewer &&
          (row.actorType === 'user' || row.actorType === 'api') &&
          !isViewer(row.actorType, row.actorId)
            ? // Another person's (or key's) work: what happened, not who did it.
              { type: row.actorType, name: 'Someone' }
            : {
                ...(actorOf(row.actorType, row.actorId) ?? { type: 'system' }),
                ...(row.actorVia ? { via: row.actorVia } : {}),
                ...(row.actorClient ? { clientId: row.actorClient.id } : {}),
                ...(row.actorClient?.name ? { clientName: row.actorClient.name } : {}),
              },
        subjects: (row.subjects ?? {}) as Record<string, unknown>,
        ...(row.action.startsWith('settings.') ? { before: row.before, after: row.after } : {}),
        ...(row.action === 'tracked_link.recipients_committed' ? { after: row.after } : {}),
        ...(row.reason === null ? {} : { reason: maskEmailsIn(row.reason) }),
        ...(row.groupId === null ? {} : { groupId: row.groupId }),
        ...(row.undoOf === null ? {} : { undoOf: row.undoOf }),
        createdAt: preciseIsoTimestamp(row.createdAt),
        ...(surface?.success ? { surface: surface.data } : {}),
        ...(row.action === 'link.added' && removedLinks.has(String(row.subjects?.linkId))
          ? { undone: true as const }
          : {}),
        ...(named.length > 0 ? { accounts: named } : {}),
        members: [
          ...new Set([
            ...memberSubjects(row.subjects ?? {}).flatMap((id) => resolved.get(id) ?? []),
            ...named.map((account) => account.memberId),
          ]),
        ].map(person),
        ...(movedTo === undefined ? {} : { movedTo: person(movedTo) }),
      };
    }),
    total,
    ...(offset + rows.length < total ? { nextCursor: encodeCursor(offset + rows.length) } : {}),
  };
}

/** The identity ids a merge row names (`subjects.a`, `subjects.b`). */
function linkSubjects(row: { action: string; subjects: unknown }): string[] {
  const subjects = (row.subjects ?? {}) as Record<string, unknown>;
  return [
    subjects.a,
    subjects.b,
    subjects.aIdentityId,
    subjects.bIdentityId,
    subjects.identityId,
    ...(Array.isArray(subjects.moved) ? subjects.moved : []),
  ].filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id));
}

/** One read for a page's merge rows: each account's masked label and current member. */
async function auditAccounts(
  tx: TenantTx,
  rows: readonly { action: string; subjects: unknown }[],
): Promise<Map<string, AuditAccount>> {
  const ids = [...new Set(rows.flatMap(linkSubjects))];
  const out = new Map<string, AuditAccount>();
  if (ids.length === 0) return out;
  const found = await tx.execute<{
    id: string;
    source_kind: string;
    external_id: string;
    member_id: string;
    name: string | null;
  }>(sql`
    select i.id, i.source_kind::text as source_kind, i.external_id, i.member_id,
           p.attrs->>'name' as name
    from ${identities} i
    left join ${schema.memberProfiles} p
      on p.workspace_id = i.workspace_id and p.member_id = i.member_id
    where i.id = any(${sql.param(ids)}::uuid[]) and not ${carrierIdentitySql(sql`i`)}
  `);
  // An erased account keeps its key by design (ADR 0016) and is never named.
  const erased = await erasedIdentities(tx, ids);
  for (const row of found.rows) {
    const gone = erased.has(row.id);
    out.set(row.id, {
      identityId: row.id,
      label: gone ? 'an erased account' : accountLabel(row.source_kind, row.external_id, true),
      memberId: row.member_id,
      ...(row.name && !gone ? { name: maskEmailsIn(row.name) } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

type ConnectionRow = typeof connections.$inferSelect;

/**
 * The provenance rows an enrichment credential's summary is read from. PDL and
 * Apollo each write to one, `enrichment:<provider>`. An MCP provider writes to
 * `enrichment:mcp:<host> (<tool>)` (enrichment.ts), so a credential whose URL
 * or tool has changed since has history under an earlier name as well. A
 * workspace holds at most one credential per provider (the
 * `enrichment_provider_connection` index, migration 0064), so every MCP
 * provenance row is that one credential's history and folds into it.
 */
function enrichmentSiblings(
  provider: z.infer<typeof ProviderId>,
  provenance: readonly ConnectionRow[],
): ConnectionRow[] {
  return provider === 'mcp'
    ? provenance.filter((p) => p.name.startsWith('enrichment:mcp:'))
    : provenance.filter((p) => p.name === `enrichment:${provider}`);
}

export interface ConnectionView extends z.infer<typeof ConnectionHealth> {
  issues?: { id: string; reason: string; assigned: boolean }[];
  id: string;
  kind: string;
  source?: string;
  /**
   * Which connector reads this row: `slack` and `slack-export` are both `slack`
   * *sources*, and only the first of the two can post — so a routing
   * destination picker that offered both would be a form with a wrong answer on
   * it. Absent on legacy rows, where the source kind is all there is.
   */
  connector?: string;
  authKind?: 'secret' | 'oauth2';
  name: string;
  status: string;
  /** True when a credential is stored; never the credential itself. */
  hasCredentials: boolean;
  internal: boolean;
  provider?: z.infer<typeof ProviderId>;
  /**
   * An MCP enrichment connection's display name: the title of the catalogue
   * mapping its config names. Absent for every other connection, and when the
   * mapping does not resolve.
   */
  providerName?: string;
  lastEventAt?: string;
  lastSuccessAt?: string;
  createdAt: string;
  /** Identities this connection has produced — "is anything actually coming in". */
  identityCount: number;
}

/**
 * Every connection in the workspace, with the two facts the sidebar's health
 * line needs: whether it is active, and when it last succeeded.
 *
 * `config` is not returned and neither is `credentials`. The config can carry a
 * private channel list or an org name, and this is the one read the UI makes on
 * every page load; `connection update` is where a caller that needs the config
 * goes, and it says so.
 */
export interface ConnectionReadOptions<Counts extends boolean = true> {
  setup?: Pick<SetupRuntime, 'connectorFor' | 'credentialsFor'>;
  id?: string;
  now?: Date;
  ids?: string[];
  /** Health-only readers can omit identity and matching counts. */
  counts?: Counts;
}

export type ConnectionSummaryView = Omit<ConnectionView, 'identityCount' | 'matching'>;

export type ConnectionHealthDescriptor = (kind: string) => {
  direction: 'source' | 'sink';
  authKind: 'secret' | 'oauth2';
};

export function listConnections(
  tx: TenantTx,
  descriptor?: ConnectionHealthDescriptor,
  options?: ConnectionReadOptions,
): Promise<ConnectionView[]>;
export function listConnections(
  tx: TenantTx,
  descriptor: ConnectionHealthDescriptor | undefined,
  options: ConnectionReadOptions<boolean>,
): Promise<ConnectionSummaryView[]>;
export async function listConnections(
  tx: TenantTx,
  descriptor?: ConnectionHealthDescriptor,
  options: ConnectionReadOptions<boolean> = {},
): Promise<ConnectionSummaryView[]> {
  // The setup check uses the same vault-only inputs as get_setup_status. The
  // rows and the workspace key come from one statement, so they are one
  // snapshot and a concurrent rotation cannot pair ciphertext with the wrong
  // key, with no vault lock: every inbound delivery holds that lock while it
  // commits, and this read runs on every page load and in Home's digest.
  const now = options.now ?? new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const since = new Date(now.getTime() - 7 * dayMs);
  // Keep the rolling cutoff inclusive. The right endpoint (now) belongs to
  // the last interval, including runs that started in the current millisecond.
  const dayIndex = (at: SQL) =>
    sql`least(6, floor(extract(epoch from (${at} - ${since.toISOString()}::timestamptz)) / 86400)::int)`;
  type RunCount = { connectionId: string; bucket: number; total: number; failed: number };
  const keyed = await tx
    .select({
      row: connections,
      masterKeyId: schema.workspaceKeys.masterKeyId,
      wrappedDek: schema.workspaceKeys.wrappedDek,
    })
    .from(connections)
    .leftJoin(schema.workspaceKeys, eq(schema.workspaceKeys.workspaceId, connections.workspaceId))
    .where(options.ids ? inArray(connections.id, options.ids) : undefined)
    .orderBy(connections.kind, connections.name);
  const rows = keyed.map((entry) => entry.row);
  const credentialsForRow = snapshotCredentialReader(tx.workspaceId, {
    masterKeyId: keyed[0]?.masterKeyId ?? null,
    wrappedDek: keyed[0]?.wrappedDek ?? null,
  });
  const selected = options.id ? rows.filter((row) => row.id === options.id) : rows;
  if (!selected.length) return [];
  const readIds = options.id
    ? rows
        .filter(
          (row) =>
            row.id === options.id ||
            (selected[0]?.kind === 'enrichment' &&
              row.kind === 'enrichment' &&
              isProvenanceConnection(row)),
        )
        .map((row) => row.id)
    : rows.map((row) => row.id);
  // A connection detail can have only a few identities in a large tenant.
  // Probe its accounts individually; the workspace list walks the partial
  // index once. Both paths return at most one verified sighting per account.
  const verifiedEmails = sql`from observations where workspace_id = ${tx.workspaceId}::uuid
    and field = 'email' and verified and value is not null`;
  const verifiedAccounts = options.id
    ? sql`lateral (select identity_id ${verifiedEmails} and identity_id = i.id limit 1)`
    : sql`(select distinct identity_id ${verifiedEmails})`;
  const counts =
    options.counts === false
      ? []
      : (
          await tx.execute<{ connectionId: string; n: number; verified: number }>(sql`
        select i.connection_id as "connectionId", count(*)::int as n,
          count(v.identity_id)::int as verified
        from identities i
        left join ${verifiedAccounts} v on v.identity_id = i.id
        where i.workspace_id = ${tx.workspaceId}::uuid
          and i.connection_id = any(${sql.param(readIds)}::uuid[])
        group by i.connection_id
      `)
        ).rows;
  const byConnection = new Map(counts.map((c) => [c.connectionId, c.n]));
  const verifiedByConnection = new Map(counts.map((c) => [c.connectionId, c.verified]));
  // Use the same durable walk/day groups and recovery rule as run history.
  // Aggregate the week's runs once by group, then join the groups: a lateral
  // per group probed the group index and read every run again for each one
  // (34k buffers and ~110 ms a Sources page load on Fly Test, where a polled
  // piece starts a group every few minutes). A group's started_at is its
  // earliest run's (assign_ingest_run_group keeps it so), and every group has
  // a run, so the runs started since the cutoff are exactly those of the
  // groups started since it, plus later runs of older groups the join drops.
  const recentRuns = (
    await tx.execute<RunCount>(sql`
    with runs as (
      select r.connection_id, r.history_group_id,
        not bool_or(r.status = 'running') and bool_or(r.status = 'failed') as any_failed,
        coalesce(max(r.finished_at) filter (where r.status = 'failed'), 'infinity'::timestamptz) >=
          coalesce(max(r.finished_at) filter (where r.status = 'succeeded' and ${NOT_ZERO_PAGE_CLOSE}), '-infinity'::timestamptz) as unrecovered
      from ingest_runs r
      where r.workspace_id = ${tx.workspaceId}::uuid
        and r.connection_id = any(${sql.param(readIds)}::uuid[]) and r.started_at >= ${since}
        and r.history_group_id is not null
      group by r.connection_id, r.history_group_id
    )
    select h.connection_id as "connectionId", ${dayIndex(sql`h.started_at`)} as bucket, count(*)::int total,
      count(*) filter (where r.any_failed and (h.kind = 'webhook' or r.unrecovered))::int failed
    from ingest_run_groups h
    join runs r on r.history_group_id = h.id and r.connection_id = h.connection_id
    where h.workspace_id = ${tx.workspaceId}::uuid
      and h.connection_id = any(${sql.param(readIds)}::uuid[]) and h.started_at >= ${since}
    group by h.connection_id, bucket
  `)
  ).rows;
  /*
   * A delivery that fails to map rolls its ingest run back with it, leaving
   * no failed run behind. Count failed deliveries and retain attention until
   * each is replayed successfully. Unrelated successful deliveries repair nothing.
   */
  // Read each connection through inbound_events_failed_idx and its replay
  // families through inbound_events_replay_base_idx, never a
  // week of the whole workspace's intake: a live Slack app's week is tens of
  // thousands of rows, and this runs on every Sources page load.
  const ids = sql`unnest(${sql.param(readIds)}::uuid[]) as c(id)`;
  const failedDeliveries = (
    await tx.execute<RunCount & { unresolved: number }>(sql`
        select c.id as "connectionId", f.bucket, f.failed as total, f.failed, f.unresolved
        from ${ids}
        cross join lateral (
          select ${dayIndex(failedAt)} as bucket, count(*)::int as failed,
            count(*) filter (where not exists (
              select 1 from inbound_events r
              where ${replayedAfterFailure}
            ))::int as unresolved
          from inbound_events e
          where e.workspace_id = ${tx.workspaceId}::uuid and e.connection_id = c.id
            and e.status = 'failed' and ${failedAt} >= ${since.toISOString()}::timestamptz
          group by bucket
        ) f`)
  ).rows;
  const unresolvedDeliveries = new Set(
    failedDeliveries.filter((d) => d.unresolved > 0).map((d) => d.connectionId),
  );
  const recentByConnection = new Map<string, RunCount[]>();
  for (const count of [...recentRuns, ...failedDeliveries]) {
    const rows = recentByConnection.get(count.connectionId);
    if (rows) rows.push(count);
    else recentByConnection.set(count.connectionId, [count]);
  }
  const starts = Array.from({ length: 7 }, (_, i) =>
    new Date(since.getTime() + i * dayMs).toISOString(),
  );
  // One backward probe of ingest_runs_connection_started_idx per connection,
  // then the rows by primary key. `distinct on (connection_id)` read and
  // sorted every run of every listed connection first: a polled piece writes
  // a run every few minutes, so on Fly Test that was 100k rows and ~200 ms on
  // each Sources page load. (An `id in (subquery)` form planned as a hash join
  // over a sequential scan, hence two statements.)
  const latestIds =
    readIds.length === 0
      ? []
      : (
          await tx.execute<{ id: string }>(sql`
            select r.id from unnest(${sql.param(readIds)}::uuid[]) as c(id)
            cross join lateral (
              select id from ingest_runs
              where workspace_id = ${tx.workspaceId}::uuid and connection_id = c.id
              order by started_at desc, id desc
              limit 1
            ) r`)
        ).rows.map((row) => row.id);
  const runs =
    latestIds.length === 0
      ? []
      : await tx.select().from(schema.ingestRuns).where(inArray(schema.ingestRuns.id, latestIds));
  const latest = new Map(runs.map((run) => [run.connectionId, run]));
  // Whether the latest run that reads the source was refused its saved position.
  // Only an import walk (`walk_id`) reads that position: a webhook delivery, an
  // avatar hash or an app trigger's poll after it repairs nothing, so `latest`
  // cannot answer. Only a source with a position is asked: without one, a retry
  // starts from the beginning anyway. Polls have no index of their own, hence
  // the week.
  const positioned = rows
    .filter((row) => row.backfillCursor !== null && readIds.includes(row.id))
    .map((row) => row.id);
  const restartRequired = new Set(
    positioned.length === 0
      ? []
      : (
          await tx.execute<{ id: string; status: string; error: string | null }>(sql`
            select c.id, r.status, r.error from unnest(${sql.param(positioned)}::uuid[]) as c(id)
            cross join lateral (
              select * from (
                (select id, started_at, status, error from ingest_runs
                  where workspace_id = ${tx.workspaceId}::uuid and connection_id = c.id
                    and kind in ('backfill', 'import') and walk_id is not null
                  order by started_at desc, id desc limit 1)
                union all
                (select id, started_at, status, error from ingest_runs
                  where workspace_id = ${tx.workspaceId}::uuid and connection_id = c.id
                    and kind = 'poll' and walk_id is not null and started_at >= ${since}
                  order by started_at desc, id desc limit 1)
              ) reads order by started_at desc, id desc limit 1
            ) r`)
        ).rows
          .filter((row) => row.status === 'failed' && importRestartRequired(row.error))
          .map((row) => row.id),
  );
  const provenance = rows.filter((row) => row.kind === 'enrichment' && isProvenanceConnection(row));
  const providerOf = (row: ConnectionRow) => {
    if (row.kind !== 'enrichment' || row.config.connector !== 'enrichment') return undefined;
    const parsed = ProviderId.safeParse(row.config.provider);
    return parsed.success ? parsed.data : undefined;
  };
  // A catalogue title, never anything from the credential: the mapping id is
  // the one config key read, and an id that does not resolve names nothing.
  const providerNameOf = (row: ConnectionRow, provider: string | undefined) => {
    if (provider !== 'mcp' || typeof row.config.mapping !== 'string') return undefined;
    try {
      return enrichmentMapping(row.config.mapping).title;
    } catch {
      return undefined;
    }
  };
  // Folded MCP history counts people, not identities: one member enriched under
  // two tool names is one identity on each provenance row and one person here.
  const folded = new Map<string, { run?: (typeof runs)[number]; people: number }>();
  for (const row of selected) {
    const provider = providerOf(row);
    if (!provider) continue;
    const siblings = enrichmentSiblings(provider, provenance);
    const run = siblings
      .map((p) => latest.get(p.id))
      .filter((r) => r !== undefined)
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
    let people = siblings.length === 1 ? (byConnection.get(siblings[0]?.id ?? '') ?? 0) : 0;
    if (options.counts !== false && siblings.length > 1) {
      const [count] = await tx
        .select({ n: sql<number>`count(distinct ${identities.memberId})::int` })
        .from(identities)
        .where(
          inArray(
            identities.connectionId,
            siblings.map((p) => p.id),
          ),
        );
      people = count?.n ?? 0;
    }
    folded.set(row.id, { ...(run ? { run } : {}), people });
  }
  // Read path edits once for imports changed after their last run. A read
  // never opens a server path, and a pause/rename is not a staged import.
  const changedImports = selected.filter((row) => {
    const kind = typeof row.config.connector === 'string' ? row.config.connector : row.kind;
    const finished = latest.get(row.id)?.finishedAt;
    return ['csv', 'slack-export'].includes(kind) && finished && row.updatedAt > finished;
  });
  const stagedImports = new Map<string, string>();
  if (changedImports.length) {
    const earliest = new Date(
      Math.min(
        ...changedImports.map((row) => latest.get(row.id)?.finishedAt?.getTime() ?? now.getTime()),
      ),
    );
    const connectionId = sql<string>`${auditEvents.subjects}->>'connectionId'`;
    const edits = await tx
      .select({ connectionId, at: sql<string>`max(${auditEvents.createdAt})` })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, 'connection.updated'),
          gte(auditEvents.createdAt, earliest),
          inArray(
            connectionId,
            changedImports.map((row) => row.id),
          ),
          sql`${auditEvents.subjects}->'changed' ? 'path'`,
        ),
      )
      .groupBy(connectionId);
    for (const edit of edits) stagedImports.set(edit.connectionId, new Date(edit.at).toISOString());
  }
  // Scheduled presence polls that keep failing (a forum that went away) are
  // otherwise visible only in the job queue.
  const presenceFailing = new Map(
    (
      await tx
        .select({
          connectionId: schema.presenceSources.connectionId,
          failingSince: schema.presenceSources.failingSince,
        })
        .from(schema.presenceSources)
        .where(
          and(
            inArray(
              schema.presenceSources.connectionId,
              selected.map((row) => row.id),
            ),
            eq(schema.presenceSources.enabled, true),
            eq(schema.presenceSources.mode, 'discourse'),
            isNotNull(schema.presenceSources.failingSince),
          ),
        )
    ).map((row) => [row.connectionId, row.failingSince]),
  );
  // A failed piece poll leaves no run row, so only its poll state records it.
  const pollFailed = new Set(
    (
      await tx
        .select({
          connectionId: schema.pieceStates.connectionId,
          lastError: schema.pieceStates.lastError,
          walkWarning: schema.pieceStore.value,
        })
        .from(schema.pieceStates)
        .leftJoin(
          schema.pieceStore,
          and(
            eq(schema.pieceStore.connectionId, schema.pieceStates.connectionId),
            eq(schema.pieceStore.key, PIECE_WALK_WARNING_KEY),
          ),
        )
        .where(
          and(
            inArray(
              schema.pieceStates.connectionId,
              selected.map((row) => row.id),
            ),
            isNotNull(schema.pieceStates.lastError),
          ),
        )
    )
      .filter((row) => pieceSourceFailed(row.lastError, row.walkWarning))
      .map((row) => row.connectionId),
  );
  const result: ConnectionView[] = [];
  for (const row of selected) {
    const provider = providerOf(row);
    const providerName = providerNameOf(row, provider);
    const summary = folded.get(row.id);
    const kind = typeof row.config.connector === 'string' ? row.config.connector : row.kind;
    const metadata = descriptor?.(kind);
    const run = summary ? summary.run : latest.get(row.id);
    const verify = VerifyResult.safeParse(row.lastVerifyDetail);
    const internal = isProvenanceConnection(row);
    const connector = internal ? undefined : options.setup?.connectorFor(row);
    const stored = connector || metadata?.authKind === 'oauth2' ? credentialsForRow(row) : {};
    const missing = options.setup
      ? missingSetupInputs(
          row,
          connector,
          connector ? options.setup.credentialsFor(connector, stored) : {},
        ).length > 0
      : false;
    const direction = metadata?.direction ?? 'source';
    const emailScopeMissing =
      kind === 'slack' && verify.success && verify.data.details.emailScope === false;
    // The Manual source's rows only hold activity added by hand; they are not accounts.
    const identityCount = summary
      ? summary.people
      : row.config.manual === true
        ? 0
        : (byConnection.get(row.id) ?? 0);
    const verifiedEmailAccounts = verifiedByConnection.get(row.id) ?? 0;
    const siblingIds = provider ? enrichmentSiblings(provider, provenance).map((p) => p.id) : [];
    const days = starts.map((startedAt) => ({ startedAt, total: 0, failed: 0 }));
    for (const id of [row.id, ...siblingIds]) {
      for (const count of recentByConnection.get(id) ?? []) {
        const day = days[count.bucket];
        if (!day) throw new Error('Run group outside the seven-day window');
        day.total += count.total;
        day.failed += count.failed;
      }
    }
    const runs7d = {
      total: days.reduce((sum, day) => sum + day.total, 0),
      failed: days.reduce((sum, day) => sum + day.failed, 0),
      days,
    };
    const stagedAt = stagedImports.get(row.id);
    const newerImportStaged = !!(
      stagedAt &&
      run?.finishedAt &&
      stagedAt > run.finishedAt.toISOString()
    );
    const succeeded = run?.status === 'succeeded' && !isZeroPageClose(run);
    const discordInstance =
      kind === 'discord' && (row.config.app === 'instance' || stored.app_owner === 'instance');
    const calendlyOAuth =
      kind === 'piece:calendly' && usesOAuthInstanceApp(kind, row.config, stored);
    const enrichmentOAuth = kind === 'enrichment' && !!enrichmentSignInMode(row.config);
    // The shared app's client is never stored, so the grant's owner says that
    // signing in again works. A pasted token still needs replacement.
    const sharedAppOwner =
      row.config.app !== 'customer' &&
      (stored.app_owner === 'instance' || row.config.app === 'instance');
    const sharedAppSignIn =
      kind === 'slack'
        ? slackInstanceOffered(row.config, stored)
        : usesOAuthInstanceApp(kind, row.config, stored) &&
          (sharedAppOwner || !(stored.accessToken ?? stored.access_token ?? stored.token));
    const manualSlackToken =
      kind === 'slack' &&
      stored.token &&
      !sharedAppSignIn &&
      !(stored.clientId && stored.clientSecret);
    const authKind = manualSlackToken
      ? 'secret'
      : kind === 'piece:calendly'
        ? calendlyOAuth
          ? 'oauth2'
          : 'secret'
        : discordInstance || enrichmentOAuth
          ? 'oauth2'
          : metadata?.authKind;
    result.push({
      health: sourceHealth({
        kind,
        direction,
        // A CIMD grant has a public client ID and no secret. Pasted keys still
        // need replacement rather than the browser reconnect flow.
        credentialFree:
          kind === 'enrichment' && row.config.provider === 'mcp' && row.config.auth === 'none',
        oauthConfigured:
          enrichmentOAuth ||
          discordInstance ||
          calendlyOAuth ||
          sharedAppSignIn ||
          (authKind === 'oauth2' &&
            !!stored.clientId &&
            (!!stored.clientSecret ||
              (kind === 'piece:posthog' && stored.app_owner === 'cimd' && !stored.apiKey))),
        status: row.status,
        missing,
        emailScopeMissing,
        verifyFailed: row.lastVerifyOk === false,
        authenticationRejected:
          kind === 'piece:typeform' &&
          verify.success &&
          !verify.data.ok &&
          verify.data.details.status === 401,
        ...(run ? { runStatus: run.status } : {}),
        pollFailed: pollFailed.has(row.id),
        unresolvedDeliveryFailed: unresolvedDeliveries.has(row.id),
        hasRun: !!run,
        lastEventAt: row.lastEventAt,
        lastSuccessAt: succeeded ? (run.finishedAt ?? row.lastSuccessAt) : row.lastSuccessAt,
        importComplete: succeeded && row.backfillCursor === null,
        newerImportStaged,
        presenceFailingSince: presenceFailing.get(row.id) ?? null,
        gatewayRotation: gatewayRotationStatus(stored, now),
        now,
      }),
      runs7d,
      matching: {
        verifiedEmailAccounts,
        share:
          !identityCount || direction === 'sink' || row.kind === 'enrichment'
            ? null
            : verifiedEmailAccounts / identityCount,
        ...(emailScopeMissing
          ? { reason: 'no_email_scope' as const }
          : kind === 'slack-export' && verifiedEmailAccounts === 0
            ? { reason: 'export_has_no_emails' as const }
            : {}),
      },
      direction: metadata?.direction ?? 'source',
      ...(authKind ? { authKind } : {}),
      ...(['slack', 'slack-export'].includes(kind) && typeof row.config.teamId === 'string'
        ? { teamId: row.config.teamId }
        : {}),
      ...(['csv', 'slack-export'].includes(kind) && row.config.browserUpload === true
        ? { browserUpload: true as const }
        : {}),
      ...(row.lastVerifyAt && row.lastVerifyOk !== null
        ? {
            lastVerify: {
              ok: row.lastVerifyOk,
              message: verify.success ? verify.data.message : 'Verification result unavailable.',
              details: verify.success ? verify.data.details : {},
              checkedAt: row.lastVerifyAt.toISOString(),
            },
          }
        : {}),
      ...(restartRequired.has(row.id) ? { restartRequired: IMPORT_RESTART_REQUIRED } : {}),
      ...(run
        ? {
            lastRun: {
              kind: run.kind,
              status: run.status,
              startedAt: run.startedAt.toISOString(),
              ...(run.finishedAt ? { finishedAt: run.finishedAt.toISOString() } : {}),
              // Historical run errors may include provider request URLs or credentials.
              ...(importRestartRequired(run.error)
                ? { error: IMPORT_RESTART_REQUIRED }
                : run.error
                  ? {
                      error:
                        'The latest import failed. Verify the connection and retry the import.',
                    }
                  : {}),
              ...(typeof run.counts.pages === 'number'
                ? {
                    progress: {
                      done: run.counts.pages,
                      ...(typeof run.counts.estimatedPages === 'number'
                        ? { estimated: run.counts.estimatedPages }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      id: row.id,
      internal: isProvenanceConnection(row),
      ...(provider ? { provider } : {}),
      ...(providerName ? { providerName } : {}),
      kind,
      source: row.kind,
      // One key of `config`, named, rather than the config itself: the rest of it
      // can carry a private channel list, and this is the read the UI makes on
      // every page load.
      ...(typeof row.config.connector === 'string' ? { connector: row.config.connector } : {}),
      name: row.name,
      status: row.status,
      hasCredentials: row.credentialsEnc !== null,
      ...(row.lastEventAt === null ? {} : { lastEventAt: row.lastEventAt.toISOString() }),
      ...(row.lastSuccessAt === null ? {} : { lastSuccessAt: row.lastSuccessAt.toISOString() }),
      createdAt: row.createdAt.toISOString(),
      identityCount,
    });
  }
  if (options.counts !== false && result.length) {
    const byId = new Map(result.map((c) => [c.id, c]));
    const issues = await tx.execute<{
      connection: string;
      id: string;
      reason: string;
      assigned: boolean;
    }>(
      sql`select split_part(source_key,':',1) as connection,id,reason,assignee is not null as assigned from attention_items where source='source_connection' and principal='workspace' and closed_at is null order by updated_at desc,id`,
    );
    for (const { connection, ...issue } of issues.rows) {
      const c = byId.get(connection);
      if (c) {
        c.issues ??= [];
        c.issues.push(issue);
      }
    }
  }
  return options.counts === false
    ? result.map(({ identityCount: _count, matching: _matching, ...summary }) => summary)
    : result;
}

export { IdentityNotFoundError, LinkNotFoundError, PinnedLinkError } from './errors.js';

/**
 * Put back in the queue what an explicit allow-relink undo separated.
 *
 * The decided pairs reopen, whether a person accepted them or the matcher
 * closed them as `linked`. So does every other `linked` item that this undo
 * separated: the matcher closes an item as `linked` whenever a merge
 * puts its two accounts in one member (`closeCoMemberedItems` in match.ts), so
 * merging A and B also closes A–B′ when B′ was already B's. Once the undo has
 * put those accounts in two members again, that question is open again too,
 * and leaving it `linked` hides it from the queue until a full `match --all`.
 * Other `accepted` items stay as they are: a person decided those. A pair with
 * a standing "not the same" is never reopened.
 */
export async function reopenSeparatedReviews(
  tx: TenantTx,
  pairs: readonly { a: string; b: string }[],
  by: Actor,
  now: Date,
  splitBefore: ReadonlyMap<string, string> = new Map(),
) {
  const { reviewItems } = schema;
  // A standing assertion between any accounts of the two members
  // prevents both the direct pair and its siblings being linked again.
  const membersNotNegated = sql`not exists (
      select 1 from ${identities} x
        join ${identities} y on y.workspace_id = x.workspace_id
          and y.member_id = (select rb.member_id from ${identities} rb
            where rb.workspace_id = ${reviewItems.workspaceId} and rb.id = ${reviewItems.bIdentityId})
        join negative_assertions n on n.revoked_at is null
          and n.a_identity_id = least(x.id, y.id) and n.b_identity_id = greatest(x.id, y.id)
      where x.workspace_id = ${reviewItems.workspaceId}
        and x.member_id = (select ra.member_id from ${identities} ra
          where ra.workspace_id = ${reviewItems.workspaceId} and ra.id = ${reviewItems.aIdentityId}))`;
  for (const pair of pairs) {
    const rows = await tx
      .update(reviewItems)
      .set({ status: 'open', skippedAtScore: null, updatedAt: now })
      .where(
        and(
          or(
            and(eq(reviewItems.aIdentityId, pair.a), eq(reviewItems.bIdentityId, pair.b)),
            and(eq(reviewItems.aIdentityId, pair.b), eq(reviewItems.bIdentityId, pair.a)),
          ),
          inArray(reviewItems.status, ['accepted', 'linked']),
          membersNotNegated,
        ),
      )
      .returning({ id: reviewItems.id });
    for (const row of rows)
      await tx.insert(auditEvents).values({
        action: 'review.reopened',
        actorType: by.type,
        actorId: by.id ?? null,
        subjects: { reviewItemId: row.id, a: pair.a, b: pair.b },
        reason: 'Merge undone with allow-relink',
      });
  }

  // Scalar subqueries on `(workspace_id, id)`, as `closeCoMemberedItems` does,
  // so the membership test stays two primary-key probes per candidate item.
  const separated = sql`(select ra.member_id from ${identities} ra
      where ra.workspace_id = ${reviewItems.workspaceId} and ra.id = ${reviewItems.aIdentityId})
    <> (select rb.member_id from ${identities} rb
      where rb.workspace_id = ${reviewItems.workspaceId} and rb.id = ${reviewItems.bIdentityId})`;
  // A previous split can already have left a linked item across members.
  // Use the pre-undo snapshot to exclude those, including pairs between two
  // independent splits in one batch. Each pair has exactly one A endpoint.
  if (!pairs.length) return;
  for (const slice of chunk([...splitBefore.keys()])) {
    const candidates = await tx
      .select({ id: reviewItems.id, a: reviewItems.aIdentityId, b: reviewItems.bIdentityId })
      .from(reviewItems)
      .where(
        and(
          eq(reviewItems.status, 'linked'),
          inSet(reviewItems.aIdentityId, slice, 'uuid'),
          separated,
        ),
      );
    const ids = candidates
      .filter(({ a, b }) => splitBefore.get(a) === splitBefore.get(b))
      .map(({ id }) => id);
    for (const batch of chunk(ids)) {
      const rows = await tx
        .update(reviewItems)
        .set({ status: 'open', skippedAtScore: null, updatedAt: now })
        .where(
          and(eq(reviewItems.status, 'linked'), inArray(reviewItems.id, batch), membersNotNegated),
        )
        .returning({ id: reviewItems.id, a: reviewItems.aIdentityId, b: reviewItems.bIdentityId });
      if (rows.length)
        await tx.insert(auditEvents).values(
          rows.map((row) => ({
            action: 'review.reopened',
            actorType: by.type,
            actorId: by.id ?? null,
            subjects: { reviewItemId: row.id, a: row.a, b: row.b },
            before: { status: 'linked' },
            after: { status: 'open' },
            reason: 'Merge undone with allow-relink',
          })),
        );
    }
  }
}

/**
 * A merge undone with "not the same" answers its review item that way too.
 *
 * Without this the item stays `accepted` (or `linked`) under "Decided: same
 * person" while the graph holds two people and an assertion that they are not
 * one. Only an item whose pair actually carries a standing assertion moves:
 * that is what `rejected` means everywhere else, and what `resolveReviewItem`
 * reads to treat the decision as settled. The audit row says which link's
 * removal decided it; no `match_decisions` row, because nobody weighed the
 * pair's breakdown here.
 */
async function rejectUndoneReview(
  tx: TenantTx,
  pair: { a: string; b: string },
  meta: { by: Actor; now: Date; reason?: string; linkId: string; negativeGroupId?: string },
): Promise<void> {
  const { reviewItems } = schema;
  const { now } = meta;
  const items = await tx
    .select({ id: reviewItems.id, status: reviewItems.status, score: reviewItems.score })
    .from(reviewItems)
    .where(
      and(
        or(
          and(eq(reviewItems.aIdentityId, pair.a), eq(reviewItems.bIdentityId, pair.b)),
          and(eq(reviewItems.aIdentityId, pair.b), eq(reviewItems.bIdentityId, pair.a)),
        ),
        inArray(reviewItems.status, ['accepted', 'linked']),
        sql`exists (select 1 from negative_assertions n where n.revoked_at is null
          and n.a_identity_id = least(${reviewItems.aIdentityId}, ${reviewItems.bIdentityId})
          and n.b_identity_id = greatest(${reviewItems.aIdentityId}, ${reviewItems.bIdentityId}))`,
      ),
    );
  for (const item of items) {
    await tx
      .update(reviewItems)
      .set({ status: 'rejected', updatedAt: now })
      .where(eq(reviewItems.id, item.id));
    await tx.insert(auditEvents).values({
      action: 'review.decided',
      actorType: meta.by.type,
      actorId: meta.by.id ?? null,
      subjects: {
        reviewItemId: item.id,
        aIdentityId: pair.a,
        bIdentityId: pair.b,
        decision: 'not_same',
        undoneLinkId: meta.linkId,
        ...(meta.negativeGroupId === undefined ? {} : { negativeGroupId: meta.negativeGroupId }),
      },
      before: { status: item.status, score: item.score },
      after: { status: 'rejected' },
      reason: meta.reason ?? null,
      createdAt: now,
    });
  }
}
