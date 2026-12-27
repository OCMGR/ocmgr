import type { Actor } from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import {
  assertPieceEgress,
  type SinkMapping,
  SinkSubjectKind,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { SinkNotVerifiedError } from '../errors.js';
import { workspaceMemberEstimate, workspaceMemberWitness } from '../member-plan-estimate.js';
import { staffOnlyOrganisationIds, staffOnlyOrganisationSql } from '../organisation-community.js';
import { getWorkspaceSettings } from '../team-state.js';
import { analyticsBackfillPage } from './analytics-backfill.js';
import {
  assertConnectionCarriesPiece,
  organisationSinkPredicate,
  sinkPredicate,
  sinkRow,
  validateAnalyticsConfig,
} from './configuration.js';
import { memberBackfillPredicate, possibleSinkCopy } from './copy-evidence.js';
import { lockSinkReconciliation, reconcileStaffOnlyCopies } from './organisation-cleanup.js';
import { sinkAuditRow } from './runtime.js';
import {
  backfillEventId,
  backfillRunSql,
  iso,
  members,
  organisations,
  SINK_BACKFILL_PAGE,
  SinkFilter,
  sinkDeliveries,
  sinks,
} from './shared.js';
import { warehouseActivityBackfillPage } from './warehouse-activity.js';

// ---------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------

export interface BackfillSinkPageResult {
  /** Subjects this page walked, whichever kind the sink writes. */
  subjects: number;
  waitSeconds?: number;
  enqueued: number;
  /**
   * The delivery rows this page created, so the job can enqueue exactly them.
   *
   * Returned rather than re-read: a re-read would have to guess which pending
   * rows were this page's, and on a second run of a page it would find none,
   * because the deterministic event id made every insert a no-op. Returning
   * them is what makes "re-running a page enqueues nothing" true.
   */
  deliveries: { id: string; subjectId: string; memberId?: string }[];
  /** The last subject id written, or `null` when the walk is finished. */
  cursor: string | null;
  subject: SinkSubjectKind;
  done: boolean;
  /**
   * The run this page belongs to, for the next page to carry.
   *
   * `backfillEventId` is derived from it, so changing the run halfway through
   * would write a *second* delivery row for every member already sent. Keep it
   * independent of `sinks.backfill_started_at`, which `backfillSink` moves every
   * time somebody asks for a backfill — including while one is running.
   */
  run: string;
}

// Activities are stamped by Postgres. Keep the cutoff on that clock, and give
// a restart its own run even when the clock repeats or moves backwards.
const newRunStart = (now?: Date) =>
  sql`greatest(${now ? sql`${now.toISOString()}::timestamptz` : sql`clock_timestamp()`},
    ${sinks.backfillStartedAt} + interval '1 microsecond')`;

/**
 * One page of a backfill: five hundred members by keyset, through the same
 * mapping and the same delivery rows.
 *
 * Keyset rather than offset for the reason every page in this repository is:
 * members are created while the walk runs, and an offset would repeat or skip
 * them. The event id per member is deterministic (`backfillEventId`), so
 * re-running a page writes nothing new — a backfill is idempotent for the same
 * reason a replayed event is.
 *
 * Replaying the event log would deliver a member's whole history one change
 * at a time to reach a state the graph can state in one call.
 */
export async function backfillSinkPage(
  tx: TenantTx,
  sinkId: string,
  options: { cursor?: string | null; pageSize?: number; run?: string; now?: Date } = {},
): Promise<BackfillSinkPageResult> {
  // Cleanup inserts need a key-share lock on the sink. Never hold its UPDATE
  // lock while waiting for the sweep mutex: a concurrent cleanup could own
  // that mutex while waiting for our row lock, deadlocking both transactions.
  const selected = await sinkRow(tx, sinkId);
  // Keep erasure outside the sink -> case -> member lock order.
  if (selected.subject === 'activity') await lockWorkspace(tx, 'shared');
  if (selected.subject === 'organisation') await lockSinkReconciliation(tx, selected.id);
  const sink = await sinkRow(tx, selected.id, false, true);
  sinkId = sink.id;
  const now = options.now ?? new Date();
  let run = sink.backfillRun ?? iso(now);
  if (
    (options.run !== undefined && options.run !== run) ||
    sink.backfillCompletedAt !== null ||
    !sink.enabled ||
    sink.verifiedAt === null
  ) {
    return {
      subjects: 0,
      enqueued: 0,
      deliveries: [],
      cursor: sink.backfillCursor,
      subject: SinkSubjectKind.parse(sink.subject),
      done: true,
      run,
    };
  }
  const size = Math.min(Math.max(options.pageSize ?? SINK_BACKFILL_PAGE, 1), SINK_BACKFILL_PAGE);
  // A synchronous first page can start the walk itself. Persist its run before
  // choosing a phase, so warehouse and analytics pages resume the same cutoff.
  if (sink.backfillRun === null) {
    const [started] = await tx
      .update(sinks)
      .set({ backfillStartedAt: newRunStart(options.now) })
      .where(eq(sinks.id, sinkId))
      .returning({ run: backfillRunSql });
    if (!started?.run) throw new Error('Sink backfill start was not recorded');
    run = started.run;
  }
  if (sink.kind === 'warehouse' && sink.subject === 'activity')
    return warehouseActivityBackfillPage(tx, sink, Math.min(size, 100), run, now);
  if (sink.kind === 'analytics') return analyticsBackfillPage(tx, sink, size, run, now);
  // The committed cursor wins over stale queued payloads (and cannot move backwards).
  const cursor = sink.backfillCursor;
  const subject: SinkSubjectKind = sink.subject === 'organisation' ? 'organisation' : 'member';
  const filter = SinkFilter.parse(sink.filter ?? {});
  /*
   * The organisation walk is the member walk with the other table and the
   * other filter compiler, and the two things that make the member one correct
   * do not apply to it: an organisation is never a tombstone (it is deleted
   * outright) and there is no erasure audit about a company. Keyset on `o.id`
   * for the same reason — organisations appear while the walk runs, and an
   * offset would repeat or skip them.
   */
  const rows =
    subject === 'organisation'
      ? await (async () => {
          // Never null: it leaves out aliased organisations whatever the filter.
          const predicate = await organisationSinkPredicate(tx, filter);
          const staffOnly = staffOnlyOrganisationSql(await getWorkspaceSettings(tx));
          return tx.execute<{ id: string }>(sql`
            select o.id from ${organisations} o
            where (${predicate} or (${staffOnly} and exists (
              select 1 from sink_deliveries d where d.sink_id = ${sinkId}::uuid
                and d.organisation_id = o.id and ${possibleSinkCopy('d')})))
              ${cursor === null || cursor === undefined ? sql`` : sql` and o.id > ${cursor}::uuid`}
            order by o.id
            limit ${size}
          `);
        })()
      : await (async () => {
          const predicate = await sinkPredicate(tx, filter);
          // A late cursor can make an underestimated tenant rescan a long
          // profile prefix for every member. Unlike event selection, filtering
          // can inspect more than the page size, so retain healthy hash/filter
          // plans and parameterize only after a bounded witness proves skew.
          const estimated = predicate === null ? undefined : await workspaceMemberEstimate(tx);
          const boundedProfiles =
            estimated !== undefined &&
            estimated < 10 &&
            (await workspaceMemberWitness(tx, estimated)) >= estimated * 8;
          const profiles = boundedProfiles
            ? sql`left join lateral (
                select p.* from member_profiles p
                where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
              ) p on true`
            : sql`left join member_profiles p on p.member_id = m.id`;

          return tx.execute<{ id: string; retired: boolean }>(sql`
            select m.id, m.status = 'tombstone' as retired from ${members} m
            ${profiles}
            where ${memberBackfillPredicate(sink, predicate)}
              ${cursor === null || cursor === undefined ? sql`` : sql` and m.id > ${cursor}::uuid`}
            order by m.id
            limit ${size}
          `);
        })();
  const ids = rows.rows.map((r) => r.id);
  const staffOnly =
    subject === 'organisation' ? await staffOnlyOrganisationIds(tx, ids) : new Set<string>();
  const cleanup =
    subject === 'organisation'
      ? await reconcileStaffOnlyCopies(tx, {
          sinkId,
          organisationIds: [...staffOnly],
          usageBackfill: true,
        })
      : [];
  const writes = rows.rows.filter((row) => !staffOnly.has(row.id));
  const created =
    writes.length === 0
      ? []
      : await tx
          .insert(sinkDeliveries)
          .values(
            writes.map((row) => {
              const subjectId = row.id;
              return {
                sinkId,
                eventId: backfillEventId(sinkId, subjectId, run),
                usageBackfill: true,
                requestProtocol: 0 as const,
                subjectKind: subject,
                ...(subject === 'organisation'
                  ? { organisationId: subjectId }
                  : { memberId: subjectId }),
                action: 'retired' in row && row.retired ? ('merge' as const) : ('upsert' as const),
              };
            }),
          )
          .onConflictDoNothing({ target: [sinkDeliveries.sinkId, sinkDeliveries.eventId] })
          .returning({
            id: sinkDeliveries.id,
            memberId: sinkDeliveries.memberId,
            organisationId: sinkDeliveries.organisationId,
          });
  const bySubject = new Map(
    created.map((r) => [subject === 'organisation' ? r.organisationId : r.memberId, r.id]),
  );
  for (const row of cleanup) bySubject.set(row.subjectId, row.deliveryId);
  // RETURNING has no ordering contract; preserve the subject page's order.
  const deliveries = ids.flatMap((subjectId) => {
    const id = bySubject.get(subjectId);
    return id === undefined
      ? []
      : [{ id, subjectId, ...(subject === 'organisation' ? {} : { memberId: subjectId }) }];
  });
  const done = ids.length < size;
  const next = done ? null : (ids.at(-1) ?? null);
  await tx
    .update(sinks)
    .set({
      backfillCursor: next,
      ...(done ? { backfillCompletedAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(sinks.id, sinkId));
  return {
    subjects: ids.length,
    enqueued: deliveries.length,
    deliveries,
    cursor: next,
    subject,
    done,
    run,
  };
}

/**
 * Start a backfill: clear the cursor so the walk begins at the beginning.
 *
 * The audit row goes in here rather than beside the first page, and that is the
 * one place where this differs from `verify` and `test`: the far-side calls are
 * a worker's, hours of them, and the thing an admin needs a name against is the
 * decision to write a record for every member the filter selects. It is inside
 * the same transaction as the cursor move, because "the walk started" and "who
 * started it" are one fact.
 */
export async function backfillSink(
  tx: TenantTx,
  sinkId: string,
  options: {
    restart?: boolean;
    now?: Date;
    actor?: Actor;
    catalogue?: (id: string) => SinkMapping;
  } = {},
): Promise<{ id: string; startedAt: string; cursor?: string }> {
  const sink = await sinkRow(tx, sinkId, false, true);
  sinkId = sink.id;
  const now = options.now ?? new Date();
  if (!sink.enabled || sink.verifiedAt === null)
    throw new SinkNotVerifiedError('Enable and verify the sink before starting a backfill');
  // A walk this process's egress policy refuses would queue one delivery per
  // member only to skip each; refuse it here, with the reason.
  const mapping = (options.catalogue ?? sinkMappingById)(sink.mapping);
  if (sink.kind === 'analytics') await validateAnalyticsConfig(tx, mapping, sink.config);
  const { piece } = await assertConnectionCarriesPiece(tx, sink.connectionId, mapping);
  assertPieceEgress(piece.piece);
  const restart = options.restart ?? sink.backfillCompletedAt !== null;
  const [started] = await tx
    .update(sinks)
    .set({
      ...(restart ? { backfillCursor: null, backfillCompletedAt: null } : {}),
      ...(restart || sink.backfillRun === null
        ? { backfillStartedAt: newRunStart(options.now) }
        : {}),
      updatedAt: now,
    })
    .where(eq(sinks.id, sinkId))
    .returning({ run: backfillRunSql });
  if (!started?.run) throw new Error('Sink backfill start was not recorded');
  await sinkAuditRow(tx, {
    action: 'sink.backfill_started',
    actor: options.actor ?? { type: 'user' },
    subjects: { sinkId: sink.id, mapping: sink.mapping, connectionId: sink.connectionId },
    after: {
      restart,
      filter: sink.filter ?? {},
      resumedFrom: restart ? null : sink.backfillCursor,
    },
    now,
  });
  return {
    id: sink.id,
    startedAt: started.run,
    ...(restart || sink.backfillCursor === null ? {} : { cursor: sink.backfillCursor }),
  };
}
