/**
 * Materialised segment membership, with history (ADR 0025).
 *
 * A saved filter can answer differently every day. Computing membership only
 * at read time cannot say when somebody joined or who left overnight, and
 * provides no transition to fire an event on. `segment_memberships` records
 * the answer, and this module writes it.
 *
 * Four rules run through every function here.
 *
 * 1. **A transition is a set difference, computed in one statement.** For a
 *    given segment and a given set of members, "who matches now" minus "who has
 *    an open row" is the arrivals, and the open rows minus the matches are the
 *    departures. Both halves are CTEs of the same statement, so the cost of
 *    evaluating a segment is one round trip **per segment**, not per member —
 *    which is what lets `recomputeProfiles` call this for a page of two hundred
 *    people without turning into two hundred queries.
 * 2. **Nothing is deleted.** Leaving sets `left_at` and `left_reason`
 *    (AGENTS.md ground rule 2). The membership row retains when somebody
 *    joined, even when its reasons or status change.
 * 3. **The filter is somebody else's** — `segmentPredicate` in
 *    `segment-filter.ts` is the whole contract, and `null` from it means
 *    "explicit membership only", which is a segment this file has no opinion
 *    about. Nothing here parses a definition.
 * 4. **A transition is an event, and idempotence is what makes that safe.** One
 *    `segment.member_entered` or `segment.member_left` per row that actually
 *    moved, plus one `member.updated` naming `segments`, all in the caller's own
 *    transaction (ADR 0017). An evaluation that moves nobody writes nothing —
 *    which is the ordinary case, and is why every hook in the pipeline can call
 *    this unconditionally.
 */

import {
  preciseIsoTimestamp,
  type SegmentChange,
  type SegmentDefinition,
  SegmentFilterError,
} from '@ocmgr/core';
import {
  clockNow,
  inSet,
  isWorkspaceId,
  lockSegmentRows,
  lockWorkspace,
  requireGraphFence,
  schema,
  type TenantTx,
  type Tx,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { type RecordEventInput, recordEvents } from '@ocmgr/events';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { databaseNow } from './database-clock.js';
import { memberNotErasedSql } from './erasedGuard.js';
import { InvalidCursorError, SegmentNotFoundError } from './errors.js';
import { addMemberDeltas } from './event-deltas.js';
import { recordMembersUpdated, recordMembersUpdatedByKind } from './events-hooks.js';
import { hourlySweepCutoff, SEGMENT_SWEEP_MINUTE } from './hourly-sweep.js';
import { requireSegmentDefinitionWrite } from './ingest-transaction.js';
import { instantKey, parseInstantBound } from './instant.js';
import { skipOutcomeOutsiders } from './outcome-outsiders.js';
import { validCursorTimestamp } from './query-helpers.js';
import {
  type CarriedMoves,
  carriedBy,
  carriedIn,
  carriedMoves,
  carriedSql,
  enteredSinceSql,
  finishMoves,
} from './segment-carried.js';
import {
  clearedSql,
  clearingVersion,
  recordClearingDepartures,
} from './segment-clearing-events.js';
import { segmentPredicate } from './segment-filter.js';
import { type SegmentRefreshState, segmentRefreshState } from './segment-refresh-state.js';
import {
  applyAutomaticStatuses,
  carryFilterFollowUp,
  compileAutomaticStatuses,
  type MergeFollowUps,
} from './segment-statuses.js';
import {
  type AccountCountChange,
  keptByHand,
  recordMembershipDetails,
} from './segment-transition-details.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
} from './team-state.js';

const { memberProfiles, members, segmentMemberships, segments } = schema;

/**
 * Members one incremental hook will re-check inline before it gives up and
 * asks for the whole segment to be re-evaluated instead.
 *
 * The bound is on the *members*, not on the statements: the statement count is
 * one per live segment either way, and what grows with the page is the work
 * each of those statements does. `recomputeProfiles(tx, 'all')` on a real
 * community is fifty thousand ids, and a `WHERE m.id = any($1)` over fifty
 * thousand uuids inside somebody's ingest transaction is a different kind of
 * operation from the same statement over two hundred.
 *
 * Above the bound the segment is marked stale and left
 * for `segment.refresh`, which does the same work chunked and outside anybody's
 * critical path. Marking rather than enqueuing is deliberate: the mark commits
 * with the change that caused it, so a crash between the two cannot lose the
 * request, and a caller that *does* hold a queue handle passes `enqueueRefresh`
 * to make it prompt as well as certain.
 */
export const INLINE_MEMBER_LIMIT = 2_000;

/** Members one `refreshSegment` statement covers. */
export const REFRESH_CHUNK = 2_000;

async function segmentStaleCutoff(tx: Tx): Promise<Date> {
  return hourlySweepCutoff(await databaseNow(tx), SEGMENT_SWEEP_MINUTE);
}

export interface SegmentTransition {
  segmentId: string;
  memberId: string;
}

export interface EvaluateSegmentsResult {
  entered: SegmentTransition[];
  left: SegmentTransition[];
  /** Live filter segments this call looked at. */
  segments: number;
  /**
   * Segments left for `segment.refresh` because the member set was too large to
   * re-check inline, or an earlier clearing still owes announcements.
   */
  deferred: string[];
}

export interface EvaluateSegmentsOptions {
  /** A shared profile pass still owes its organisation refresh. */
  rebuilt?: boolean | 'profileOnly';
  mergeFollowUps?: MergeFollowUps;
  accountChange?: AccountCountChange;
  groupId?: string;
  now?: Date;
  /** What the reason column says put this transition on the row. */
  by?: string;
  /**
   * How many departures a clearing will announce inline before it defers.
   *
   * `INLINE_MEMBER_LIMIT` everywhere but the tests, which cannot afford to seed
   * two thousand members to reach it. Nothing else passes it: a caller that
   * knew better than the bound would be a caller deciding how long somebody
   * else's request takes.
   */
  announceInline?: number;
  /**
   * Ask for a full re-evaluation of a segment this call declined to do inline.
   *
   * Optional, and absent everywhere the engine is called from a terminal: the
   * mark on `segments.evaluated_at` is what makes the request durable, and this
   * is only what makes it prompt. A job hands `ctx.enqueue` bound to
   * `segment.refresh`; nothing else has to.
   */
  enqueueRefresh?(segmentId: string): Promise<void>;
  /**
   * Only the segments whose filter reads an `organisation.*` field: the ones
   * an employer's change can move for somebody whose own record did not
   * change (a coworker). Past the inline bound only these are marked stale.
   *
   * `'own'` is for members whose own organisations may have changed. It adds
   * the segments that search, because a search finds a member by the name of
   * their organisation, and that is a coworker's concern only if a name moves.
   */
  organisationOnly?: true | 'own';
  /**
   * The caller's own `member.updated` for these members (a tag added or
   * removed), folded into the one this call records for anybody it moves, so a
   * single action is a single `member.updated`. Recorded as given
   * for the members nobody moved, and for all of them when nothing could be
   * evaluated inline.
   */
  memberUpdate?: { changed: readonly string[]; deltas: MemberUpdateDeltas };
}

/** {@link EvaluateSegmentsOptions.memberUpdate}, and whether it was recorded. */
interface MemberUpdateFold {
  memberIds: readonly string[];
  changed: readonly string[];
  deltas: MemberUpdateDeltas;
  recorded: boolean;
}

interface LiveSegment {
  definition: SegmentDefinition;
  id: string;
  /** Whether the filter names an `organisation.*` field. */
  readsOrganisation: boolean;
  /** Whether it reads a member's own organisations: the same, or a search. */
  readsOwnOrganisation: boolean;
  name: string;
  definitionVersion: number;
  pendingClearing: boolean;
  predicate: SQL;
  automatic: SQL | null;
}

/**
 * A list of member ids as a one-column relation.
 *
 * A `VALUES` list rather than `unnest($1::uuid[])`, because drizzle's `sql`
 * template flattens an interpolated JS array into adjacent parameters with
 * nothing between them — `$1$2` — which is a syntax error at best and the
 * wrong query at worst. One parameter per id is explicit and there are at most
 * `REFRESH_CHUNK` of them.
 */
function idScope(ids: readonly string[]): SQL {
  return sql`select member_id from (values ${sql.join(
    ids.map((id) => sql`(${id}::uuid)`),
    sql`, `,
  )}) as v(member_id)`;
}

/**
 * Whether a segment's membership can change when somebody else joins or leaves
 * the member's organisation: it names an `organisation.*` field in its
 * definition or in a status filter, or reaches a segment that does through
 * `contact.segments`, which the compiler inlines. A coworker is re-evaluated
 * only for these segments, so a miss here leaves the
 * coworker's membership stale until the hourly sweep. Cycle-safe: saving and
 * compiling both refuse a segment that reaches itself, but a visited set costs
 * nothing.
 *
 * With `own`, whether it can change when the member's own organisations do. That
 * adds whether they have one, and a member search, which matches the name of an
 * organisation they are in.
 */
function organisationReader(
  rows: readonly { id: string; name: string; definition: unknown; statuses: unknown }[],
  own = false,
): (id: string) => boolean {
  const byKey = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    byKey.set(row.id, row);
    byKey.set(row.name.trim().toLowerCase(), row);
  }
  const statusFilters = (statuses: unknown): unknown[] =>
    Array.isArray(statuses)
      ? statuses.map((s) =>
          s !== null && typeof s === 'object' ? (s as { filter?: unknown }).filter : undefined,
        )
      : [];
  const references = (node: unknown, out: string[] = []): string[] => {
    if (Array.isArray(node)) for (const item of node) references(item, out);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (record.field === 'contact.segments' && Array.isArray(record.value))
        for (const v of record.value) if (typeof v === 'string') out.push(v.trim().toLowerCase());
      for (const value of Object.values(record)) references(value, out);
    }
    return out;
  };
  const searches = (definition: unknown, filters: string): boolean =>
    filters.includes('"contact.search"') ||
    // The legacy key for the same condition.
    Boolean((definition as { query?: unknown } | null)?.query);
  const memo = new Map<string, boolean>();
  const reads = (id: string, visiting: Set<string>): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const row = byKey.get(id);
    if (row === undefined || visiting.has(id)) return false;
    visiting.add(id);
    const filters = [row.definition ?? {}, ...statusFilters(row.statuses)];
    const text = JSON.stringify(filters);
    const result =
      text.includes('"organisation.') ||
      (own && (text.includes('"contact.has_organisation"') || searches(row.definition, text))) ||
      references(filters).some((ref) => {
        const target = byKey.get(ref);
        return target !== undefined && reads(target.id, visiting);
      });
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  return (id) => reads(id, new Set());
}

/**
 * Every segment in the workspace whose filter this file is responsible for.
 *
 * One read of `segments`, then one `segmentPredicate` per row. The compiler
 * resolves references inside the workspace. Segments whose predicate is `null`
 * are explicit-only and are dropped here, so nothing downstream has to keep
 * remembering that `{}` matches everybody.
 */
