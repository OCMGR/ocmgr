import { createHash } from 'node:crypto';
import {
  type ErasureScope,
  isWorkspaceId,
  schema,
  type TenantTx,
  withFreshPlan,
  withPlanRecovery,
} from '@ocmgr/db';
import { isMemberWarehouse, type SinkSubjectKind } from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { staffOnlyOrganisationIds } from '../organisation-community.js';
import { getWorkspaceSettings, type WorkspaceSettingsView } from '../team-state.js';
import {
  activityRefreshes,
  advanceWindow,
  memberActivityMapping,
  type WindowCrossing,
  windowPage,
} from './activity-refresh.js';
import { enqueueAnalyticsEvent } from './analytics-selection.js';
import {
  organisationSinkPredicate,
  organisationSinkSelects,
  sinkFilterBroken,
  sinkPredicate,
  sinkSelects,
} from './configuration.js';
import { possibleSinkCopy, warehouseMergeOwed } from './copy-evidence.js';
import { sinkHasCopy } from './delivery.js';
import { readWithReceiptProbePlan, underestimatedHistory } from './history-plan.js';
import { memberCopyIds, rewriteOtherCopy } from './member-copies.js';
import { organisationCopyIsLive } from './organisation-cleanup.js';
import {
  type EnqueuedSinkDelivery,
  insertSinkDeliveries,
  type PendingSinkDelivery,
} from './queue.js';
import {
  members,
  mergeEventId,
  SINK_SWEEP_BATCH,
  SINK_SWEEP_LOCK_CLASS,
  type SinkActionName,
  SinkFilter,
  type SinkRow,
  sinkDeliveries,
  sinks,
} from './shared.js';
import { undoneMergeOwed } from './undone-merge.js';
import { enqueueWarehouseActivity } from './warehouse-activity.js';

export type { EnqueuedSinkDelivery } from './queue.js';
export { SINK_SWEEP_BATCH } from './shared.js';

// ---------------------------------------------------------------------------
// From an event to a delivery row
// ---------------------------------------------------------------------------

/** The subject an event is about, and which action it asks of a sink. */
export function sinkActionForTopic(topic: string): SinkActionName | null {
  if (
    topic === 'activity.created' ||
    topic === 'segment.member_entered' ||
    topic === 'segment.member_left'
  )
    return 'upsert';
  if (topic === 'member.redacted') return 'redact';
  if (topic === 'member.merged') return 'merge';
  if (topic === 'member.created' || topic === 'member.updated' || topic === 'member.split') {
    return 'upsert';
  }
  if (topic === 'organisation.dissolved') return 'dissolve';
  if (topic === 'organisation.created' || topic === 'organisation.updated') return 'upsert';
  return null;
}

/** Which of the two subjects a topic is about, or `null` if it is neither. */
export function sinkSubjectForTopic(topic: string): SinkSubjectKind | null {
  if (topic === 'activity.created') return 'activity';
  if (topic.startsWith('segment.')) return 'member';
  if (topic.startsWith('organisation.')) return 'organisation';
  if (topic.startsWith('member.')) return 'member';
  return null;
}

/**
 * The topic a sink of this subject reads whatever it is subscribed to.
 *
 * `member.redacted` for a member sink because erasure is owed to a third party
 * (ADR 0016), and `organisation.dissolved` for an organisation sink for the
 * neighbouring reason: a workspace that switched a sink off still has a Company
 * record in somebody else's CRM claiming a community that is not there, and
 * "they switched the sink off in June" is not an answer to that either.
 */
export function alwaysReadTopic(subject: SinkSubjectKind): string {
  return subject === 'organisation' ? 'organisation.dissolved' : 'member.redacted';
}

/** The sweep and its receipt retention floor must agree on every cleanup that
 * can still reach a sink. Analytics can hold both a person and a group. */
export function sinkEventScan(sink: SinkRow, includeSubscriptions: boolean) {
  const cleanup =
    sink.kind === 'analytics'
      ? ['member.redacted', 'organisation.dissolved']
      : [alwaysReadTopic(sink.subject === 'organisation' ? 'organisation' : 'member')];
  const activity = includeSubscriptions ? memberActivityMapping(sink) : [];
  const topics = [
    ...new Set([
      ...cleanup,
      ...(includeSubscriptions ? sink.topics : []),
      ...(activity.length ? ['activity.created'] : []),
    ]),
  ];
  const since = activity.length
    ? sql`and (e.topic <> 'activity.created' or e.created_at >= ${sink.activityRefreshFrom.toISOString()}::timestamptz)`
    : sql``;
  const list = (items: string[]) =>
    sql.join(
      items.map((topic) => sql`${topic}`),
      sql`, `,
    );
  return {
    topics,
    activity,
    predicate: sql`e.topic in (${list(topics)}) ${since} and
      (e.created_at >= ${sink.createdAt.toISOString()}::timestamptz or e.topic in (${list(cleanup)}))`,
  };
}

/** A topic set in the one order `sinks.swept_topics` stores it in. */
function topicSet(topics: readonly string[]): string[] {
  return [...new Set(topics)].sort();
}

/** Whether the stored watermark speaks for exactly the topics this scan reads. */
function sweptFor(sink: SinkRow, topics: readonly string[]): boolean {
  if (sink.sweptThroughSeq === null || sink.sweptTopics === null) return false;
  const want = topicSet(topics);
  const have = topicSet(sink.sweptTopics);
  return want.length === have.length && want.every((topic, i) => topic === have[i]);
}

