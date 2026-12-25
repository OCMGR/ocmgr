/** Which group of an Outcomes test somebody joined, and their result, for analytics sinks. */

import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { AnalyticsSinkConfig } from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { resolveMemberIds } from '../member-resolution.js';
import { rearmDeliveries } from './activity-backfill.js';
import { sinkPredicate } from './configuration.js';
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

// An activity follows its account through a split. For member-only entries
// resolveMemberIds follows merge chains and recovers stale anchors from history.
export const testMember = sql`case when c.activity_id is null then c.member_id else
  (select i.member_id from activity_events a join identities i on i.id = a.identity_id
    where a.id = c.activity_id) end`;

type StoredEntry = Omit<TestEntry, 'member_id'> & { member_id: string | null };

async function heldEntries(tx: TenantTx, page: StoredEntry[]) {
  const ids = page.flatMap((e) => (e.member_id ? [e.member_id] : []));
  const holders = await resolveMemberIds(tx, ids, 'omit');
  return page.flatMap((entry) => {
    const member_id = entry.member_id && holders.get(entry.member_id);
    return member_id ? [{ ...entry, member_id }] : [];
  });
}

async function selectedEntries(tx: TenantTx, page: TestEntry[], predicate: SQL | null) {
  if (!predicate || !page.length) return page;
  const holders = [...new Set(page.map((e) => e.member_id))];
  const matches = await tx.execute<{ id: string }>(sql`select m.id from members m
    left join member_profiles p on p.member_id = m.id
    where m.id = any(${sql.param(holders)}::uuid[]) and (${predicate})`);
  const selected = new Set(matches.rows.map((row) => row.id));
  return page.filter((e) => selected.has(e.member_id));
}

const entries = (where: SQL) => sql`select c.id, ${testMember} as member_id, c.state,
    floor(extract(epoch from c.started_at) * 1000)::float8 as joined,
    floor(extract(epoch from case when c.state = 'met' then c.observed_at else c.deadline end) * 1000)::float8 as finished
  from outcome_cases c
  where c.member_id is not null and c.group_index is not null
    and jsonb_array_length(c.definition->'groups') > 1 and ${where}`;

/** Advance over the raw page even when no holder is in the audience. */
export async function testEntries(
  tx: TenantTx,
  after: string | undefined,
  size: number,
  who?: SQL,
) {
  // The sweep owns marked cases. FOR UPDATE rechecks the predicate after
  // waiting for a concurrent evaluation. Preview (no audience SQL) only reads.
  const raw = (
    await tx.execute<StoredEntry>(
      sql`${entries(sql`not c.sink_due ${after ? sql`and c.id > ${after}::uuid` : sql``}`)}
      order by c.id limit ${size} ${who ? sql`for update of c` : sql``}`,
    )
  ).rows;
  const page = await heldEntries(tx, raw);
  return { page: who ? await selectedEntries(tx, page, who) : page, last: raw.at(-1)?.id };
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
    skipped: undefined as string | undefined,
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
    for (const { entry, result, delivered, skipped } of open) {
      const id = eventId(entry);
      const decided = entry.state === 'met' || entry.state === 'missed';
      const now = decided ? (entry.state as 'met' | 'missed') : result ? 'unknown' : undefined;
      const seen = known.get(id);
      if (seen) {
        if (backfill && n === 0 && seen.status === 'skipped')
          rearm.push({ id, member_id: entry.member_id });
        next.push({
          entry,
          result: seen.event?.result,
          skipped: n > 0 && seen.status === 'skipped' ? id : undefined,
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
        next.push({ entry, result, delivered, skipped });
      } else if (now && now !== result)
        push({
          type: 'Community: Test result',
          time: delivered ? Date.now() : entry.finished,
          result: now,
          correction: delivered,
        });
      // Only the last result can still be current, even if a value recurs.
      else if (backfill && skipped && now && now === result)
        rearm.push({ id: skipped, member_id: entry.member_id });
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
  log?: (message: string, fields: { sinkId: string }) => void,
): Promise<{ created: EnqueuedSinkDelivery[]; more: boolean }> {
  // Most workspaces have nothing marked, so look before taking any lock.
  const waiting = await tx.execute(
    sql`select 1 from outcome_cases where workspace_id = ${tx.workspaceId} and sink_due limit 1`,
  );
  if (!waiting.rows.length) return { created: [], more: false };
  // Redaction takes the exclusive graph fence before touching members and
  // cases. Like backfill, lock sinks before cases, then members on insert.
  await lockWorkspace(tx, 'shared');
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
    .orderBy(sinks.id)
    .for('key share');
  const marked = (
    await tx.execute<StoredEntry>(
      sql`${entries(sql`c.workspace_id = ${tx.workspaceId} and c.sink_due`)}
        order by c.id limit ${limit} for update of c skip locked`,
    )
  ).rows;
  if (!marked.length) return { created: [], more: false };
  const due = await heldEntries(tx, marked);
  const rows: PendingSinkDelivery[] = [];
  for (const sink of live) {
    let predicate: SQL | null;
    try {
      predicate = await sinkPredicate(tx, SinkFilter.parse(sink.filter));
    } catch {
      // Such as a filter that names an archived tag. A backfill recovers this
      // sink after its filter is repaired. A database error instead aborts the
      // transaction, so the next statement fails and the marks stay.
      log?.('sink: test audience unavailable', { sinkId: sink.id });
      continue;
    }
    const selected = await selectedEntries(tx, due, predicate);
    const { rows: pending } = await testEvents(tx, sink, selected);
    if (!pending.length) continue;
    const members = [...new Set(pending.map((row) => row.subjectId))];
    // The vendor must know the person before their first event.
    const identified = new Set(
      (
        await tx.execute<{ member_id: string }>(sql`select distinct member_id from sink_deliveries
          where sink_id = ${sink.id}::uuid and member_id = any(${sql.param(members)}::uuid[])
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
        marked.map((entry) => entry.id),
      ),
    );
  return { created, more: marked.length === limit };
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
    // In the order they were first made: a result waits for its group.
    ...rearm.flatMap((row) => {
      const id = rearmed.get(row.id);
      return id ? [{ id, memberId: row.member_id }] : [];
    }),
    ...created.map((row) => ({ id: row.deliveryId, memberId: row.subjectId })),
  ];
}