async function liveSegments(
  tx: TenantTx,
  only?: readonly string[],
  broken?: string[],
  mode: 'exclusive' | 'held' | 'matcher' = 'exclusive',
  newlyBroken?: string[],
): Promise<LiveSegment[]> {
  // This helper is used only by mutation paths. Lock before reading the filter
  // and pending marker, and before diff/defer/stamp can take membership locks.
  // Even a one-segment refresh uses the common order: its caller may touch
  // another segment later in this same transaction.
  const rows = await lockSegmentRows(tx, mode === 'matcher' ? 'held' : mode);
  const wanted = only === undefined ? null : new Set(only);
  const undeleted = rows.filter((r) => r.deletedAt === null);
  const readsOrganisation = organisationReader(undeleted);
  const readsOwnOrganisation = organisationReader(undeleted, true);
  const out: LiveSegment[] = [];
  const recovered: string[] = [];
  for (const row of rows) {
    if (row.deletedAt !== null) continue;
    if (wanted !== null && !wanted.has(row.id)) continue;
    // The matcher holds the shared graph fence. Leave definition recovery and
    // pending clearings to the normal post-merge profile pass.
    if (mode === 'matcher' && (isBrokenFilterAt(row.evaluatedAt) || row.announceLeftAt !== null))
      continue;
    /*
     * The stored jsonb, handed to the compiler as whatever shape it accepts.
     * `Parameters<…>` rather than an imported `SegmentDefinition` deliberately: this file is downstream of the filter language and must not
     * pin which module owns the type, or a definition gaining a key becomes an
     * edit here as well as there.
     */
    let predicate: SQL | null;
    let automatic: SQL | null;
    try {
      predicate = await segmentPredicate(
        tx,
        row.definition as unknown as Parameters<typeof segmentPredicate>[1],
        undefined,
        // Membership is only ever compared for a page of named members.
        { fewMembers: true },
      );
      // The matcher only carries manual follow-up. The queued profile pass
      // will compute automatic statuses from the combined record.
      automatic = mode === 'matcher' ? null : await compileAutomaticStatuses(tx, row.statuses);
    } catch (error) {
      /*
       * A saved filter that no longer compiles — a chain of segments that grew
       * past the expansion bound, a name that now resolves somewhere else. A
       * hook that is re-checking *other* people for *every* segment must not
       * fail the tag, the ingest or the recompute that called it because of
       * this one (`broken` collects it instead). Without `broken` —
       * `refreshSegment`, which
       * is about this segment alone — the error is the answer: reading a
       * broken filter as "no filter" would close every row it opened.
       */
      if (broken === undefined || !(error instanceof SegmentFilterError)) throw error;
      broken.push(row.id);
      if (!isBrokenFilterAt(row.evaluatedAt)) newlyBroken?.push(row.id);
      continue;
    }
    // Marked broken, and compiles again (a tag it names was re-created, a
    // chain it reads shrank): back to the sweep, which walks it.
    if (isBrokenFilterAt(row.evaluatedAt)) recovered.push(row.id);
    if (predicate === null && automatic === null) continue;
    out.push({
      id: row.id,
      definition: row.definition as SegmentDefinition,
      readsOrganisation: readsOrganisation(row.id),
      readsOwnOrganisation: readsOwnOrganisation(row.id),
      name: row.name,
      definitionVersion: row.definitionVersion,
      pendingClearing: row.announceLeftAt !== null,
      predicate: predicate ?? sql`false`,
      automatic,
    });
  }
  if (recovered.length > 0) {
    await requireSegmentDefinitionWrite(tx);
    await tx
      .update(segments)
      .set({
        evaluatedAt: null,
        refreshCursor: null,
        refreshPagesDone: 0,
        refreshQueuedAt: sql`now()`,
      })
      .where(and(inArray(segments.id, recovered), eq(segments.evaluatedAt, BROKEN_FILTER_AT)));
  }
  return out;
}

/**
 * Hand a set of segments to `segment.refresh` instead of doing them here.
 *
 * The stale evaluation time is the durable half of the request. It
 * commits with the change that caused it, so a process that dies before the
 * queue accepts anything still leaves the request written down. The optional
 * `enqueueRefresh` is only what makes it prompt.
 */
async function defer(
  tx: TenantTx,
  live: readonly LiveSegment[],
  options: EvaluateSegmentsOptions,
): Promise<string[]> {
  if (live.length === 0) return [];
  await requireSegmentDefinitionWrite(tx);
  await tx
    .update(segments)
    .set({
      evaluatedAt: deferredEvaluation,
      refreshCursor: null,
      refreshPagesDone: 0,
      refreshQueuedAt: sql`now()`,
    })
    .where(
      and(
        isNull(segments.deletedAt),
        inArray(
          segments.id,
          live.map((s) => s.id),
        ),
      ),
    );
  const ids = live.map((s) => s.id);
  for (const id of ids) await options.enqueueRefresh?.(id);
  return ids;
}

/**
 * Mark every live filter segment as needing a full re-evaluation.
 *
 * What a whole-community pass calls instead of evaluating: `organisations
 * rebuild` with no scope has changed something about everybody, and the honest
 * response to that is not fifty thousand ids in one statement — it is to say so
 * and let `segment.refresh` walk each segment in ranges.
 */
export async function markSegmentsStale(
  tx: TenantTx,
  options: EvaluateSegmentsOptions = {},
): Promise<string[]> {
  const broken: string[] = [];
  const deferred = await defer(tx, await liveSegments(tx, undefined, broken), options);
  return [...deferred, ...(await markBroken(tx, broken))];
}

/**
 * `segments.evaluated_at` of a segment whose saved filter does not compile.
 *
 * Marking a broken segment `evaluated_at = null` would put it first in every
 * hourly sweep and repeatedly retry a filter that needs an owner's attention.
 * This instant is later than any cutoff, so neither `staleSegments` nor the
 * cross-tenant `workspacesWithStaleSegments` selects it. Every read maps it to
 * `broken: true` with no `evaluatedAt`. It clears as soon as the filter compiles
 * again: when the segment is saved (with a new definition or the same one),
 * when any other segment or a tag is saved, when a hook runs
 * ({@link recoverBrokenSegments}, `liveSegments`), or on `segments refresh`.
 * Until then a refresh answers with the compiler's refusal and leaves it.
 */
export const BROKEN_FILTER_AT = new Date('9999-01-01T00:00:00.000Z');

// The sweeper sees evaluated_at but not refresh_queued_at. Make data-only
// work due while retaining proof that this filter had a whole walk. Always
// queue in the same write so readers hide the marker. A new, edited or
// just-recovered filter has no such proof and must stay null until completion.
export const DEFERRED_FILTER_AT = new Date(0);
export const deferredEvaluation = sql`case
  when ${segments.evaluatedAt} <> ${BROKEN_FILTER_AT.toISOString()}::timestamptz
  then ${DEFERRED_FILTER_AT.toISOString()}::timestamptz end`;

export function isBrokenFilterAt(value: Date | string | null | undefined): boolean {
  return value != null && new Date(value).getTime() === BROKEN_FILTER_AT.getTime();
}

/**
 * Clear {@link BROKEN_FILTER_AT} from every segment marked with it whose filter
 * compiles now, handing it back to the sweep (`evaluated_at = null`); the ids
 * cleared. One read when nothing is marked, which is nearly always.
 *
 * A filter stops compiling because of something *else* (a segment it names, a
 * field, a chain past the bound), so it starts compiling again the same way,
 * with nobody saving it. Every segment and tag save and every hook asks
 * (`evaluateSegmentsFor`, even with nobody to re-check), rather than only a
 * save that changed the broken segment's own definition.
 * Include every marked segment so a referrer two hops up recovers with the
 * one it names. An archive can also invalidate filters without moving any
 * carriers: `recheckAll` compiles every live segment in the same pass, since a
 * filter that reads a newly broken segment breaks with it.
 */
export async function recoverBrokenSegments(
  tx: TenantTx,
  { recheckAll = false, ...options }: EvaluateSegmentsOptions & { recheckAll?: boolean } = {},
): Promise<string[]> {
  const marked = (
    await tx
      .select({ id: segments.id })
      .from(segments)
      .where(and(isNull(segments.deletedAt), eq(segments.evaluatedAt, BROKEN_FILTER_AT)))
  ).map((r) => r.id);
  if (marked.length === 0 && !recheckAll) return [];
  const stillBroken: string[] = [];
  const newlyBroken: string[] = [];
  await liveSegments(tx, recheckAll ? undefined : marked, stillBroken, 'exclusive', newlyBroken);
  await markBroken(tx, newlyBroken);
  const recovered = marked.filter((id) => !stillBroken.includes(id));
  /*
   * Walk recovered filters here, as `createSegment` walks a new filter. Leaving
   * them to the hourly sweep would keep restored segments at "Refreshing…"
   * with their paused membership. `materialiseSegment` defers on a community
   * too large to walk inline.
   */
  for (const id of recovered)
    await materialiseSegment(tx, id, { ...options, by: options.by ?? 'segment.recovered' });
  return recovered;
}

/**
 * profile.derived holds the shared graph fence and its own writer mutex. Its
 * member locks do not cover coworkers, so only invalidate here; segment.refresh
 * retains its exclusive, paged membership diff. Shared ingest reads definitions
 * without row locks and cannot write these markers. Exclusive definition edits
 * and refresh pages cannot overlap us. Lock definitions in UUID order before
 * resetting cursors, and recover broken filters without an inline workspace walk.
 */
export async function deferDerivedSegments(
  tx: TenantTx,
  coworkers: ReadonlySet<string>,
  evaluationRolledBack: boolean,
  nameChanged: boolean,
): Promise<void> {
  await requireGraphFence(tx, 'profile.derived');
  const rows = await tx.select().from(segments).orderBy(segments.id).for('no key update');
  const live = rows.filter((row) => row.deletedAt === null);
  // Rolled back, the profiled members' own evaluation is owed as well.
  const readsOrganisation = organisationReader(live, evaluationRolledBack || nameChanged);
  // A truncated coworker lookup cannot prove a completed page is unaffected.
  const firstCoworker =
    coworkers.size <= INLINE_MEMBER_LIMIT ? [...coworkers].sort()[0] : undefined;
  const dirty: string[] = [];
  const broken: string[] = [];
  for (const row of live) {
    if (evaluationRolledBack) {
      try {
        await segmentPredicate(tx, row.definition as SegmentDefinition);
        await compileAutomaticStatuses(tx, row.statuses);
      } catch (error) {
        if (!(error instanceof SegmentFilterError)) throw error;
        if (!isBrokenFilterAt(row.evaluatedAt)) broken.push(row.id);
        continue;
      }
      if (isBrokenFilterAt(row.evaluatedAt)) {
        dirty.push(row.id);
        continue;
      }
    }
    if (isBrokenFilterAt(row.evaluatedAt) || !readsOrganisation(row.id)) continue;
    // An already-queued walk will visit any affected coworkers ahead of its
    // cursor. Preserve its progress and position in the refresh queue.
    if (
      row.refreshQueuedAt &&
      (row.refreshCursor === null ||
        (!evaluationRolledBack && firstCoworker && row.refreshCursor < firstCoworker))
    )
      continue;
    dirty.push(row.id);
  }
  if (broken.length)
    await tx
      .update(segments)
      .set({
        evaluatedAt: BROKEN_FILTER_AT,
        refreshCursor: null,
        refreshPagesDone: 0,
        refreshQueuedAt: null,
      })
      .where(inArray(segments.id, broken));
  if (dirty.length)
    await tx
      .update(segments)
      .set({
        evaluatedAt: deferredEvaluation,
        refreshCursor: null,
        refreshPagesDone: 0,
        refreshQueuedAt: sql`coalesce(${segments.refreshQueuedAt}, now())`,
      })
      .where(inArray(segments.id, dirty));
}