/**
 * Leave out what `sinks.swept_through_seq` already settled, for the sweep's
 * retention floor. (The sweep itself walks commits from the watermark; see
 * `readSweepPage`.)
 *
 * The watermark says every event this sink can reach under `swept_topics` in
 * a commit numbered at or below it has a receipt. Any other topic set — a
 * subscription edited, a sink switched off or on, an activity backfill
 * starting or finishing — has no watermark, and the scan walks the whole
 * reachable history as before until a page sets one for it.
 *
 * `event_commits.seq` and not `created_at`: a transaction that commits late
 * with an older `created_at` still draws a `seq` above every commit visible
 * before it (migration 0161), so it is above the watermark and still read.
 * Rows from before 0161 have no commit; a watermark is only written once every
 * reachable event had a receipt, and every insert since 0161 is stamped with
 * one, so leaving them out loses nothing. Events this very transaction has
 * recorded have no `event_commits` row until it commits, so its own commit
 * token is kept in too.
 *
 * Keep this subquery in the retention statement's own snapshot. A separately
 * captured list could miss a late commit and prune past an unconsumed event.
 */
export function sweptCommitBound(sink: SinkRow, topics: readonly string[]): SQL {
  if (!sweptFor(sink, topics)) return sql``;
  return sql`and e.commit_id in (
      select c.id from event_commits c where c.seq > ${String(sink.sweptThroughSeq)}::bigint
      union all
      select nullif(split_part(current_setting('ocmgr.event_commit', true), '/', 2), '')::uuid)`;
}

export interface SinkEventInput {
  eventId: string;
  topic: string;
  payload: Record<string, unknown>;
}

