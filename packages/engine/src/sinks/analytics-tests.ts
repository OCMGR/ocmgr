/** Which group of an Outcomes test somebody joined, and their result, for analytics sinks. */

import { schema, type TenantTx } from '@ocmgr/db';
import { AnalyticsSinkConfig } from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { rearmDeliveries } from './activity-backfill.js';
import { sinkSelects } from './configuration.js';
import {
  type EnqueuedSinkDelivery,
  insertSinkDeliveries,
  type PendingSinkDelivery,
} from './queue.js';
import { deterministicId, SINK_SWEEP_BATCH, SinkFilter, type SinkRow, sinks } from './shared.js';

type TestEntry = {
  id: string;
  /** Who holds the account now, after merges and splits. */
  member_id: string;
  state: string;
  joined: number;
  finished: number;
};
type TestEvent = NonNullable<PendingSinkDelivery['analyticsEvent']>;

const holder = sql`coalesce((select coalesce(i.member_id, m.merged_into) from members m
  left join identities i on m.status = 'tombstone' and i.id = m.anchor_identity_id
  where m.id = c.member_id), c.member_id)`;
const entries = (where: SQL) => sql`select c.id, ${holder} as member_id, c.state,
    floor(extract(epoch from c.started_at) * 1000)::float8 as joined,
    floor(extract(epoch from case when c.state = 'met' then c.observed_at else c.deadline end) * 1000)::float8 as finished
  from outcome_cases c
  where c.member_id is not null and c.group_index is not null
    and jsonb_array_length(c.definition->'groups') > 1 and ${where}`;

/** One page of a walk over every test entry whose holder is in the audience. */
export async function testEntries(
  tx: TenantTx,
  after: string | undefined,
  size: number,
  who?: SQL,
) {
  return (
    await tx.execute<TestEntry>(
      sql`${entries(sql`${after ? sql`c.id > ${after}::uuid` : sql`true`}
      and ${who ? sql`${holder} in (${who})` : sql`true`}`)} order by c.id limit ${size}`,
    )
  ).rows;
}

/**
 * What this sink has not heard about these entries. Each entry sends one event
 * for joining and one for its result, then another whenever the result changes:
 * a vendor cannot replace an event, so a changed result is a correction.
 */
export async function testEvents(
  tx: TenantTx,
  sink: SinkRow,
  page: readonly TestEntry[],
  backfill = false,
) {
  const config = AnalyticsSinkConfig.parse(sink.config);
  const rows: PendingSinkDelivery[] = [];
  const rearm: { id: string; member_id: string }[] = [];
  let open = page.map((entry) => ({
    entry,
    result: undefined as string | undefined,
    delivered: false,
  }));
  // The first number an entry has not used is the next event.
  for (let n = 0; open.length; n++) {
    const eventId = (entry: TestEntry) =>
      deterministicId('analytics-test', sink.id, entry.id, String(n));
    const known = new Map(
      (
        await tx
          .select({
            eventId: schema.sinkDeliveries.eventId,
            status: schema.sinkDeliveries.status,
            event: schema.sinkDeliveries.analyticsEvent,
          })
          .from(schema.sinkDeliveries)
          .where(
            and(
              eq(schema.sinkDeliveries.sinkId, sink.id),
              inArray(
                schema.sinkDeliveries.eventId,
                open.map((o) => eventId(o.entry)),
              ),
            ),
          )
      ).map((row) => [row.eventId, row]),
    );
    const next: typeof open = [];
    for (const { entry, result, delivered } of open) {
      const id = eventId(entry);
      const decided = entry.state === 'met' || entry.state === 'missed';
      const now = decided ? (entry.state as 'met' | 'missed') : result ? 'unknown' : undefined;
      const seen = known.get(id);
      if (seen) {
        // A backfill sends again what was skipped, such as before the filter changed.
        if (backfill && seen.status === 'skipped' && (n === 0 || seen.event?.result === now))
          rearm.push({ id, member_id: entry.member_id });
        next.push({
          entry,
          result: seen.event?.result,
          delivered: delivered || (n > 0 && seen.status !== 'skipped'),
        });
        continue;
      }
      const push = (analyticsEvent: TestEvent) =>
        rows.push({
          sinkId: sink.id,
          eventId: id,
          subjectKind: 'member',
          subjectId: entry.member_id,
          memberId: entry.member_id,
          action: 'upsert',
          usageBackfill: backfill,
          analyticsEvent: {
            ...analyticsEvent,
            caseId: entry.id,
            ...(config.event_format === 'descriptive' ? { format: 'descriptive' as const } : {}),
          },
        });
      if (n === 0) {
        push({ type: 'Community: Test joined', time: entry.joined });
        next.push({ entry, result, delivered });
      } else if (now && now !== result)
        push({
          type: 'Community: Test result',
          time: delivered ? Date.now() : entry.finished,
          result: now,
          correction: delivered,
        });
    }
    open = next;
  }
  return { rows, rearm };
}