/**
 * Leave segments whose filter no longer compiles to the person who owns them:
 * their membership is no longer being kept (the hooks skip them), and the
 * sweep stops asking (see {@link BROKEN_FILTER_AT}). Only where not marked
 * already, so a workspace with one broken segment does not rewrite its row on
 * every tag.
 */
async function markBroken(tx: TenantTx, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  await requireSegmentDefinitionWrite(tx);
  await tx
    .update(segments)
    .set({
      evaluatedAt: BROKEN_FILTER_AT,
      refreshCursor: null,
      refreshQueuedAt: null,
      refreshPagesDone: 0,
    })
    .where(
      and(
        inArray(segments.id, [...ids]),
        sql`${segments.evaluatedAt} is distinct from ${BROKEN_FILTER_AT.toISOString()}::timestamptz`,
      ),
    );
  return [...ids];
}

/**
 * The statement. One segment, one bounded scope of members, both directions.
 *
 * The scope is a SQL fragment rather than a list so that `refreshSegment` can
 * pass a *range* (`m.id > $last order by m.id limit n`) and the incremental path
 * can pass `m.id = any($ids)`, with one copy of the diff between them. A second
 * copy is how a segment ends up entering people on one path and not the other.
 *
 * `open_now` deliberately does not filter on `kind`. The unique index allows one
 * open row per (segment, member) whatever put it there, so somebody explicitly
 * added *is* in the segment and the filter must not open a second row for them.
 * A departure requires both reasons to be absent. Retained rows update their
 * reason to filter, explicit or both without changing entry time or status.
 */
async function diff(
  tx: TenantTx,
  segment: LiveSegment,
  ids: readonly string[],
  now: Date,
  by: string,
  carried: CarriedMoves,
  options: Pick<
    EvaluateSegmentsOptions,
    'accountChange' | 'groupId' | 'mergeFollowUps' | 'rebuilt'
  > = {},
  scope = idScope(ids),
): Promise<{ entered: string[]; left: string[] }> {
  const enteredReason = { by, definition_version: segment.definitionVersion };
  const leftReason = { by, definition_version: segment.definitionVersion };
  const transfers = options.mergeFollowUps?.get(segment.id);
  const rows = (
    await tx.execute<{ id: string; direction: 'entered' | 'left'; member_id: string }>(sql`
      with scope as (select member_id from (${scope}) candidates where ${memberNotErasedSql(sql`candidates.member_id`)}),
      matches as (
        select m.id as member_id
        from ${members} m
        -- The scope has at most REFRESH_CHUNK members. Keep profile probes on
        -- the composite key even when RLS statistics estimate a new tenant at one.
        left join lateral (
          select p.* from ${memberProfiles} p
          where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
        ) p on true
        where m.id in (select member_id from scope) and ${segment.predicate}
      ),
      open_now as (
        select sm.id, sm.workspace_id, sm.member_id, sm.kind
        from ${segmentMemberships} sm
        where sm.segment_id = ${segment.id}::uuid
          and sm.left_at is null
          and sm.member_id in (select member_id from scope)
      ),
      reasons as (
        -- IN hashes matches once; a join between the two CTEs can plan as a
        -- nested loop comparing every open membership with every match.
        select o.id, o.kind as stored_kind,
          case when o.member_id in (select m.member_id from matches m)
          then case when em.member_id is not null then 'both' else 'filter' end
          when em.member_id is not null then 'explicit' else null end as kind
        from open_now o
        -- Looked up row by row: either side can be newer than its statistics.
        left join lateral (
          select e.member_id from segment_members e where e.workspace_id = o.workspace_id
            and e.segment_id = ${segment.id}::uuid and e.member_id = o.member_id offset 0
        ) em on true
      ),
      entered as (
        insert into ${segmentMemberships}
          (segment_id, member_id, kind, entered_at, entered_reason)
        select ${segment.id}::uuid, m.member_id, 'filter', ${now}::timestamptz,
               ${JSON.stringify(enteredReason)}::jsonb || ${
                 Object.keys(carried.entering).length === 0
                   ? sql`'{}'::jsonb`
                   : sql`coalesce(${JSON.stringify(carried.entering)}::jsonb -> m.member_id::text, '{}')`
}
        from matches m
        -- Both projections are NOT NULL: matches uses members.id; open_now
        -- uses segment_memberships.member_id, without outer null extension.
        -- NOT IN can hash this bounded set instead of comparing every pair.
        where m.member_id not in (select o.member_id from open_now o)
        on conflict do nothing
        returning id, member_id
      ),
      departed as (
        update ${segmentMemberships} sm
        set left_at = ${now}::timestamptz, left_reason = ${JSON.stringify(leftReason)}::jsonb || ${
          carried.leaving.size === 0
            ? sql`'{}'::jsonb`
            : sql`case when sm.member_id = any(${sql.param([...carried.leaving])}::uuid[])
                then '{"moved": true}'::jsonb else '{}' end`
        }
        -- Materialize at most REFRESH_CHUNK departure ids once. An IN subquery
        -- can flatten into a nested loop that re-filters open_now for every
        -- membership when this table's tenant statistics lag the member table.
        where sm.id = any(array(
          select r.id from reasons r where r.kind is null
        ))
        returning sm.id, sm.member_id
      ), retained as (
        -- Only changed reasons, found by key; the new kind comes from hashed
        -- sets rather than a join that can rescan reasons for every row.
        update ${segmentMemberships} sm set kind = case
            when sm.id in (select r.id from reasons r where r.kind = 'both') then 'both'
            when sm.id in (select r.id from reasons r where r.kind = 'filter') then 'filter'
            else 'explicit' end
        where sm.id = any(array(
          select r.id from reasons r
          where r.kind is not null and r.kind is distinct from r.stored_kind
        ))
      )
      select id, 'entered' as direction, member_id from entered
      union all
      select id, 'left' as direction, member_id from departed
    `)
  ).rows;
  const rebuilt =
    options.rebuilt === 'profileOnly' ? !segment.readsOwnOrganisation : options.rebuilt;
  await finishMoves(tx, carried, ids, rows, rebuilt);
  await recordMembershipDetails(
    tx,
    segment.id,
    rows.map((row) => ({ ...row, carried: carriedBy(carried, row) })),
    by,
    'filter',
    segment.definition,
    options.accountChange,
  );
  const entered: string[] = [];
  const left: string[] = [];
  for (const row of rows) (row.direction === 'entered' ? entered : left).push(row.member_id);
  if (transfers && entered.length) await carryFilterFollowUp(tx, transfers, rows);
  await applyAutomaticStatuses(
    tx,
    segment.id,
    sql`select member_id from (${scope}) candidates where ${memberNotErasedSql(sql`candidates.member_id`)}`,
    segment.automatic,
    options.groupId,
  );
  return { entered, left };
}

/**
 * One `outbound_events` row per transition, and one `member.updated` per member
 * that moved (ADR 0017).
 *
 * Two families rather than one because they answer different questions. A
 * subscriber wiring "post to #champions when somebody becomes a champion" wants
 * the segment on the event; a warehouse keeping a copy of the member wants to
 * know the member changed and does not care which of the three label kinds did
 * it. `member.updated` carries `segments` in `changed` for that second question.
 */
async function announce(
  tx: TenantTx,
  names: ReadonlyMap<string, string>,
  entered: readonly SegmentTransition[],
  left: readonly SegmentTransition[],
  now: Date,
  fold?: MemberUpdateFold,
  kind: 'filter' | 'explicit' = 'filter',
): Promise<void> {
  if (entered.length === 0 && left.length === 0) return;
  const events: RecordEventInput[] = [];
  const name = (id: string): string => names.get(id) ?? '';
  for (const t of entered) {
    events.push({
      topic: 'segment.member_entered',
      occurredAt: now,
      data: {
        segment_id: t.segmentId,
        segment_name: name(t.segmentId),
        member_id: t.memberId,
        kind,
      },
    });
  }
  for (const t of left) {
    events.push({
      topic: 'segment.member_left',
      occurredAt: now,
      data: {
        segment_id: t.segmentId,
        segment_name: name(t.segmentId),
        member_id: t.memberId,
        kind,
      },
    });
  }
  await skipOutcomeOutsiders(tx, entered);
  await recordEvents(tx, events);
  // Built by iteration rather than by spreading two arrays into a third: at the
  // inline bound with fifty live segments this is a hundred thousand
  // transitions, and `[...a, ...b]` on arrays that size is the same
  // `Function.prototype.apply` ceiling `EVENT_INSERT_ROWS` exists for.
  const moved = new Set<string>();
  const deltas = new Map<string, MemberUpdateDeltas>();
  for (const [transitions, key] of [
    [entered, 'segments_entered'],
    [left, 'segments_left'],
  ] as const) {
    for (const t of transitions) {
      moved.add(t.memberId);
      addMemberDeltas(deltas, t.memberId, {
        [key]: [{ segment_id: t.segmentId, segment_name: name(t.segmentId) }],
      });
    }
  }
  if (fold === undefined) {
    await recordMembersUpdated(tx, [...moved], ['segments'], now, deltas);
    return;
  }
  const changedByMember = new Map<string, Set<string>>();
  for (const memberId of fold.memberIds) {
    changedByMember.set(memberId, new Set(fold.changed));
    addMemberDeltas(deltas, memberId, fold.deltas);
  }
  for (const memberId of moved) {
    const changed = changedByMember.get(memberId) ?? new Set<string>();
    changed.add('segments');
    changedByMember.set(memberId, changed);
  }
  await recordMembersUpdatedByKind(tx, changedByMember, now, deltas);
  fold.recorded = true;
}

/**
 * Re-evaluate every live filter segment for a set of members.
 *
 * This is the hook the pipeline calls: at the end of `recomputeProfiles`, at
 * the end of `ingest`, and after every tag, custom field and organisation write
 * — always in the caller's own transaction, so the membership and the change
 * that caused it commit or roll back together.
 *
 * Idempotent, and cheap when nothing moved: a member who still matches has an
 * open row, so the insert finds nothing to do and the update finds nothing to
 * close. A workspace with no filter segments at all costs exactly one read of
 * `segments`.
 */
export async function evaluateSegmentsFor(
  tx: TenantTx,
  memberIds: readonly string[],
  options: EvaluateSegmentsOptions = {},
): Promise<EvaluateSegmentsResult> {
  const fold: MemberUpdateFold | undefined =
    options.memberUpdate === undefined
      ? undefined
      : { memberIds: [...new Set(memberIds)], ...options.memberUpdate, recorded: false };
  const result = await evaluateSegments(tx, memberIds, options, fold);
  if (fold !== undefined && !fold.recorded)
    await recordMembersUpdated(tx, fold.memberIds, fold.changed, options.now, fold.deltas);
  return result;
}

/** The matcher queues profile rebuilds. Check only the filter rows with
 * follow-up now, while the link and its member locks are still ours. Leave
 * segment definition recovery to the normal profile pass. */