/** One current-graph selection per bounded upsert group, as in sink backfills. */
async function selectedUpserts(
  tx: TenantTx,
  sink: SinkRow,
  pending: readonly PendingSinkDelivery[],
): Promise<PendingSinkDelivery[]> {
  if (pending.length === 0) return [];
  const filter = SinkFilter.parse(sink.filter ?? {});
  const organisation = sink.subject === 'organisation';
  // The organisation predicate is never null: it always leaves out aliases.
  const predicate = organisation
    ? await organisationSinkPredicate(tx, filter, [...new Set(pending.map((row) => row.subjectId))])
    : await sinkPredicate(tx, filter);
  if (predicate === null) return [...pending];
  const ids = sql.join(
    [...new Set(pending.map((row) => row.subjectId))].map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const selected = await tx.execute<{ id: string }>(
    organisation
      ? sql`select o.id from ${schema.organisations} o where o.id in (${ids}) and ${predicate}`
      : sql`select m.id from ${members} m
          -- At most 500 targets: keep profile work bounded by those IDs even
          -- when tenant statistics would scan profiles for each candidate.
          left join lateral (
            select p.* from member_profiles p
            where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
          ) p on true
          where m.id in (${ids}) and ${predicate}`,
  );
  const selectedIds = new Set(selected.rows.map((row) => row.id));
  // PostgreSQL returns canonical UUIDs even when an event payload used capitals.
  const left = pending.filter(
    (row) => !selectedIds.has(row.subjectId.toLowerCase()) && !row.activityRefresh,
  );
  const owed = organisation
    ? new Set<string>()
    : await undoneMergeOwed(tx, sink, [...new Set(left.map((row) => row.subjectId.toLowerCase()))]);
  return pending.filter(
    (row) =>
      selectedIds.has(row.subjectId.toLowerCase()) ||
      (!row.activityRefresh && owed.has(row.subjectId.toLowerCase())),
  );
}

/**
 * One published event, turned into the delivery rows it implies.
 *
 * Idempotent by construction: the insert is `on conflict (sink_id, event_id) do
 * nothing`, so a replayed event writes nothing new and the caller gets an empty
 * list rather than a second upsert. A `member.merged` produces a row **per
 * loser**, because the thing that has to happen over there is one call per
 * record that is about to stop being a person. The survivor's own upsert
 * arrives on the `member.updated` beside it, or from here when the merge
 * changed only what no profile says: its sources, its dates and its activity.
 */
export async function enqueueSinkDeliveries(
  tx: TenantTx,
  event: SinkEventInput,
  subscriber?: SinkRow,
): Promise<EnqueuedSinkDelivery[]> {
  return enqueueEventDeliveries(tx, event, subscriber);
}

/**
 * The survivor of each of these merges whose own transaction recorded no
 * `member.updated` for it, by event id. One read for a whole page: a full match
 * can record tens of thousands of merges in one commit.
 */
async function unannouncedSurvivors(
  tx: TenantTx,
  eventIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (eventIds.length === 0) return new Map();
  const { rows: merges } = await tx.execute<{ id: string; commit_id: string; survivor: string }>(
    sql`select id, commit_id, payload ->> 'member_id' as survivor from outbound_events
      where id = any(${sql.param([...eventIds])}::uuid[]) and topic = 'member.merged'
        and commit_id is not null and payload ->> 'member_id' is not null`,
  );
  if (merges.length === 0) return new Map();
  const { rows: updates } = await tx.execute<{ commit_id: string; member_id: string }>(
    sql`select commit_id, payload ->> 'member_id' as member_id from outbound_events
      where commit_id = any(${sql.param([...new Set(merges.map((m) => m.commit_id))])}::uuid[])
        and topic = 'member.updated'
        and payload ->> 'member_id' = any(${sql.param([...new Set(merges.map((m) => m.survivor))])}::text[])`,
  );
  const announced = new Set(updates.map((u) => `${u.commit_id}/${u.member_id}`));
  return new Map(
    merges
      .filter((m) => !announced.has(`${m.commit_id}/${m.survivor}`))
      .map((m) => [m.id, m.survivor]),
  );
}

async function enqueueEventDeliveries(
  tx: TenantTx,
  event: SinkEventInput,
  subscriber?: SinkRow,
  collectUpsert?: (row: PendingSinkDelivery) => Promise<void>,
  staffSettings?: WorkspaceSettingsView,
  insert = insertSinkDeliveries,
  survivors?: ReadonlyMap<string, string>,
): Promise<EnqueuedSinkDelivery[]> {
  const action = sinkActionForTopic(event.topic);
  if (action === null) return [];
  const subject = sinkSubjectForTopic(event.topic);
  if (subject === null) return [];
  let targets =
    subject === 'organisation'
      ? ([event.payload.organisation_id].filter((v) => typeof v === 'string') as string[])
      : action === 'merge'
        ? (asIds(event.payload.merged_member_ids) ?? [])
        : event.topic === 'member.split'
          ? [event.payload.member_id, ...(asIds(event.payload.new_member_ids) ?? [])].filter(
              (v): v is string => typeof v === 'string',
            )
          : ([event.payload.member_id].filter((v) => typeof v === 'string') as string[]);
  let scope: ErasureScope | undefined;
  if (action === 'redact') {
    scope = (await memberCopyIds(tx, targets, asIds(event.payload.identity_ids), event.eventId))
      .all;
    targets = scope.memberIds;
  }
  targets = [...new Set(targets)];
  if (targets.length === 0) return [];
  /*
   * `dissolve` joins `redact` and `merge` in the set that is *not* "the live
   * sinks". A dissolution is owed to every sink that has ever sent this
   * company, enabled or not and archived or not, because a Company record that
   * goes on claiming a community that is not there is a wrong answer whoever
   * switched the sink off (ADR 0016's reasoning, one subject along).
   */
  const holders = action === 'redact' || action === 'merge' || action === 'dissolve';
  /*
   * A company only the workspace's staff work at is not sent (ADR 0036).
   * When it becomes staff-only, a subscribed sink still holding a live copy
   * gets `dissolve` in place of the
   * upsert, so the record stops claiming a community that is not there. A
   * sink that never sent it, or already dissolved it, gets nothing. A sink
   * switched off reads no `organisation.updated`; team edits separately
   * reconcile every holder through organisation-cleanup.ts, including those
   * switched off or archived.
   */
  const staffOnly =
    subject === 'organisation' && action === 'upsert'
      ? await staffOnlyOrganisationIds(tx, targets, staffSettings)
      : new Set<string>();
  const candidates =
    subscriber !== undefined
      ? [subscriber]
      : holders
        ? subject === 'organisation'
          ? await sinksHoldingOrganisationCopies(tx, targets)
          : await sinksHoldingCopies(tx, targets, action === 'redact')
        : await tx
            .select()
            .from(sinks)
            .where(and(eq(sinks.enabled, true), isNull(sinks.deletedAt)));
  const out: EnqueuedSinkDelivery[] = [];
  for (const row of candidates) {
    if (row.kind === 'warehouse' && row.subject === 'activity') {
      out.push(...(await enqueueWarehouseActivity(tx, row, event, insert)));
      continue;
    }
    if (row.kind === 'analytics') {
      out.push(...(await enqueueAnalyticsEvent(tx, row, event, insert)));
      continue;
    }
    if (!subscriber && subject === 'activity' && row.subject === 'member') {
      const refreshes = await activityRefreshes(
        tx,
        row,
        [{ id: event.eventId, payload: event.payload }],
        [],
      );
      out.push(...(await insert(tx, await selectedUpserts(tx, row, refreshes))));
      continue;
    }
    // A member event never makes an organisation sink's delivery, and the
    // reverse: the mapping's own key, renderer and actions are for one of them.
    if ((row.subject === 'organisation' ? 'organisation' : 'member') !== subject) continue;
    /*
     * A subscription decides what a customer is *told about*. An erasure is not
     * that: it is owed to the person whose copy is over there, and neither
     * "they unticked member.redacted", "they switched the sink off last week"
     * nor "they archived it this morning" is an answer to a deletion request
     * (ADR 0016). So a redact skips this check — and `sinksHoldingCopies` has
     * already narrowed the set to sinks that actually sent this person, which
     * is the only set with anything to erase.
     */
    if (
      action !== 'redact' &&
      action !== 'dissolve' &&
      (!row.enabled || row.deletedAt !== null || !row.topics.includes(event.topic))
    )
      continue;
    for (const subjectId of targets) {
      let rowAction: SinkActionName = action;
      if (staffOnly.has(subjectId)) {
        if (!(await organisationCopyIsLive(tx, row.id, subjectId))) continue;
        rowAction = 'dissolve';
      }
      // Up to 0.11, the log of a merge held what the old member said then, sent
      // or not, and its date can be after the time that the erasure is about.
      if (rowAction === 'redact')
        await tx
          .update(sinkDeliveries)
          .set({ sentFields: {} })
          .where(
            and(
              eq(sinkDeliveries.sinkId, row.id),
              eq(sinkDeliveries.memberId, subjectId),
              eq(sinkDeliveries.action, 'merge'),
              // Nothing to clear is nothing to lock, for a sink edit to wait on.
              sql`${sinkDeliveries.sentFields} <> '{}'::jsonb`,
            ),
          );
      /*
       * The filter decides who travels, and it is *not* consulted for a
       * redaction. Somebody who has left a segment has still had a copy of
       * themselves put in a CRM, and an erasure that skipped them because they
       * no longer match a filter would be the one delivery that had to happen
       * and did not. A dissolution is the same argument about a company whose
       * headcount has just fallen out of the filter it was selected by.
       */
      if (rowAction === 'merge' && isMemberWarehouse(row.mapping)) {
        // Off, already marked or erased is an intentional no-op. Receipt the
        // event without recording a skipped delivery that degrades sink health.
        if (!(await warehouseMergeOwed(tx, row, subjectId))) continue;
      } else if (
        rowAction !== 'upsert' &&
        !(await sinkHasCopy(tx, row.id, subject, subjectId, scope))
      )
        continue;
      if (rowAction === 'redact') {
        await tx
          .update(sinkDeliveries)
          .set({ sentFields: {} })
          .where(and(eq(sinkDeliveries.sinkId, row.id), eq(sinkDeliveries.memberId, subjectId)));
      }
      if (rowAction === 'upsert' && collectUpsert === undefined) {
        const filter = SinkFilter.parse(row.filter ?? {});
        const selected =
          subject === 'organisation'
            ? await organisationSinkSelects(tx, filter, subjectId)
            : (await sinkSelects(tx, filter, subjectId)) ||
              (await undoneMergeOwed(tx, row, [subjectId])).size > 0;
        if (!selected) continue;
      }
      // A merge's loser is a member id per row, so the event id alone would
      // collide on the second loser. The delivery is keyed on both.
      const eventId =
        action === 'merge' || targets.length > 1
          ? mergeEventId(event.eventId, subjectId)
          : event.eventId;
      const pending: PendingSinkDelivery = {
        sinkId: row.id,
        eventId,
        subjectKind: subject,
        subjectId,
        ...(subject === 'organisation' ? { organisationId: subjectId } : { memberId: subjectId }),
        action: rowAction,
        // A split can leave this key in use by another person. Freeze the
        // same membership windows used by sinkHasCopy before the graph moves.
        ...(row.mapping === 's3' && rowAction === 'redact' && scope
          ? {
              s3Cleanup: {
                through: 0,
                windows: scope.windows
                  .filter((w) => w.memberId === subjectId)
                  .map((w) => ({
                    from: w.from?.toISOString() ?? null,
                    to: w.to?.toISOString() ?? null,
                  })),
              },
            }
          : {}),
      };
      if (rowAction === 'upsert' && collectUpsert !== undefined) await collectUpsert(pending);
      else out.push(...(await insert(tx, [pending])));
      if (action === 'redact' && scope !== undefined)
        out.push(...(await rewriteOtherCopy(tx, row, event.eventId, subjectId, scope, insert)));
    }
    if (action === 'merge' && row.topics.includes('member.updated')) {
      survivors ??= await unannouncedSurvivors(tx, [event.eventId]);
      const survivor = survivors.get(event.eventId);
      if (survivor === undefined) continue;
      const upsert: PendingSinkDelivery = {
        sinkId: row.id,
        eventId: mergeEventId(event.eventId, survivor),
        subjectKind: 'member',
        subjectId: survivor,
        memberId: survivor,
        action: 'upsert',
      };
      if (collectUpsert !== undefined) await collectUpsert(upsert);
      else if (await sinkSelects(tx, SinkFilter.parse(row.filter ?? {}), survivor))
        out.push(...(await insert(tx, [upsert])));
    }
  }
  return out;
}

/**
 * Anti-join durable receipts, not deliveries. A filtered event or a merge with
 * derived delivery IDs must advance the scan too. No moving time horizon:
 * outages and late transaction commits cannot turn retained events invisible.
 */
export async function sweepSinkEvents(
  tx: TenantTx,
  options: { limit?: number; now?: Date } = {},
): Promise<EnqueuedSinkDelivery[]> {
  return (await sweepSinkEventsPage(tx, options)).created;
}

type SweepEvent = {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  split_covered: boolean;
};

/**
 * One bounded candidate page in commit order, before eligibility/receipt checks.
 * Each of at most SWEEP_COMMIT_WINDOW commits contributes at most `limit` rows;
 * a MATERIALIZED outer page admits at most `limit` candidates to receipt probes.
 * Thus neither sparse topics nor a receipted prefix can scan a whole commit.
 * A full candidate page saves its last tuple, including when it delivers nothing.
 *
 * The watermark and tuple commit with deliveries and receipts. Only completed
 * commits advance the watermark; the tuple resumes the unfinished one after a
 * restart. A late transaction gets a higher commit sequence (migration 0161).
 * Legacy rows and our own still-open commit retain their separate paths; the
 * candidate bound applies to committed events, not those compatibility paths
 * or the downstream subject-selection work.
 * @internal Exported for database-free page-controller tests.
 */
export async function readSweepPage(
  tx: TenantTx,
  sink: SinkRow,
  topics: readonly string[],
  predicate: SQL,
  frontier: { head: string | null; own: boolean } | undefined,
  limit: number,
): Promise<{
  events: SweepEvent[];
  advanceTo: string | null;
  more: boolean;
  cursor?: SweepCursor;
}> {
  const head = frontier?.head ?? null;
  const watermark = sweptFor(sink, topics) ? String(sink.sweptThroughSeq) : null;
  const pruned =
    sink.receiptsPrunedThrough === null
      ? sql``
      : // Behind this instant the receipts have been pruned, so the anti-join
        // no longer speaks for those events. It is only ever set to a point
        // everything before which this sink has already decided about.
        sql`and e.created_at >= ${sink.receiptsPrunedThrough.toISOString()}::timestamptz`;
  const unreceipted = sql`not exists (select 1 from ${schema.sinkEventReceipts} r
          where r.sink_id = ${sink.id}::uuid and r.event_id = e.id offset 0)`;
  const splitCovered = sql`(e.topic = 'member.updated' and ${topics.includes('member.split')}
          and e.commit_id is not null and exists (
            select 1 from outbound_events split
            where split.commit_id = e.commit_id and split.topic = 'member.split'
              and split.redacted_at is null
              and (split.payload ->> 'member_id' = e.payload ->> 'member_id'
                or split.payload -> 'new_member_ids' ? (e.payload ->> 'member_id'))
          ))`;
  const events: SweepEvent[] = [];
  // One answer for every read below: whether this sink's receipt statistics
  // are proven to underestimate it (ADR 0039).
  const underestimated = await underestimatedHistory(tx, sink.id, 'receipts');

  // Rows from before 0161, only while no watermark speaks for this topic set.
  if (watermark === null) {
    // A generic plan learned from tiny sinks can ignore the recovery settings
    // when bootstrapping a large sink.
    const legacy = await withPlanRecovery(tx, underestimated && 'joins', () =>
      tx.execute<SweepEvent>(
        withFreshPlan(sql`
      select e.id, e.topic, e.payload, ${splitCovered} as split_covered
      from outbound_events e
      where e.commit_id is null and ${predicate} ${pruned}
        and not exists (select 1 from ${schema.sinkEventReceipts} r
          where r.sink_id = ${sink.id}::uuid and r.event_id = e.id)
      order by e.created_at, e.id limit ${limit}
    `),
      ),
    );
    events.push(...legacy.rows);
    if (events.length === limit) return { events, advanceTo: null, more: true };
  }

  const from = watermark ?? '0';
  let last: SweepCursor | undefined;
  let candidatesFull = false;
  const cursorTopics = topicSet(topics).join(',');
  // The database row is authoritative, even if the caller carries a cursor:
  // a failed/skipped watermark write or a settings edit must invalidate it.
  const stored = sink.sweptPosition;
  const eligibility = sweepEligibility(sink);
  const cursor =
    watermark !== null &&
    stored &&
    stored.topics === cursorTopics &&
    stored.eligibility === eligibility &&
    BigInt(stored.seq) === BigInt(watermark) + 1n
      ? stored
      : undefined;
  const resume =
    cursor !== undefined && cursor.topics === cursorTopics
      ? // One row comparison, so it is a bound on `outbound_events_commit_created_idx`
        // Include the minimum possible key in every other commit. Excluding
        // the cursor's unique event id keeps the resumed commit strictly after it.
        sql`and e.id <> ${cursor.id}::uuid and (e.created_at, e.id) >= (
            case when c.seq = ${cursor.seq}::bigint then ${cursor.createdAt}::timestamptz
              else '-infinity'::timestamptz end,
            case when c.seq = ${cursor.seq}::bigint then ${cursor.id}::uuid
              else '00000000-0000-0000-0000-000000000000'::uuid end)`
      : sql``;
  // At most SWEEP_COMMIT_WINDOW of this workspace's commits per statement, so a
  // sink far behind its head (receipted but never short-paged) catches up a
  // window at a time instead of walking every commit in one statement.
  let windowEnd = head;
  if (head !== null && BigInt(head) > BigInt(from)) {
    // `seq` is one sequence for every workspace, so a range no wider than the
    // window holds no more than the window of this workspace's commits.
    if (BigInt(head) - BigInt(from) > BigInt(SWEEP_COMMIT_WINDOW)) {
      const end = await tx.execute<{ seq: string }>(sql`
        select c.seq::text as seq from event_commits c
        where c.seq > ${from}::bigint and c.seq <= ${head}::bigint
        order by c.seq offset ${SWEEP_COMMIT_WINDOW - 1} limit 1`);
      windowEnd = end.rows[0]?.seq ?? head;
    }
    // Evaluate receipt eligibility once, and run split coverage only for an
    // eligible row. A receipted prefix must not repeat commit-wide split work.
    const committed = await readWithReceiptProbePlan(tx, underestimated, () =>
      tx.execute<SweepEvent & { seq: string; created_key: string; eligible: boolean }>(
        withFreshPlan(sql`
      with candidates as materialized (
        select e.*, c.seq
        from event_commits c
        cross join lateral (
          select e.id, e.topic, e.payload, e.commit_id, e.created_at
          from outbound_events e
          where e.commit_id = c.id ${resume}
          order by e.created_at, e.id limit ${limit - events.length}
        ) e
        where c.seq > ${from}::bigint and c.seq <= ${windowEnd}::bigint
        order by c.seq, e.created_at, e.id limit ${limit - events.length}
      ), decisions as materialized (
        select e.*, (${predicate} ${pruned} and ${unreceipted}) as eligible
        from candidates e
      )
      select e.id, e.topic, e.payload, e.seq::text as seq, e.created_at::text as created_key,
        e.eligible, case when e.eligible then ${splitCovered} else false end as split_covered
      from decisions e order by e.seq, e.created_at, e.id
    `),
      ),
    );
    candidatesFull = committed.rows.length === limit - events.length;
    for (const { id, topic, payload, split_covered, eligible } of committed.rows)
      if (eligible) events.push({ id, topic, payload, split_covered });
    const tail = committed.rows.at(-1);
    if (tail)
      last = {
        seq: tail.seq,
        createdAt: tail.created_key,
        id: tail.id,
        topics: cursorTopics,
        eligibility,
      };
  }
  const windowed = windowEnd !== head;
  let ownLast = false;
  if (!candidatesFull && events.length < limit && frontier?.own && !windowed) {
    const own = await readWithReceiptProbePlan(tx, underestimated, () =>
      tx.execute<SweepEvent>(
        withFreshPlan(sql`
      select e.id, e.topic, e.payload, ${splitCovered} as split_covered
      from outbound_events e
      where e.commit_id = nullif(split_part(current_setting('ocmgr.event_commit', true), '/', 2), '')::uuid
        and ${predicate} ${pruned} and ${unreceipted}
      order by e.created_at, e.id limit ${limit - events.length}
    `),
      ),
    );
    events.push(...own.rows);
    ownLast = own.rows.length > 0;
  }

  // A workspace's first events can all belong to this transaction. There is
  // no committed watermark to advance, but a full page still needs draining.
  if (head === null || windowEnd === null)
    return { events, advanceTo: null, more: events.length === limit };
  // A short page read every commit up to the window's end (the head, unless
  // the window stopped short of it); a full one ending in this transaction's
  // own events read every commit up to the head.
  let reached: bigint;
  if (!candidatesFull || ownLast) reached = BigInt(windowEnd);
  else if (last) reached = BigInt(last.seq) - 1n;
  else return { events, advanceTo: null, more: true };
  const more = candidatesFull || events.length === limit || windowed;
  // A full page that ended inside a commit continues there on the next page.
  const next = candidatesFull && !ownLast && last ? { cursor: last } : {};
  // Without a watermark, zero is a real one: it records that the rows from
  // before 0161 are settled for this topic set.
  if (reached < 0n || (watermark !== null && reached <= BigInt(watermark)))
    return { events, advanceTo: null, more, ...next };
  return { events, advanceTo: reached.toString(), more, ...next };
}

/** Durable in-commit position. Timestamp text round-trips without JS Date rounding. */
export type SweepCursor = NonNullable<SinkRow['sweptPosition']>;

/** Settings that can change eligibility, in addition to the normalized topic set.
 * Store a digest, never config values (which may contain destination details).
 * Watermark validity is checked separately, including clearing/resetting it.
 */
function sweepEligibility(sink: SinkRow): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        sink.kind,
        sink.subject,
        sink.mapping,
        sink.mappingVersion,
        sink.filter,
        sink.config,
        sink.fields,
        sink.enabled,
        sink.deletedAt,
        sink.createdAt,
        // Not `updatedAt`: an analytics backfill page, a sink test or a
        // verification bumps it without changing what is eligible, and each
        // bump would send the sweep back to the start of an unfinished commit.
        sink.backfillStartedAt,
        sink.backfillCompletedAt,
        sink.receiptsPrunedThrough,
      ]),
    )
    .digest('hex');
}