/**
 * Turn entries marked by `mark_outcome_sink_due` into deliveries. Locks each
 * entry until its mark is cleared, so a result that changes meanwhile marks it
 * again and is read by the next page.
 */
export async function sweepTestEntries(
  tx: TenantTx,
  limit = SINK_SWEEP_BATCH,
): Promise<{ created: EnqueuedSinkDelivery[]; more: boolean }> {
  const due = (
    await tx.execute<TestEntry>(
      sql`${entries(sql`c.workspace_id = ${tx.workspaceId} and c.sink_due`)}
        order by c.id limit ${limit} for update of c skip locked`,
    )
  ).rows;
  if (!due.length) return { created: [], more: false };
  const live = await tx
    .select()
    .from(sinks)
    .where(
      and(
        eq(sinks.kind, 'analytics'),
        eq(sinks.enabled, true),
        isNull(sinks.deletedAt),
        sql`${sinks.config}->>'outcome_tests' = 'true'`,
      ),
    )
    .orderBy(sinks.id);
  const rows: PendingSinkDelivery[] = [];
  for (const sink of live) {
    const filter = SinkFilter.parse(sink.filter);
    const selected = new Set<string>();
    const holders = new Set(due.map((entry) => entry.member_id));
    for (const id of holders) if (await sinkSelects(tx, filter, id)) selected.add(id);
    const pending = (
      await testEvents(
        tx,
        sink,
        due.filter((entry) => selected.has(entry.member_id)),
      )
    ).rows;
    // The vendor must know the person before their first event.
    const identified = new Set(
      (
        await tx.execute<{ member_id: string }>(sql`select distinct member_id from sink_deliveries
          where sink_id = ${sink.id}::uuid and member_id = any(${sql.param([...selected])}::uuid[])
            and status = 'sent' and action = 'upsert' and activity_id is null and analytics_event is null`)
      ).rows.map((row) => row.member_id),
    );
    for (const { analyticsEvent: _event, ...row } of pending) {
      if (identified.has(row.subjectId)) continue;
      identified.add(row.subjectId);
      rows.push({ ...row, eventId: deterministicId('analytics-identify', sink.id, row.eventId) });
    }
    rows.push(...pending);
  }
  const created = await insertSinkDeliveries(tx, rows);
  await tx
    .update(schema.outcomeCases)
    .set({ sinkDue: false })
    .where(
      inArray(
        schema.outcomeCases.id,
        due.map((entry) => entry.id),
      ),
    );
  return { created, more: due.length === limit };
}

/** The backfill's page: test entries its audience holds, oldest ID first. */
export async function backfillTestEntries(
  tx: TenantTx,
  sink: SinkRow,
  page: readonly TestEntry[],
  now: Date,
) {
  const { rows, rearm } = await testEvents(tx, sink, page, true);
  const created = await insertSinkDeliveries(tx, rows);
  const rearmed = new Map(
    (await rearmDeliveries(tx, sink.id, rearm, now, 'event_id')).map((row) => [row.ref, row.id]),
  );
  return [
    ...created.map((row) => ({ id: row.deliveryId, memberId: row.subjectId })),
    // In the order they were first made: a result waits for its group.
    ...rearm.flatMap((row) => {
      const id = rearmed.get(row.id);
      return id ? [{ id, memberId: row.member_id }] : [];
    }),
  ];
}