export async function evaluateMatchedFollowUps(tx: TenantTx, followUps: MergeFollowUps, now: Date) {
  if (!followUps.size) return;
  const live = await liveSegments(tx, [...followUps.keys()], [], 'matcher');
  for (const segment of live) {
    const transfers = followUps.get(segment.id);
    if (!transfers) continue;
    for (const slice of chunk([...transfers.keys()], REFRESH_CHUNK)) {
      // Never close or reclassify a survivor's existing membership using a
      // profile that is still awaiting recomputation.
      const scope = sql`select candidate.member_id from (${idScope(slice)}) candidate
        where not exists (select 1 from segment_memberships sm
          where sm.member_id = candidate.member_id and sm.segment_id = ${segment.id}::uuid
            and sm.left_at is null)`;
      const carried = await carriedMoves(tx, slice, [segment.id]);
      const moved = await diff(
        tx,
        segment,
        slice,
        now,
        'merged',
        carriedIn(carried, segment.id),
        {
          mergeFollowUps: followUps,
        },
        scope,
      );
      const entered = moved.entered.map((memberId) => ({ segmentId: segment.id, memberId }));
      await announce(tx, new Map([[segment.id, segment.name]]), entered, [], now);
    }
  }
}

/** A rename changes the names searchable for every member of that employer. */
export async function evaluateCoworkers(
  tx: TenantTx,
  coworkers: ReadonlySet<string>,
  renamed: ReadonlySet<string>,
  options: Pick<EvaluateSegmentsOptions, 'by' | 'groupId' | 'now'>,
) {
  if (renamed.size) {
    await evaluateSegmentsFor(tx, [...renamed], { ...options, organisationOnly: 'own' });
    if (renamed.size === coworkers.size || renamed.size > INLINE_MEMBER_LIMIT) return;
  }
  // Keep the overflow marker for a truncated lookup, even if some of the
  // returned members were already evaluated for a rename.
  const others =
    coworkers.size > INLINE_MEMBER_LIMIT
      ? [...coworkers]
      : [...coworkers].filter((id) => !renamed.has(id));
  await evaluateSegmentsFor(tx, others, { ...options, organisationOnly: true });
}

async function evaluateSegments(
  tx: TenantTx,
  memberIds: readonly string[],
  options: EvaluateSegmentsOptions,
  fold: MemberUpdateFold | undefined,
): Promise<EvaluateSegmentsResult> {
  const ids = [...new Set(memberIds)];
  const result: EvaluateSegmentsResult = { entered: [], left: [], segments: 0, deferred: [] };
  if (ids.length === 0) {
    // Nobody to re-check, but the change that called this (a tag renamed or
    // deleted that nobody carried) can still have mended a broken filter.
    await recoverBrokenSegments(tx);
    return result;
  }
  const unevaluable: string[] = [];
  const newlyBroken: string[] = [];
  const live = (await liveSegments(tx, undefined, unevaluable, 'held', newlyBroken)).filter(
    (segment) =>
      options.organisationOnly === undefined ||
      (options.organisationOnly === 'own'
        ? segment.readsOwnOrganisation
        : segment.readsOrganisation),
  );
  await markBroken(tx, newlyBroken);
  result.segments = live.length;
  if (live.length === 0) {
    result.deferred = unevaluable;
    return result;
  }
  // After the locks: this change comes after the merge that it waited for.
  const now = options.now ?? (await clockNow(tx));
  const by = options.by ?? 'evaluate';

  if (ids.length > INLINE_MEMBER_LIMIT) {
    /*
     * Too many to re-check here. Mark every live segment stale and let
     * `segment.refresh` do it properly — chunked, outside this transaction, and
     * without the ingest that triggered it waiting on a full member scan per
     * segment. See INLINE_MEMBER_LIMIT.
     */
    result.deferred = [...(await defer(tx, live, options)), ...unevaluable];
    return result;
  }

  // A re-filter must not announce arrivals ahead of its earlier clearing.
  // Draining that clearing here would make even a one-member hook unbounded.
  // Leave both jobs to refreshSegment, which announces the clearing before its
  // diff, and retain the durable request even when no queue handle is available.
  result.deferred = [
    ...(await defer(
      tx,
      live.filter((s) => s.pendingClearing),
      options,
    )),
    ...unevaluable,
  ];
  const names = new Map(live.map((s) => [s.id, s.name]));
  const carried = await carriedMoves(
    tx,
    ids,
    live.filter((s) => !s.pendingClearing).map((s) => s.id),
  );
  for (const segment of live) {
    if (segment.pendingClearing) continue;
    for (const slice of chunk(ids, REFRESH_CHUNK)) {
      const moves = carriedIn(carried, segment.id);
      const moved = await diff(tx, segment, slice, now, by, moves, options);
      for (const memberId of moved.entered) {
        result.entered.push({ segmentId: segment.id, memberId });
      }
      for (const memberId of moved.left) result.left.push({ segmentId: segment.id, memberId });
    }
  }
  await announce(tx, names, result.entered, result.left, now, fold);
  return result;
}

export interface RefreshSegmentResult extends EvaluateSegmentsResult {
  segmentId: string;
  /** Open rows in the segment after the refresh, counted rather than stored. */
  memberCount: number;
  evaluatedAt: string;
  /** Departures from an earlier clearing that this call announced. */
  announced: number;
}

/** Departures one `segment.member_left` insert covers. `EVENT_INSERT_ROWS`'s twin. */
const ANNOUNCE_CHUNK = 500;

/**
 * Announce a clearing that closed its rows and deferred its announcements.
 *
 * The rows are already closed and committed; `announce_left_at` is when. So the
 * work is to find them — `left_at` equal to that instant, which is exactly what
 * `segment_memberships_left_idx` is for — and record them in batches with the
 * transition's own timestamp rather than this job's. The shared clearing helper
 * uses membership-interval event IDs: targeted merge departures are already paid
 * and must not be emitted again after their survivor has re-entered.
 *
 * The announcement and clearing of the mark share one transaction, so a crash
 * rolls back the events *and* the clearing of the mark together and the retry
 * announces the set once. That is the property that makes deferring the
 * announcement safe: it is late, and it is not lost, and it does not double.
 *
 * **Reading the mark claims it.** Two `segment.refresh` runs for one segment
 * are ordinary — `singletonKey` keeps one in the *queue*, not one
 * in flight, and `localConcurrency` is 2 — and a pair that both read the mark
 * and announced from it would say the same departures twice. Nothing else in
 * this file can: every other announcement is fed by the `RETURNING` of the
 * statement that moved the row, so the loser of a race finds nothing to say.
 * These rows were closed by an *earlier* transaction and there is no such
 * statement to lean on, so the read takes the row lock — `for update` — and
 * holds it until the mark is cleared at the end of this one. The second
 * transaction blocks there, and under READ COMMITTED re-checks its predicate
 * against the version the winner committed: the mark is null and it announces
 * nothing.
 */
async function announceClearing(tx: TenantTx, segmentId: string): Promise<number> {
  const [row] = (
    await tx.execute<{ name: string; at: Date | string }>(sql`
      select s.name, s.announce_left_at as at from ${segments} s
      where s.id = ${segmentId}::uuid and s.announce_left_at is not null
      for update
    `)
  ).rows;
  if (row === undefined || row.at === null || row.at === undefined) return 0;
  // `tx.execute` is the driver's own answer rather than drizzle's, so a
  // `timestamptz` arrives as whatever the pool's parser makes of it.
  const at = row.at instanceof Date ? row.at : new Date(row.at);
  const [clearing] = (await tx.execute<{ version: number | null }>(clearingVersion(segmentId, at)))
    .rows;
  let announced = 0;
  if (clearing) {
    // Read the departures once. A query per batch reads and sorts all those
    // still left, so its cost grows with the square of a large segment.
    await tx.execute(sql`declare cleared_departures no scroll cursor for
      select id, member_id from ${segmentMemberships}
      where segment_id = ${segmentId}::uuid
        and left_at = ${at}::timestamptz
        and kind = 'filter'
        and ${clearedSql(clearing.version)}`);
    for (;;) {
      const page = (
        await tx.execute<{ id: string; member_id: string }>(
          sql`fetch forward ${sql.raw(String(ANNOUNCE_CHUNK))} from cleared_departures`,
        )
      ).rows;
      if (page.length === 0) break;
      announced += await recordClearingDepartures(
        tx,
        { id: segmentId, name: row.name },
        page.map((r) => ({ id: r.id, memberId: r.member_id })),
        at,
      );
      if (page.length < ANNOUNCE_CHUNK) break;
    }
    await tx.execute(sql`close cleared_departures`);
  }
  await tx.update(segments).set({ announceLeftAt: null }).where(eq(segments.id, segmentId));
  return announced;
}

/** The next bounded range includes leavers as well as matches. */
async function refreshPage(
  tx: TenantTx,
  live: LiveSegment,
  after: string | null,
  now: Date,
  by: string,
) {
  const rows = (
    await tx.execute<{ id: string }>(sql`
    select m.id from ${members} m
    where (${after}::uuid is null or m.id > ${after}::uuid)
    order by m.id limit ${REFRESH_CHUNK + 1}
  `)
  ).rows;
  const page = rows.slice(0, REFRESH_CHUNK);
  const ids = page.map((r) => r.id);
  const carried = carriedIn(await carriedMoves(tx, ids, [live.id]), live.id);
  const moved =
    page.length === 0 ? { entered: [], left: [] } : await diff(tx, live, ids, now, by, carried);
  return {
    ...moved,
    carried,
    next: rows.length > REFRESH_CHUNK ? page.at(-1)?.id : undefined,
    scanned: page.length,
  };
}

/**
 * One committed page for the worker. The cursor lives with the segment rather
 * than in a job payload: retries and duplicate deliveries resume committed work.
 * Every invalidation resets it under the same graph/segment locks as the diff.
 */
export async function refreshSegmentPage(tx: TenantTx, segmentId: string) {
  const broken: string[] = [];
  const [live] = await liveSegments(tx, [segmentId], broken);
  // The filter stopped compiling after this walk was asked for. No retry can
  // finish it, and unmarked it would be first in every sweep.
  if (broken.length > 0) {
    await announceClearing(tx, segmentId);
    await markBroken(tx, broken);
    return { complete: true, pagesDone: 0 };
  }
  if (!live) {
    const result = await refreshSegment(tx, segmentId, { by: 'segment.refresh' });
    return { complete: true, memberCount: result.memberCount, pagesDone: 0 };
  }
  const [state] = await tx
    .select({
      after: segments.refreshCursor,
      pagesDone: segments.refreshPagesDone,
      queuedAt: segments.refreshQueuedAt,
      evaluatedAt: segments.evaluatedAt,
    })
    .from(segments)
    .where(eq(segments.id, segmentId));
  const now = await clockNow(tx);
  // A duplicate continuation after completion must not start another walk.
  // Invalidations queue a walk even if the last page completed this hour.
  if (
    state?.evaluatedAt &&
    !state.queuedAt &&
    state.evaluatedAt >= hourlySweepCutoff(now, SEGMENT_SWEEP_MINUTE)
  ) {
    // Paying a clearing alone must not start a walk invisible to the sweeper.
    if (live.pendingClearing) await announceClearing(tx, segmentId);
    return { complete: true, pagesDone: state.pagesDone };
  }
  await announceClearing(tx, segmentId);
  // Earlier pages must belong to this sweep window. After an outage (or a
  // walk crossing the hourly tick), revisit them before certifying the whole
  // segment as current. An old backlog with no page starts a new epoch too.
  const currentWindow =
    state?.queuedAt != null && state.queuedAt >= hourlySweepCutoff(now, SEGMENT_SWEEP_MINUTE);
  const after = currentWindow ? (state?.after ?? null) : null;
  const page = await refreshPage(tx, live, after, now, 'segment.refresh');
  await announce(
    tx,
    new Map([[live.id, live.name]]),
    page.entered.map((memberId) => ({ segmentId, memberId })),
    page.left.map((memberId) => ({ segmentId, memberId })),
    now,
  );
  const pagesDone = (after ? (state?.pagesDone ?? 0) : 0) + (page.scanned > 0 ? 1 : 0);
  await tx
    .update(segments)
    .set({
      // Keep the previous whole walk during an hourly refresh. Edits
      // already cleared it. Readers hide it until the queue clears.
      refreshCursor: page.next ?? null,
      refreshPagesDone: pagesDone,
      refreshQueuedAt: currentWindow ? state.queuedAt : now,
    })
    .where(eq(segments.id, segmentId));
  if (page.next === undefined) {
    return { complete: true, pagesDone, memberCount: await stamp(tx, segmentId, now) };
  }
  return { complete: false, pagesDone };
}