/** Commits of one workspace one sweep statement may walk (see `readSweepPage`). */
export const SWEEP_COMMIT_WINDOW = 1000;

/**
 * Read one page for each requested sink (initially all). A full event page or
 * a commit window ending before the head earns another scan this run, even
 * when every event was filtered out.
 * Reload the sink settings and take its scan lock in each transaction.
 */
export async function sweepSinkEventsPage(
  tx: TenantTx,
  options: {
    limit?: number;
    now?: Date;
    sinkIds?: string[] | undefined;
    /** Legacy run-local hint. The reloaded durable position is authoritative. */
    cursors?: ReadonlyMap<string, SweepCursor> | undefined;
  } = {},
): Promise<{
  created: EnqueuedSinkDelivery[];
  more: boolean;
  fullSinkIds: string[];
  /** Sinks whose filter no longer compiles: only their cleanup was read. */
  brokenSinkIds?: string[];
  cursors: Map<string, SweepCursor>;
}> {
  const limit = Math.min(Math.max(options.limit ?? SINK_SWEEP_BATCH, 1), SINK_SWEEP_BATCH);
  const subscribers = await tx
    .select()
    .from(sinks)
    .where(options.sinkIds ? inArray(sinks.id, options.sinkIds) : undefined)
    .orderBy(sinks.id);
  const out: EnqueuedSinkDelivery[] = [];
  const fullSinkIds = new Set<string>();
  const brokenSinkIds: string[] = [];
  const cursors = new Map<string, SweepCursor>();
  const pages: {
    sink: SinkRow;
    events: SweepEvent[];
    crossings: WindowCrossing[];
    topics: string[];
    /** The watermark this page earns once its receipts are written, if any. */
    advanceTo: string | null;
    position: SweepCursor | null;
    /** A full page, or a commit window that stopped short of the head. */
    more: boolean;
  }[] = [];
  // No event is written while gathering pages. One workspace head covers all
  // acquired sinks. Later commits remain eligible on the next sweep.
  let frontier: { head: string | null; own: boolean } | undefined;
  for (const sink of subscribers) {
    // Serialize only competing scans, not settings edits or delivery claims.
    // Each event uses this already-read subscriber instead of fetching every sink.
    // The two-integer form, with a classid of its own: the one-argument namespace
    // is shared with pg-boss, `ocmgr migrate` and `ocmgr backup`, and a `try`
    // that lost to one of them would skip this sink in silence.
    const active =
      sink.enabled &&
      sink.deletedAt === null &&
      !(sink.subject === 'activity' && sink.backfillStartedAt && !sink.backfillCompletedAt);
    let { topics, predicate, activity } = sinkEventScan(sink, active);
    // Include the indexed window page in the lock read so idle sinks need no extra round trip.
    const window = activity.some((f) => f.source === 'activity_90d')
      ? windowPage(sink, limit)
      : sql`null`;
    const lock = await tx.execute<{ acquired: boolean; due: WindowCrossing[] | null }>(sql`
      select pg_catalog.pg_try_advisory_xact_lock(${SINK_SWEEP_LOCK_CLASS}, pg_catalog.hashtext(${sink.id})) as acquired, ${window} as due
    `);
    if (!lock.rows[0]?.acquired) continue;
    // Before the page, in this transaction: every commit numbered at or below
    // the head is already committed (0161's lock). Exclude our own token:
    // SET CONSTRAINTS IMMEDIATE may have numbered it, but we can still add
    // events to it after this sweep. The separate own-event read covers it.
    if (!frontier) {
      const result = await tx.execute<{ head: string | null; own: boolean }>(sql`
        select max(c.seq)::text as head,
          nullif(current_setting('ocmgr.event_commit', true), '') is not null as own
        from event_commits c
        where c.id is distinct from nullif(split_part(current_setting('ocmgr.event_commit', true), '/', 2), '')::uuid`);
      frontier = result.rows[0];
    }
    const head = frontier?.head ?? null;
    // A caught-up sink has no candidate commits. In particular, don't hash its
    // receipt history just to prove that the page is empty. The current
    // transaction's events may still be waiting for their commit sequence.
    const caughtUp = () =>
      head !== null && !frontier?.own && sink.sweptThroughSeq === head && sweptFor(sink, topics);
    let due = lock.rows[0].due ?? [];
    // Nobody can say whom a filter that names a deleted tag selects. Read that
    // sink's cleanup alone, as if it were switched off: its erasures still go
    // out, the other sinks carry on, and what it missed is read once the filter
    // works again, because the watermark then speaks for other topics.
    if (active && (due.length > 0 || !caughtUp()) && (await sinkFilterBroken(tx, sink))) {
      brokenSinkIds.push(sink.id);
      ({ topics, predicate, activity } = sinkEventScan(sink, false));
      due = [];
    }
    const advanced = due.length ? await advanceWindow(tx, sink, due) : [];
    if (advanced.length === limit) fullSinkIds.add(sink.id);
    const crossings = advanced.filter((row) => row.kind !== 'skip');
    if (caughtUp()) {
      if (crossings.length)
        pages.push({
          sink,
          crossings,
          events: [],
          topics,
          advanceTo: null,
          position: null,
          more: false,
        });
      continue;
    }
    const read = await readSweepPage(tx, sink, topics, predicate, frontier, limit);
    pages.push({
      sink,
      crossings,
      events: read.events,
      topics,
      advanceTo: read.advanceTo,
      position: read.cursor ?? null,
      more: read.more,
    });
  }
  const lockedMembers = await lockSweepMembers(
    tx,
    pages.flatMap((page) => [
      ...page.events,
      ...page.crossings.map((e) => ({ payload: { activity_id: e.id } })),
    ]),
  );
  // Activity ownership can change while the initial lock query waits, and
  // erasure can discover historical owners. Never wait out of UUID order
  // when an actual delivery needs one of those additional foreign keys.
  const insert: typeof insertSinkDeliveries = async (tx, pending) => {
    const missing = new Set<string>();
    for (const row of pending) {
      const id = row.memberId?.toLowerCase();
      if (id && !lockedMembers.has(id)) missing.add(id);
    }
    if (missing.size) {
      const acquired = await tx.execute<{ id: string }>(sql`
        select id from ${members} where id = any(${sql.param([...missing])}::uuid[])
        order by id for key share nowait`);
      for (const row of acquired.rows) lockedMembers.add(row.id);
    }
    return insertSinkDeliveries(tx, pending);
  };
  for (const { sink, events, crossings, topics, advanceTo, position, more } of pages) {
    const pending: PendingSinkDelivery[] = [];
    const flush = async () => {
      out.push(...(await insert(tx, await selectedUpserts(tx, sink, pending))));
      pending.length = 0;
    };
    const collect = async (row: PendingSinkDelivery) => {
      pending.push(row);
      if (pending.length === SINK_SWEEP_BATCH) await flush();
    };
    let staffSettings: WorkspaceSettingsView | undefined;
    const survivors = await unannouncedSurvivors(
      tx,
      events.filter((e) => e.topic === 'member.merged').map((e) => e.id),
    );
    for (const event of events) {
      // The split's upsert covers its same-transaction profile update, even
      // on another page. Still receipt the update so it cannot clog the walk.
      // Sinks subscribed only to updated retain their ordinary delivery.
      if (event.split_covered) continue;
      // Group activity-derived member writes after ordinary upserts.
      if (
        event.topic === 'activity.created' &&
        sink.subject === 'member' &&
        sink.kind !== 'analytics'
      )
        continue;
      // Copy checks and erasure updates must see preceding deliveries. Upserts
      // select from the current graph in groups of at most 500, with a fresh
      // selection after each non-upsert boundary. Delivery rechecks eligibility;
      // this does not promise the graph state when the event was recorded.
      if (sinkActionForTopic(event.topic) !== 'upsert') await flush();
      let eventStaffSettings: WorkspaceSettingsView | undefined;
      if (sink.subject === 'organisation' && sinkActionForTopic(event.topic) === 'upsert') {
        eventStaffSettings = staffSettings ?? (await getWorkspaceSettings(tx));
        // Domain edits reconcile under this sink lock, but connector email
        // trust edits do not. Reuse only domainless settings, where trust is
        // irrelevant; otherwise read the current trust policy for each event.
        if (eventStaffSettings.teamDomains.length === 0) staffSettings = eventStaffSettings;
      }
      out.push(
        ...(await enqueueEventDeliveries(
          tx,
          {
            eventId: event.id,
            topic: event.topic,
            payload: event.payload ?? {},
          },
          sink,
          collect,
          eventStaffSettings,
          insert,
          survivors,
        )),
      );
    }
    await flush();
    const activity = events.filter((e) => e.topic === 'activity.created');
    if (activity.length || crossings.length) {
      const refreshes = await activityRefreshes(tx, sink, activity, crossings);
      out.push(...(await insert(tx, await selectedUpserts(tx, sink, refreshes))));
    }
    // Receipts share the transaction and advisory lock with every delivery in
    // this page. Recording them together keeps filtered events cheap without
    // advancing the scan if any event fails.
    if (events.length > 0)
      await tx
        .insert(schema.sinkEventReceipts)
        .values(events.map((event) => ({ sinkId: sink.id, eventId: event.id })))
        .onConflictDoNothing();
    const seq = advanceTo ?? (position ? String(BigInt(position.seq) - 1n) : null);
    const advanced =
      seq !== null && (await advanceSweptThrough(tx, sink.id, seq, topics, position));
    if (advanced && position) cursors.set(sink.id, position);
    // A locked sink can still make progress by writing receipts. With no
    // receipts and no cursor movement the next page would repeat this window.
    if (more && (advanced || events.length > 0)) fullSinkIds.add(sink.id);
  }
  return {
    created: out,
    more: fullSinkIds.size > 0,
    fullSinkIds: [...fullSinkIds],
    cursors,
    ...(brokenSinkIds.length > 0 ? { brokenSinkIds } : {}),
  };
}

/**
 * Record completed commits and the last candidate in an unfinished commit,
 * for exactly the topics/settings read. Even a page with no eligible events
 * saves its position. Under the sweep lock and in the page's transaction, so
 * progress commits with deliveries and receipts or not at all.
 *
 * `skip locked`: the watermark is an optimisation, and waiting here for a
 * settings edit holding the row would put a row lock after the advisory lock
 * that edit may want next. A skipped advance is taken by the next page.
 */
async function advanceSweptThrough(
  tx: TenantTx,
  sinkId: string,
  seq: string,
  topics: readonly string[],
  position: SweepCursor | null,
): Promise<boolean> {
  const updated = await tx.execute(sql`
    update ${sinks} s
    set swept_through_seq = ${seq}::bigint, swept_topics = ${sql.param(topicSet(topics))}::text[],
        swept_position = ${position === null ? null : JSON.stringify(position)}::jsonb
    from (select id from ${sinks} where id = ${sinkId}::uuid for no key update skip locked) l
    where s.id = l.id returning s.id`);
  return updated.rows.length > 0;
}

/**
 * Take the KEY SHARE locks this page's delivery inserts will need, in one
 * statement in UUID order, before the first insert.
 *
 * Each insert's foreign key takes KEY SHARE on its member. One sweep
 * transaction inserts in many statements (one or more per sink, and a flush at
 * every non-upsert event), so without this a later statement could lock a
 * member whose UUID sorts before one an earlier statement holds. The matcher
 * takes FOR UPDATE on its member set in UUID order, and that inversion is a
 * deadlock (the large-tier cell saw three). Locking the page's whole member set
 * here covers the members named in the payload and current activity owners.
 */