/**
 * The whole segment, walked in ranges of member id.
 *
 * `ORDER BY id LIMIT n` with `id > $last` rather than `OFFSET`: an offset scan
 * re-reads and discards everything before it, so a segment over a large
 * community gets quadratically slower the further through it gets, and a member
 * inserted mid-walk shifts every later page by one. A keyset walk over the
 * primary key does neither.
 *
 * Runs the same `diff` the incremental path runs, which is the point — a
 * refresh must not be able to disagree with an evaluation about who is in the
 * segment, and the only way to guarantee that is for there to be one statement.
 * Running it twice in a row moves nobody the second time.
 */
export async function refreshSegment(
  tx: TenantTx,
  segmentId: string,
  options: EvaluateSegmentsOptions = {},
): Promise<RefreshSegmentResult> {
  const [live] = await liveSegments(tx, [segmentId]);
  const now = options.now ?? (await clockNow(tx));
  const by = options.by ?? 'refresh';
  /*
   * Anything a previous clearing left owed, first — this is the call that owes
   * it. A `PATCH` that clears a filter twice inside one sweep window pays for
   * the older set inline, which is the one case the bound does not cover and is
   * not worth a second mark to avoid.
   */
  const announced = await announceClearing(tx, segmentId);
  if (live === undefined) {
    /*
     * Either there is no such segment, or it has no filter. The two are
     * different answers and the caller gets to tell them apart: a segment that
     * is not here at all is an error, and one with no filter has no arrivals.
     */
    const [row] = await tx
      .select({
        id: segments.id,
        name: segments.name,
        definitionVersion: segments.definitionVersion,
      })
      .from(segments)
      .where(and(eq(segments.id, segmentId), isNull(segments.deletedAt)))
      .limit(1);
    if (row === undefined) throw new SegmentNotFoundError(segmentId);
    /*
     * A segment can lose its filter through `--clear-filter` or a PATCH with
     * `definition: {}`. The exit half of the diff must still run: otherwise
     * the segment would retain everyone its removed filter matched, because
     * nothing else walks a segment with no filter.
     *
     * Only `kind = 'filter'`, exactly as `diff` does: an explicit add is a
     * person's decision and clearing a filter is not a decision about them.
     */
    await tx.execute(sql`update ${segmentMemberships} set kind = 'explicit'
      where segment_id = ${segmentId}::uuid and left_at is null and kind = 'both'`);
    const leftReason = JSON.stringify({ by, definition_version: row.definitionVersion });
    /*
     * How many there are decides who says so.
     *
     * The close is one statement whatever the size and stays here. The
     * *announcement* is one `segment.member_left` plus one `member.updated` per
     * person — a hundred thousand rows on a fifty-thousand-member segment, in
     * the transaction that served the `PATCH`, plus a profile read per five
     * hundred of them. So above the bound the rows close, `announce_left_at`
     * records when, and `segment.refresh` announces them in batches: the same
     * shape every other hook takes at `INLINE_MEMBER_LIMIT`, with the durable
     * mark on the segment rather than on a queue.
     */
    const inline = options.announceInline ?? INLINE_MEMBER_LIMIT;
    const [open] = (
      await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from ${segmentMemberships} sm
        where sm.segment_id = ${segmentId}::uuid and sm.left_at is null and sm.kind = 'filter'
      `)
    ).rows;
    if ((open?.n ?? 0) > inline) {
      await tx.execute(sql`
        update ${segmentMemberships} sm
        set left_at = ${now}::timestamptz, left_reason = ${leftReason}::jsonb
        where sm.segment_id = ${segmentId}::uuid
          and sm.left_at is null
          and sm.kind = 'filter'
      `);
      await recordMembershipDetails(
        tx,
        segmentId,
        [],
        by,
        'filter',
        undefined,
        undefined,
        sql`
        select id, member_id, 'left'::text, null::jsonb from ${segmentMemberships}
        where segment_id = ${segmentId}::uuid and left_at = ${now}::timestamptz
          and kind = 'filter' and left_size_after is null
      `,
      );
      await tx.update(segments).set({ announceLeftAt: now }).where(eq(segments.id, segmentId));
      await options.enqueueRefresh?.(segmentId);
      const count = await stamp(tx, segmentId, now);
      return {
        segmentId,
        entered: [],
        left: [],
        segments: 0,
        // The evaluation is complete; what is deferred is saying so.
        deferred: [segmentId],
        memberCount: count,
        evaluatedAt: now.toISOString(),
        announced,
      };
    }
    const departed = (
      await tx.execute<{ id: string; member_id: string }>(sql`
        update ${segmentMemberships} sm
        set left_at = ${now}::timestamptz,
            left_reason = ${leftReason}::jsonb
        where sm.segment_id = ${segmentId}::uuid
          and sm.left_at is null
          and sm.kind = 'filter'
        returning sm.id, sm.member_id
      `)
    ).rows;
    await recordMembershipDetails(
      tx,
      segmentId,
      departed.map((m) => ({ ...m, direction: 'left' })),
      by,
      'filter',
    );
    const left = departed.map((r) => ({ segmentId, memberId: r.member_id }));
    await announce(tx, new Map([[segmentId, row.name]]), [], left, now);
    const count = await stamp(tx, segmentId, now);
    return {
      segmentId,
      entered: [],
      left,
      segments: 0,
      deferred: [],
      memberCount: count,
      evaluatedAt: now.toISOString(),
      announced,
    };
  }

  const result: RefreshSegmentResult = {
    segmentId,
    entered: [],
    left: [],
    segments: 1,
    deferred: [],
    memberCount: 0,
    evaluatedAt: now.toISOString(),
    announced,
  };
  const carried = new Set<string>();
  let after: string | null = null;
  let pagesDone = 0;
  for (;;) {
    const moved = await refreshPage(tx, live, after, now, by);
    for (const id of moved.entered) if (id in moved.carried.entering) carried.add(id);
    for (const id of moved.left) if (moved.carried.leaving.has(id)) carried.add(id);
    for (const memberId of moved.entered) result.entered.push({ segmentId, memberId });
    for (const memberId of moved.left) result.left.push({ segmentId, memberId });
    if (moved.scanned > 0) pagesDone++;
    if (moved.next === undefined) break;
    after = moved.next;
  }
  await tx.update(segments).set({ refreshPagesDone: pagesDone }).where(eq(segments.id, segmentId));
  await announce(tx, new Map([[live.id, live.name]]), result.entered, result.left, now);
  // Subscribers see both ends. Only the person asking for a count omits moves.
  if (carried.size) {
    result.entered = result.entered.filter((t) => !carried.has(t.memberId));
    result.left = result.left.filter((t) => !carried.has(t.memberId));
  }
  result.memberCount = await stamp(tx, segmentId, now);
  return result;
}

/**
 * Materialise a segment whose definition has just been written.
 *
 * A segment nobody has walked has a membership of nobody, and every surface
 * that reads one says so: `segmentStatus`'s count, the chips on a member page,
 * `/api/v2`'s grouped counts. Waiting for the hourly sweep would give a wrong
 * answer to the first question anybody asks after saving a filter.
 *
 * So the transaction that saves a definition walks it, under the same bound
 * every other hook uses: a community small enough to re-check inline is walked
 * here, and a larger one is left with `evaluated_at` null for `segment.refresh`
 * to walk in ranges. The honesty is in `evaluated_at` — absent means "not
 * walked yet", which a caller can see and a count of zero could not tell them.
 *
 * Returns `null` when it deferred.
 */
export async function materialiseSegment(
  tx: TenantTx,
  segmentId: string,
  options: EvaluateSegmentsOptions = {},
): Promise<RefreshSegmentResult | null> {
  /*
   * The community is only counted when there is a filter to walk it with. A
   * definition with no filter — a new explicit-only segment, or one somebody
   * has just cleared — has no arrivals to look for and its departures are one
   * UPDATE over the segment's own rows, which costs the same on a community of
   * fifty thousand as on one of five. Deferring a cleared filter would leave
   * its memberships open, because the sweep has no filter to walk.
   */
  const [live] = await liveSegments(tx, [segmentId]);
  if (live !== undefined) {
    const [row] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${members}`))
      .rows;
    if ((row?.n ?? 0) > INLINE_MEMBER_LIMIT) {
      await defer(tx, [live], options);
      return null;
    }
  }
  return refreshSegment(tx, segmentId, options);
}

/**
 * How many of a walk's arrivals and departures are the community.
 *
 * Membership is materialised for everybody the filter matches, staff included,
 * because `contact.is_team` is a filter field and a routing rule may opt into
 * the team (`not_team: false`); so the walk's own lists, and the events it
 * records, carry them. What a person is *told* moved is a headline count, and
 * every headline count leaves the team out (ADR 0036): the same predicate
 * `segmentMembershipCounts` and `segmentHistory` use, asked of each member's
 * standing now, so a refresh's "left: N" agrees with the Movement list and the
 * chips beside it.
 */
export async function communityMoveCounts(
  tx: TenantTx,
  walked: Pick<EvaluateSegmentsResult, 'entered' | 'left'>,
): Promise<{ entered: number; left: number }> {
  const ids = [...new Set([...walked.entered, ...walked.left].map((t) => t.memberId))];
  if (ids.length === 0) return { entered: 0, left: 0 };
  const settings = await getWorkspaceSettings(tx);
  const outside = new Set<string>();
  for (const slice of chunk(ids, REFRESH_CHUNK)) {
    const rows = (
      await tx.execute<{ id: string }>(sql`
        select v.id from unnest(${sql.param(slice)}::uuid[]) as v(id)
        where ${isOutsideCommunitySetSql(settings, sql`v.id`)}
      `)
    ).rows;
    for (const r of rows) outside.add(r.id);
  }
  const count = (list: readonly SegmentTransition[]) =>
    list.reduce((n, t) => (outside.has(t.memberId) ? n : n + 1), 0);
  return { entered: count(walked.entered), left: count(walked.left) };
}

/**
 * `evaluated_at`, and the open rows counted back for the caller.
 *
 * The count is returned, not stored: explicit adds, merges and erasures can
 * move memberships between evaluations. Counting open rows takes one index
 * scan and gives every surface the current answer.
 */
async function stamp(tx: TenantTx, segmentId: string, now: Date): Promise<number> {
  const [row] = (
    await tx.execute<{ n: number }>(sql`
      update ${segments} s
      set evaluated_at = ${now}::timestamptz,
          refresh_queued_at = null, refresh_cursor = null,
          updated_at = ${now}::timestamptz
      where s.id = ${segmentId}::uuid
      returning (
        select count(*)::int from ${segmentMemberships} sm
        where sm.segment_id = s.id and sm.left_at is null
          and not ${isOutsideCommunitySetSql(await getWorkspaceSettings(tx), sql`sm.member_id`)}
      ) as n
    `)
  ).rows;
  return row?.n ?? 0;
}