async function lockSweepMembers(
  tx: TenantTx,
  events: readonly { payload: Record<string, unknown> | null }[],
): Promise<Set<string>> {
  const ids = new Set<string>();
  const activities = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && isWorkspaceId(value)) ids.add(value.toLowerCase());
  };
  for (const { payload } of events) {
    if (!payload) continue;
    add(payload.member_id);
    for (const id of asIds(payload.merged_member_ids) ?? []) add(id);
    for (const id of asIds(payload.new_member_ids) ?? []) add(id);
    if (typeof payload.activity_id === 'string' && isWorkspaceId(payload.activity_id))
      activities.add(payload.activity_id.toLowerCase());
  }
  if (ids.size === 0 && activities.size === 0) return ids;
  // Keep the member lookup indexable even when the workspace has many members
  // and this page names only a handful. Member-only pages need no activity join.
  const wanted = activities.size
    ? sql`locked.id in (
        select unnest(${sql.param([...ids])}::uuid[])
        union all
        select i.member_id from ${schema.activityEvents} a
        join ${schema.identities} i on i.id = a.identity_id
        where a.id = any(${sql.param([...activities])}::uuid[]))`
    : sql`locked.id = any(${sql.param([...ids])}::uuid[])`;
  const locked = await tx.execute<{ id: string }>(sql`
    select locked.id from ${members} locked where ${wanted}
    order by locked.id for key share of locked`);
  return new Set(locked.rows.map((row) => row.id));
}