/**
 * Filter segments whose materialised membership may have gone stale on its own.
 *
 * The case nothing else covers: a filter with a relative-time condition
 * ("active in the last 30 days") stops matching somebody without a single row
 * in the database changing, so no hook fires and the membership quietly becomes
 * a lie. There is nothing to react to, so the answer is a clock.
 *
 * It does not ask the compiler which filters are relative, and deliberately:
 * that would be a second export from `segment-filter.ts` and a second thing to
 * keep true. Re-evaluating every filter segment not walked since the latest
 * scheduled tick is correct for the relative ones and merely wasteful for the rest
 * — and a segment nobody has touched is one full member scan an hour, which is
 * the cheapest query in this file.
 *
 * Queued walks and definitions without a completed walk are due immediately.
 */
export async function staleSegments(
  tx: TenantTx,
  options: { olderThan?: Date; limit?: number } = {},
): Promise<string[]> {
  const cutoff = options.olderThan ?? (await segmentStaleCutoff(tx));
  return dueSegments(tx, cutoff, options.limit ?? 500);
}

async function dueSegments(
  tx: TenantTx,
  cutoff: Date | null,
  limit: number | null,
  segmentId?: string,
): Promise<string[]> {
  const rows = (
    await tx.execute<{ id: string }>(sql`
      select s.id from ${segments} s
      where s.deleted_at is null
        ${segmentId === undefined ? sql`` : sql`and s.id = ${segmentId}::uuid`}
        and (
          ((s.definition <> '{}'::jsonb or exists (select 1 from jsonb_array_elements(s.statuses) st where st ? 'filter'))
            and (s.refresh_queued_at is not null or s.evaluated_at is null or s.evaluated_at < ${cutoff}::timestamptz))
          -- A clearing whose departures are closed and unannounced. It has no
          -- filter and no walk to do, so the clause above cannot see it, and
          -- what it needs is exactly what segment.refresh does first.
          or s.announce_left_at is not null
        )
      -- Closed memberships already owe events; pay those before starting new walks.
      order by (s.announce_left_at is null), s.evaluated_at asc nulls first, s.id
      limit ${limit}
    `)
  ).rows;
  return rows.map((r) => r.id);
}

/**
 * Segments a write in this workspace has deferred and nobody has walked since:
 * a queued walk, a definition without a completed walk, or a clearing
 * whose departures are still owed. Not the ones that are
 * merely due the next hourly tick.
 *
 * What a served write reads *after it commits*, so the process holding a queue
 * handle can send `segment.refresh` for them at once instead of leaving them
 * at "Refreshing…" until the sweep. Read after the commit, not inside it: a
 * job sent from inside the transaction could start before the row it walks is
 * visible. The mark stays the durable half; this is only what makes it prompt.
 */
export async function deferredSegments(tx: TenantTx, segmentId?: string): Promise<string[]> {
  // A save only needs its own id. A team change invalidates the whole set:
  // send all its ids (enqueueBatch chunks them), without the hourly sweep cap.
  // A null cutoff admits no timed evaluations, only explicit deferrals.
  return dueSegments(tx, null, segmentId === undefined ? null : 1, segmentId);
}

/**
 * The workspaces that have a segment due a re-evaluation, across every tenant.
 *
 * UUID-ordered enumeration for callers using an id keyset. The hosted runtime
 * uses `prioritizedSegmentWorkspaces` below to avoid restarting at the same
 * tenant each hour. Both reads run outside `db.tenant()` through
 * `ocmgr_sweeper` (migration 0049), whose SELECT
 * on `segments` is four columns wide — `workspace_id`, `id`, `evaluated_at`,
 * `deleted_at` — and deliberately does not include `definition`: a saved filter
 * names a customer's tags, their custom fields and sometimes an email domain,
 * and none of that belongs in a read that spans workspaces.
 *
 * So this answers *which workspaces*, and nothing finer. Which of a workspace's
 * segments are actually due — `staleSegments`, whose `definition <> '{}'` needs
 * the column this role cannot read — is asked inside an ordinary tenant
 * transaction afterwards, exactly as `events.sweep` publishes from inside one.
 *
 * The two halves must agree about what counts as work, including pending
 * announcements. A clearing above the inline bound closes its rows and stamps
 * `evaluated_at`: the evaluation happened, but announcements are still owed.
 * Without checking `announce_left_at`, the workspace would look freshly swept
 * and its departures would wait for something else to go stale. Migration
 * 0054 grants that column without exposing anything about a customer's filter.
 */
export async function workspacesWithStaleSegments(
  tx: Tx,
  options: { olderThan?: Date; limit?: number; after?: string } = {},
): Promise<string[]> {
  const cutoff = options.olderThan ?? (await segmentStaleCutoff(tx));
  const limit = options.limit ?? 500;
  const parts = [
    sql`s.deleted_at is null`,
    sql`(s.evaluated_at is null
      or s.evaluated_at < ${cutoff}::timestamptz
      or s.announce_left_at is not null)`,
  ];
  // A keyset, so the caller can ask for the next page rather than for a bigger
  // one: a window of workspaces is a window, and whoever sorts behind it is
  // never swept at all. See `segmentRuntime`.
  if (options.after !== undefined) parts.push(sql`s.workspace_id > ${options.after}::uuid`);
  const rows = (
    await tx.execute<{ workspace_id: string }>(sql`
      select distinct s.workspace_id from ${segments} s
      where ${sql.join(parts, sql` and `)}
      order by s.workspace_id
      limit ${limit}
    `)
  ).rows;
  return rows.map((r) => r.workspace_id);
}

/** Scheduling metadata only; the sweeper cannot read a segment's definition. */
export interface StaleSegmentWorkspace {
  workspaceId: string;
  pending: boolean;
  /** Oldest pending clearing, or evaluation; null means never evaluated. */
  oldest: string | null;
}

/**
 * Hosted sweep order: owed announcements first, then the oldest outstanding work.
 * Refreshed workspaces move back behind older work even when the next hourly
 * sweep already considers them due again. UUID is only the final tie-breaker.
 *
 * Carry the complete priority key between pages, not just the workspace id or an
 * offset: settling filterless rows can remove or move an earlier workspace.
 * The cursor is local to a sweep; persisted timestamps provide fairness between
 * sweeps and after process restarts without adding a queue or state table.
 */
export async function prioritizedSegmentWorkspaces(
  tx: Tx,
  options: { olderThan?: Date; limit?: number; after?: StaleSegmentWorkspace } = {},
): Promise<StaleSegmentWorkspace[]> {
  const cutoff = options.olderThan ?? (await segmentStaleCutoff(tx));
  const after = options.after;
  const laterAge =
    after === undefined
      ? sql`true`
      : after.oldest === null
        ? sql`(w.oldest is not null or (w.oldest is null and w.workspace_id > ${after.workspaceId}::uuid))`
        : sql`(w.oldest > ${after.oldest}::timestamptz
        or (w.oldest = ${after.oldest}::timestamptz and w.workspace_id > ${after.workspaceId}::uuid))`;
  const cursor =
    after === undefined
      ? sql`true`
      : sql`(w.pending < ${after.pending}::boolean
        or (w.pending = ${after.pending}::boolean and ${laterAge}))`;
  const rows = (
    await tx.execute<{ workspace_id: string; pending: boolean; oldest: string | null }>(sql`
    with workspaces as (
      select s.workspace_id,
        bool_or(s.announce_left_at is not null) as pending,
        case when bool_or(s.announce_left_at is not null) then min(s.announce_left_at)
          when bool_or(s.evaluated_at is null) then null
          else min(s.evaluated_at) end as oldest
      from ${segments} s
      where s.deleted_at is null and (s.evaluated_at is null
        or s.evaluated_at < ${cutoff}::timestamptz or s.announce_left_at is not null)
      group by s.workspace_id
    )
    select w.workspace_id, w.pending, w.oldest::text as oldest from workspaces w
    where ${cursor}
    order by w.pending desc, w.oldest asc nulls first, w.workspace_id
    limit ${options.limit ?? 500}
  `)
  ).rows;
  return rows.map((row) => ({
    workspaceId: row.workspace_id,
    pending: row.pending,
    oldest: row.oldest,
  }));
}

/**
 * Stamp the segments this workspace has that are stale and can never be due.
 *
 * The counterpart to the column the sweeper cannot read. An explicit-only
 * segment — `definition = '{}'`, which is what `segments create` with no filter
 * and `--clear-filter` both leave behind — has no community to walk, so
 * `staleSegments` never returns it; but `evaluated_at` still ages, and to the
 * cross-tenant read it is indistinguishable for ever from a segment nobody has
 * walked this hour. A workspace holding one would sit in every window the sweep
 * ever opens, ahead of workspaces with real work in them.
 *
 * So the tenant half, which *can* see `definition`, says the true thing: an
 * evaluation whose whole content is "there is no filter" has just happened.
 * `refreshSegment` stamps such a segment for the same reason and by the same
 * rule — this is that call without the round trips, for a whole workspace at
 * once. Returns how many it settled.
 */