export const asIds = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;

/**
 * Every sink that has ever put one of these members into somebody else's
 * system — enabled or not, archived or not.
 *
 * This is the erasure set, and it is deliberately not "the live sinks" (ADR
 * 0016, ADR 0031). A workspace that sent Ada to HubSpot in March and switched
 * the sink off in June still has a copy of Ada in HubSpot in July, and the one
 * delivery that *has* to happen is the one a disabled sink would have skipped.
 *
 * Redaction also visits unsent tests and workflow events to scrub local history. Only evidence
 * of a possible vendor copy can enqueue a remote deletion.
 */
export async function sinksHoldingCopies(
  tx: TenantTx,
  memberIds: readonly string[],
  includeUnsentEvents = false,
): Promise<SinkRow[]> {
  if (memberIds.length === 0) return [];
  return tx
    .select()
    .from(sinks)
    .where(
      sql`exists (
        select 1 from ${sinkDeliveries} d
        where d.sink_id = ${sinks.id}
          and (${possibleSinkCopy('d')}
            ${includeUnsentEvents ? sql`or d.analytics_event ?| '{caseId,workflow}'::text[]` : sql``})
          and d.member_id in (${sql.join(
            memberIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
      )`,
    );
}

/**
 * The organisation twin, and the same argument one subject along.
 *
 * A workspace that sent Acme to HubSpot in March and switched the sink off in
 * June still has a Company record in HubSpot in July saying fourteen people
 * from this community work there. When Acme stops being derived, that record is
 * wrong, and "they switched the sink off" is not an answer to a wrong answer an
 * account team is acting on. So a dissolution goes to every sink that ever sent
 * it — enabled or not, archived or not — exactly as an erasure does.
 *
 * A sink that never sent this organisation is not here: there is nothing over
 * there to correct.
 */
export async function sinksHoldingOrganisationCopies(
  tx: TenantTx,
  organisationIds: readonly string[],
): Promise<SinkRow[]> {
  if (organisationIds.length === 0) return [];
  return tx
    .select()
    .from(sinks)
    .where(
      sql`exists (
        select 1 from ${sinkDeliveries} d
        where d.sink_id = ${sinks.id}
          and ${possibleSinkCopy('d')}
          and d.organisation_id in (${sql.join(
            organisationIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
      )`,
    );
}