export async function settleFilterlessSegments(
  tx: TenantTx,
  options: { olderThan?: Date; now?: Date } = {},
): Promise<number> {
  await lockSegmentRows(tx);
  const now = options.now ?? (await databaseNow(tx));
  const cutoff = options.olderThan ?? hourlySweepCutoff(now, SEGMENT_SWEEP_MINUTE);
  const result = await tx.execute(sql`
    update ${segments} s
    set evaluated_at = ${now}::timestamptz, refresh_queued_at = null,
        refresh_cursor = null, refresh_pages_done = 0
    where s.deleted_at is null
      and s.definition = '{}'::jsonb
      and not exists (select 1 from jsonb_array_elements(s.statuses) st where st ? 'filter')
      -- Not one that still owes an announcement: settling it would be this
      -- half of the sweep telling the other half there is nothing to do.
      and s.announce_left_at is null
      and (s.evaluated_at is null or s.evaluated_at < ${cutoff}::timestamptz)
  `);
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Explicit membership, mirrored
// ---------------------------------------------------------------------------

/**
 * Open or close the `explicit` rows that mirror `segment_members`.
 *
 * `segment_members` stays the source of truth for who was added by hand — it is
 * what `POST /community/v1/segments/{id}` writes and what a merge carries over
 * — and this is the same fact in the shape that can answer "since when". They
 * are written together, in one transaction, by `addToSegment` and
 * `removeFromSegment`; nothing else may write a row of kind `explicit`.
 */
export async function openExplicitMemberships(
  tx: TenantTx,
  segmentId: string,
  memberIds: readonly string[],
  now: Date,
  by = 'explicit',
  mode: 'exclusive' | 'held' = 'exclusive',
  definition?: SegmentDefinition,
): Promise<void> {
  if (memberIds.length === 0) return;
  // A shared graph fence stabilises definitions; the caller's member locks
  // exclude overlapping merge/evaluation writers. The public add path takes
  // exclusive. Do not reread every definition for each mirror operation.
  // Both callers have already applied the erasure guard under this fence
  // (`addToSegment` refuses, `applyLabelAssertions` drops), so it is not read a
  // second time here; a new caller must do the same before calling.
  if (mode === 'held') await requireGraphFence(tx, 'segment.open');
  else await lockWorkspace(tx, 'exclusive', 'segment.open');
  for (const slice of chunk([...new Set(memberIds)], REFRESH_CHUNK)) {
    if (slice.length === 0) continue;
    // Adding a second reason retains the membership's entry and status. Found by
    // key in one object: these rows are newer than their statistics, so a planner
    // expects one of them, and joins or looks them up by reading them all each time.
    const added = schema.segmentMembers;
    await tx.execute(sql`
      with held as materialized (
        select jsonb_object_agg(f.member_id, to_jsonb(f)) as by_member from ${segmentMemberships} f
        where f.segment_id = ${segmentId}::uuid and f.left_at is null
          and f.member_id = any(${sql.param(slice)}::uuid[])
      )
      update ${added} set (status, set_by_type, set_by_id, snoozed_until, follow_up) = (
        select f.status, f.set_by_type, f.set_by_id, f.snoozed_until, f.follow_up
        from jsonb_populate_record(null::${segmentMemberships},
          (select by_member from held)->${added.memberId}::text) f)
      where ${added.segmentId} = ${segmentId}::uuid and ${inSet(added.memberId, slice, 'uuid')}
        and ${added.setByType} is null and (select by_member from held) ? ${added.memberId}::text
    `);
    await tx.execute(sql`
      update ${segmentMemberships} set kind = 'both'
      where segment_id = ${segmentId}::uuid and left_at is null and kind = 'filter'
        and ${inSet(segmentMemberships.memberId, slice, 'uuid')}
    `);
    const moves = carriedIn(await carriedMoves(tx, slice, [segmentId]), segmentId);
    // A pending transfer is only a prediction. If this add is the
    // only reason for entry, it must count even before the rebuild.
    if ((by === 'segment.added' || by === 'ingest.labels') && Object.keys(moves.entering).length) {
      let predicate: SQL | null = null;
      try {
        predicate = await segmentPredicate(tx, definition, undefined, { fewMembers: true });
      } catch (error) {
        if (!(error instanceof SegmentFilterError)) throw error;
      }
      const matches =
        predicate &&
        (
          await tx.execute<{ id: string }>(sql`
        select m.id from members m left join member_profiles p on p.member_id = m.id
        where m.id = any(${sql.param(Object.keys(moves.entering))}::uuid[]) and ${predicate}
      `)
        ).rows;
      const retained = new Set(matches?.map(({ id }) => id));
      for (const id of Object.keys(moves.entering))
        if (!retained.has(id)) delete moves.entering[id];
    }
    const opened = await tx
      .insert(segmentMemberships)
      .values(
        slice.map((memberId) => ({
          segmentId,
          memberId,
          kind: 'explicit',
          enteredAt: now,
          enteredReason: { by, ...moves.entering[memberId] },
        })),
      )
      .onConflictDoNothing()
      .returning({ id: segmentMemberships.id, member_id: segmentMemberships.memberId });
    await finishMoves(tx, moves, slice, opened);
    await recordMembershipDetails(
      tx,
      segmentId,
      opened.map((m) => ({
        ...m,
        direction: 'entered',
        carried: carriedBy(moves, { ...m, direction: 'entered' }),
      })),
      by,
      'explicit',
    );
    if (by === 'segment.added') {
      const segment = await tx
        .select({ name: segments.name })
        .from(segments)
        .where(eq(segments.id, segmentId));
      await announce(
        tx,
        new Map([[segmentId, segment[0]?.name ?? '']]),
        opened.map((m) => ({ segmentId, memberId: m.member_id })),
        [],
        now,
        undefined,
        'explicit',
      );
    }
  }
}

/** Close the open rows for these members in this segment, whatever opened them. */
export async function closeMemberships(
  tx: TenantTx,
  segmentId: string,
  memberIds: readonly string[],
  now: Date,
  by = 'removed',
): Promise<void> {
  if (memberIds.length === 0) return;
  await lockWorkspace(tx, 'exclusive', 'segment.close');
  for (const slice of chunk([...new Set(memberIds)], REFRESH_CHUNK)) {
    if (slice.length === 0) continue;
    const closed = await tx
      .update(segmentMemberships)
      .set({
        leftAt: now,
        leftReason: { by },
        pendingFor: null,
      })
      .where(
        and(
          eq(segmentMemberships.segmentId, segmentId),
          isNull(segmentMemberships.leftAt),
          inArray(segmentMemberships.memberId, slice),
        ),
      )
      .returning({
        id: segmentMemberships.id,
        member_id: segmentMemberships.memberId,
      });
    // A dirty miss after this removal must not preserve a predecessor
    // from before the departure. Retained filter matches never closed.
    const departed = closed.map((r) => r.member_id);
    if (departed.length)
      await tx.execute(sql`update segment_memberships set pending_for = null
        where segment_id = ${segmentId}::uuid and pending_for = any(${sql.param(departed)}::uuid[])`);
    await recordMembershipDetails(
      tx,
      segmentId,
      closed.map(({ id, member_id }) => ({ id, member_id, direction: 'left' })),
      by,
      'explicit',
    );
    const segment = await tx
      .select({ name: segments.name })
      .from(segments)
      .where(eq(segments.id, segmentId));
    await announce(
      tx,
      new Map([[segmentId, segment[0]?.name ?? '']]),
      [],
      closed.map((m) => ({ segmentId, memberId: m.member_id })),
      now,
      undefined,
      'explicit',
    );
  }
}

// ---------------------------------------------------------------------------
// Reading it back
// ---------------------------------------------------------------------------

export interface MemberSegmentView {
  id: string;
  name: string;
  kind: string;
  enteredAt: string;
  status?: string;
}

/** The segments a set of members is in now, in one read. */
export async function segmentsForMembers(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, MemberSegmentView[]>> {
  const out = new Map<string, MemberSegmentView[]>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  for (const id of ids) out.set(id, []);
  for (const slice of chunk(ids)) {
    const rows = (
      await tx.execute<{
        member_id: string;
        id: string;
        name: string;
        kind: string;
        entered_at: Date | string;
        status: string | null;
      }>(sql`
        select sm.member_id, s.id, s.name, sm.kind, ${enteredSinceSql('sm')} as entered_at,
               case when explicit.member_id is not null then explicit.status else sm.status end as status
        from ${segmentMemberships} sm
        join ${segments} s on s.id = sm.segment_id
        left join ${schema.segmentMembers} explicit on explicit.segment_id = sm.segment_id and explicit.member_id = sm.member_id
        where sm.left_at is null
          and s.deleted_at is null
          and sm.member_id in (${idScope(slice)})
        order by lower(s.name), s.id
      `)
    ).rows;
    for (const r of rows) {
      out.get(r.member_id)?.push({
        id: r.id,
        name: r.name,
        kind: r.kind,
        enteredAt: new Date(r.entered_at).toISOString(),
        ...(r.status !== null ? { status: r.status } : {}),
      });
    }
  }
  return out;
}

export interface SegmentTransitionRow {
  memberId: string;
  kind: string;
  direction: 'entered' | 'left' | 'status';
  at: string;
  reason: Record<string, unknown> | null;
  change?: SegmentChange;
  sizeAfter?: number;
}

export interface SegmentHistoryOptions {
  since?: string;
  limit?: number;
  cursor?: string;
  direction?: SegmentTransitionRow['direction'];
  include?: readonly ('title' | 'organisation')[];
}

export interface SegmentHistoryResult {
  totals: { entered: number; left: number };
  segmentId: string;
  transitions: SegmentTransitionRow[];
  limit: number;
  nextCursor?: string;
}

/**
 * The keyset a history page resumes from: the whole sort key, not its first
 * column.
 *
 * A timestamp alone is not enough, and the reason is the way this table is
 * written rather than an edge case. One `refreshSegment` stamps every row it
 * opens with one `now`, so a segment materialised over a community of six
 * hundred has six hundred transitions at the same instant — and `at < cursor`
 * then skips every one of them that did not fit on the first page. The cursor
 * carries the member and the direction beside the instant, and the comparison
 * is the row comparison the ordering already implies.
 *
 * Opaque, and base64url JSON for the reason `encodeCursor` is: a caller that
 * depends on its contents would break if the encoding changes. A forged one
 * is `InvalidCursorError` — the caller's `USAGE`, not a 500 with a stack in it.
 */
interface HistoryCursor {
  id?: string;
  at: string;
  member: string;
  direction: 'entered' | 'left' | 'status';
}

function encodeHistoryCursor(c: HistoryCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeHistoryCursor(cursor: string | undefined): HistoryCursor | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as
      | Partial<HistoryCursor>
      | undefined;
    const { at, member, direction, id } = parsed ?? {};
    if (!validCursorTimestamp(at)) throw new Error('not a cursor');
    if (typeof member !== 'string' || !isWorkspaceId(member)) throw new Error('not a cursor');
    if (direction !== 'entered' && direction !== 'left' && direction !== 'status')
      throw new Error('not a cursor');
    if (id !== undefined && (typeof id !== 'string' || !isWorkspaceId(id)))
      throw new Error('not a cursor');
    return { at, member, direction, ...(id ? { id } : {}) };
  } catch {
    throw new InvalidCursorError(cursor);
  }
}

/**
 * A segment's arrivals and departures, newest first.
 *
 * One row becomes up to two transitions — somebody entered on Tuesday and left
 * on Friday — because that is what a reader is scrolling: a feed of things that
 * happened, not a table of rows that exist. The cursor is the whole sort key of
 * the last one returned, so paging is stable while the segment goes on moving
 * underneath it *and* through the ties a single refresh writes.
 */
export async function segmentHistory(
  tx: TenantTx,
  segmentId: string,
  options: SegmentHistoryOptions = {},
): Promise<SegmentHistoryResult> {
  const [row] = await tx
    .select({ id: segments.id })
    .from(segments)
    .where(and(eq(segments.id, segmentId), isNull(segments.deletedAt)))
    .limit(1);
  if (row === undefined) throw new SegmentNotFoundError(segmentId);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const after = decodeHistoryCursor(options.cursor);
  const since = options.since === undefined ? undefined : parseInstantBound('since', options.since);
  const parts = [sql`t.segment_id = ${segmentId}::uuid`];
  if (since !== undefined) parts.push(sql`t.at >= ${since}::timestamptz`);
  const settings = await getWorkspaceSettings(tx);
  const community = sql`not ${isOutsideCommunitySetSql(settings, sql`sm.member_id`)}`;
  /*
   * The list answers the question its totals do: the community, with the team
   * (and classified bots) left out, as every headline count means it. Asked of
   * the member's standing now, like the totals and `segmentMembershipCounts`,
   * so somebody who has since joined the team leaves the list and the counts
   * together rather than staying as a departure nobody can find in a chip.
   */
  parts.push(sql`not ${isOutsideCommunitySetSql(settings, sql`t.member_id`)}`);
  // Bound each endpoint independently before counting. A FILTER aggregate over
  // both timestamps reads the segment's entire retained history on every page.
  const [totals] = (
    await tx.execute<{ entered: number; left: number }>(sql`
    select (
      select count(*)::int from ${segmentMemberships} sm
      where sm.segment_id = ${segmentId}::uuid
        ${since === undefined ? sql`` : sql`and sm.entered_at >= ${since}::timestamptz`}
        and ${segmentMoveSql.entered('sm', sql`p.segment_id = ${segmentId}::uuid`, since)}
        and ${community}
    ) as entered, (
      select count(*)::int from ${segmentMemberships} sm
      where sm.segment_id = ${segmentId}::uuid and sm.left_at is not null
        ${since === undefined ? sql`` : sql`and sm.left_at >= ${since}::timestamptz`}
        and ${segmentMoveSql.left('sm')}
        and ${community}
    ) as left
  `)
  ).rows;
  if (options.direction !== undefined) parts.push(sql`t.direction = ${options.direction}`);
  if (after !== undefined) {
    // Every column descending, so the whole key is one row comparison rather
    // than the three-clause staircase a mixed ordering would need.
    parts.push(
      after.id
        ? sql`(t.at, t.member_id, t.direction, t.id) < (${after.at}::timestamptz, ${after.member}::uuid, ${after.direction}, ${after.id}::uuid)`
        : sql`(t.at, t.member_id, t.direction) < (${after.at}::timestamptz, ${after.member}::uuid, ${after.direction})`,
    );
  }
  const rows = (
    await tx.execute<{
      id: string;
      member_id: string;
      kind: string;
      direction: 'entered' | 'left' | 'status';
      at: Date | string;
      cursor_at: string;
      not_erased: boolean;
      reason: Record<string, unknown> | null;
      change: SegmentChange | null;
      size_after: number | null;
    }>(sql`
      with page as materialized (
        select t.*
        from (
          -- 0.10.0 kept two ids of its own in the reasons.
          select sm.id, sm.segment_id, sm.member_id, sm.kind, 'entered' as direction,
                 sm.entered_at as at, sm.entered_reason - 'follow_up' as reason, sm.change, sm.size_after
          from ${segmentMemberships} sm
          union all
          select sm.id, sm.segment_id, sm.member_id, sm.kind, 'left' as direction,
                 sm.left_at as at, case when sm.left_reason->>'by' = 'merged'
                   then sm.left_reason - 'follow_up_to' - 'definition_version'
                   else sm.left_reason - 'follow_up_to' end as reason, sm.left_change, sm.left_size_after
          from ${segmentMemberships} sm
          where sm.left_at is not null
          union all
          select ae.id, (ae.subjects->>'segmentId')::uuid, (ae.subjects->>'memberId')::uuid,
            coalesce(ae.after->>'reason', 'manual') as kind, 'status' as direction,
            ae.created_at as at, jsonb_build_object('by', coalesce(ae.after->>'reason','manual'), 'actorType', ae.actor_type, 'actorId', ae.actor_id, 'before', ae.before->'status', 'status', ae.after->'status', 'setByType', ae.after->>'setByType', 'snoozedUntil', ae.after->'snoozedUntil', 'beforeSnoozedUntil', ae.before->'snoozedUntil') as reason, null::jsonb as change, null::int as size_after
          from audit_events ae where ae.action = 'segment.member_status_changed'
            and ae.subjects->>'segmentId' = ${row.id}
        ) t
        where ${sql.join(parts, sql` and `)}
        order by t.at desc, t.member_id desc, t.direction desc, t.id desc
        limit ${limit + 1}
      ), imported as (
        -- A snapshot may span multiple writes with the same extraction time.
        -- Pair the recorded sizes with members in history order across the
        -- whole tie, even across pages. Preserve gaps (e.g. later team tags)
        -- and never supply a size to an unstamped legacy row.
        select sm.id, sm.entered_at, sm.size_after,
          row_number() over (partition by sm.entered_at order by sm.member_id desc, sm.id desc) as place
        from ${segmentMemberships} sm
        where sm.segment_id = ${segmentId}::uuid and sm.size_after is not null
          and sm.entered_reason->>'by' in ('migration.snapshot', 'ingest.labels')
          and sm.entered_at in (select at from page where direction = 'entered'
            and reason->>'by' in ('migration.snapshot', 'ingest.labels'))
          and ${community}
      ), sizes as materialized (
        -- One list for each time, read by position. Joining the members of a
        -- large import to its sizes can compare every one with every other.
        select entered_at, array_agg(size_after order by size_after desc) as of_place
        from imported group by entered_at
      )
      select t.id, t.member_id, t.kind, t.direction, t.at, ${instantKey(sql`t.at`)} as cursor_at, t.reason, t.change,
             coalesce(s.of_place[i.place], t.size_after) as size_after,
             ${memberNotErasedSql(sql`t.member_id`)} as not_erased
      from page t
      left join (select id, entered_at, place from imported where id in (select id from page)) i
        on i.id = t.id and t.direction = 'entered'
      left join sizes s on s.entered_at = i.entered_at
      order by t.at desc, t.member_id desc, t.direction desc, t.id desc
    `)
  ).rows;
  const page = rows.slice(0, limit);
  const result: SegmentHistoryResult = {
    totals: totals ?? { entered: 0, left: 0 },
    segmentId,
    limit,
    transitions: page.map((r) => ({
      memberId: r.member_id,
      kind: r.kind,
      direction: r.direction,
      at: preciseIsoTimestamp(r.cursor_at, new Date(r.at).toISOString()),
      reason: r.reason,
      // Erasure clears stored explanations; never recreate one from retained history.
      ...(!r.not_erased
        ? {}
        : r.change !== null
          ? { change: r.change }
          : r.direction === 'status'
            ? {
                change: {
                  summary:
                    // A snooze preserves the status's attribution. A system-set
                    // status therefore does not make a later snooze automatic.
                    r.reason?.before === r.reason?.status &&
                    r.reason?.beforeSnoozedUntil !== r.reason?.snoozedUntil
                      ? r.reason?.snoozedUntil
                        ? 'snoozed by hand'
                        : 'snooze cleared by hand'
                      : r.reason?.setByType === 'system'
                        ? 'status set automatically'
                        : 'status changed by hand',
                },
              }
            : r.direction === 'left' && r.reason?.by === 'promoted-to-explicit'
              ? { change: keptByHand }
              : r.kind === 'filter'
                ? {
                    change: {
                      summary:
                        r.direction === 'entered'
                          ? 'matched the filter'
                          : 'no longer matches the filter',
                    },
                  }
                : {}),
      ...(r.size_after === null ? {} : { sizeAfter: r.size_after }),
    })),
  };
  const last = page.at(-1);
  if (rows.length > limit && last !== undefined) {
    result.nextCursor = encodeHistoryCursor({
      id: last.id,
      // Date would round away microseconds and skip the rest of this millisecond.
      at: last.cursor_at,
      member: last.member_id,
      direction: last.direction,
    });
  }
  return result;
}

export interface SegmentMembershipCounts {
  teamExcluded: number;
  refresh: SegmentRefreshState;
  memberCount: number;
  /** The saved filter no longer compiles; its membership is not being kept. */
  broken?: true;
  evaluatedAt?: string;
  enteredLast7d: number;
  leftLast7d: number;
}

/**
 * Membership rows that record somebody moving, for the week's entered/left
 * counts.
 *
 * Legacy promotion pairs contain a filter row closed as `promoted-to-explicit`
 * and an explicit row opened at the same instant. Promotions update the reasons
 * on the same row; legacy pairs still need excluding: the person never left
 * and never arrived, so neither half is a move: the closed row is not a
 * departure, and the explicit row opened at the moment a promotion closed its
 * predecessor is not an arrival. Both rows stay in the history, where the
 * promotion is meant to be legible.
 *
 * Accounts moving between members are the same: a merge or its undoing closes
 * and opens rows for somebody who stayed where they were (`carriedSql`).
 */
export const segmentMoveSql = {
  // When the caller counts only recent arrivals, their matching promotion
  // predecessors must have left in that same range. Keep old closed history
  // out of the predecessor lookup as well.
  //
  // `predecessors` is a condition over `p.segment_id` naming the segments in
  // play. The lookup is one hashed set per evaluation rather than a probe per
  // arrival: on stale statistics that probe plans as a rescan of the whole
  // segment for every arrival.
  entered: (alias: string, predecessors: SQL, enteredSince?: Date | string | SQL): SQL => {
    const a = sql.raw(alias);
    return sql`not ${carriedSql.entered(alias)} and (${a}.segment_id, ${a}.member_id, ${a}.entered_at) not in (
      select p.segment_id, p.member_id, p.left_at from ${segmentMemberships} p
      where ${predecessors} and p.left_at is not null
        ${enteredSince === undefined ? sql`` : sql`and p.left_at >= ${enteredSince}::timestamptz`}
        and p.left_reason->>'by' = 'promoted-to-explicit')`;
  },
  left: (alias: string): SQL =>
    sql`coalesce(${sql.raw(alias)}.left_reason->>'by', '') <> 'promoted-to-explicit'
      and not ${carriedSql.left(alias)}`,
};

/** Seven days before `now`, or before the database's clock, which dates the moves. */
export const weekBefore = (now?: Date): SQL =>
  sql`(${now ? sql`${now}::timestamptz` : sql`statement_timestamp()`} - interval '168 hours')`;

/** The numbers `segmentStatus` puts beside a segment, from the materialised table. */
export async function segmentMembershipCounts(
  tx: TenantTx,
  segmentId: string,
  now?: Date,
): Promise<SegmentMembershipCounts> {
  const settings = await getWorkspaceSettings(tx);
  const community = sql`not ${isOutsideCommunitySetSql(settings, sql`sm.member_id`)}`;
  const since = weekBefore(now);
  const [row] = (
    await tx.execute<{
      member_count: number;
      team_excluded: number;
      evaluated_at: Date | string | null;
      refresh_queued_at: Date | string | null;
      refresh_pages_done: number;
      definition: object;
      statuses: { filter?: unknown }[] | null;
      entered_7d: number;
      left_7d: number;
    }>(sql`
      select
        (select count(*)::int from ${segmentMemberships} sm
          where sm.segment_id = ${segmentId}::uuid and ${community} and sm.left_at is null) as member_count,
        (select count(*)::int from ${segmentMemberships} sm
          where sm.segment_id = ${segmentId}::uuid and ${isTeamMemberSetSql(settings, sql`sm.member_id`)} and sm.left_at is null) as team_excluded,
        s.evaluated_at, s.refresh_queued_at, s.refresh_pages_done, s.definition, s.statuses,
        (select count(*)::int from ${segmentMemberships} sm
          where sm.segment_id = ${segmentId}::uuid and ${community}
            and sm.entered_at >= ${since}::timestamptz and ${segmentMoveSql.entered('sm', sql`p.segment_id = ${segmentId}::uuid`, since)}) as entered_7d,
        (select count(*)::int from ${segmentMemberships} sm
          where sm.segment_id = ${segmentId}::uuid and ${community}
            and sm.left_at >= ${since}::timestamptz and ${segmentMoveSql.left('sm')}) as left_7d
      from ${segments} s where s.id = ${segmentId}::uuid
    `)
  ).rows;
  const broken = isBrokenFilterAt(row?.evaluated_at);
  return {
    refresh: segmentRefreshState(row ?? { definition: {}, statuses: null }),
    memberCount: row?.member_count ?? 0,
    teamExcluded: row?.team_excluded ?? 0,
    ...(broken ? { broken: true } : {}),
    ...(row?.evaluated_at != null && row.refresh_queued_at == null && !broken
      ? { evaluatedAt: new Date(row.evaluated_at).toISOString() }
      : {}),
    enteredLast7d: row?.entered_7d ?? 0,
    leftLast7d: row?.left_7d ?? 0,
  };
}
