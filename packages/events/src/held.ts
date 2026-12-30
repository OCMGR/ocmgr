/** Disabled-destination accounting. No payload is copied into this ledger. */
import type { Actor } from '@ocmgr/core';
import { movementPaused, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, eq, gt, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertEventRetryable } from './availability.js';
import { renderCommonRoom } from './commonroom.js';
import {
  type AttemptQuery,
  type AttemptView,
  DestinationConfigError,
  type DestinationView,
} from './destinations.js';
import { eventCutoff } from './event-cutoff.js';
import { getEventRows } from './log.js';
import { type EventsClient, publishCurrent } from './outpost.js';
import {
  acquirePublicationSlots,
  PUBLICATION_CHUNK,
  releasePublicationSlots,
  type TenantRunner,
} from './publish.js';
import { publicationTimestamp } from './publish-stamp.js';
import { redactedEventPayload } from './redaction.js';

export const HELD_HOURS = 72;
export const HELD_MS = HELD_HOURS * 3_600_000;
/** Receipts recorded and checked against delivery history per page. */
export const HELD_PAGE = 64;
/**
 * Held sends per chunk. One chunk publishes at a time per process (see
 * {@link withHeldGate}), so catch-up holds at most half the publication slots
 * and live publishing always keeps the other half.
 */
export const HELD_CHUNK = PUBLICATION_CHUNK;
/** One page's send budget, and one job's budget for pages back to back. */
export const HELD_SLICE_MS = 10_000;
const holds = schema.destinationHolds;
const deliveries = schema.destinationHeldDeliveries;
type Hold = typeof holds.$inferSelect;
type Receipt = typeof deliveries.$inferSelect;
const compat: Record<string, string> = {
  'member.created': 'commonroom.contact',
  'organisation.created': 'commonroom.organization',
  'activity.created': 'commonroom.activity',
};

/** How long Outpost may hold an accepted event before its first attempt. */
const OBSERVED_FLOOR_MS = 15 * 60_000;
/**
 * Minimum lookback for a disable we initiate; work still owed can extend it. An
 * event can wait up to 15 minutes for us to publish it without counting as late
 * (`windowFor`), and then up to 15 more for Outpost.
 */
const OBSERVED_LOOKBACK_MS = 2 * OBSERVED_FLOOR_MS;
/**
 * A held send is tried again under its own ID for this long. `first_sent_at` is
 * the first try's time, so the try that Outpost accepted may be this much later.
 */
const RESEND_SPAN_MS = 60 * 60_000;
/**
 * Outpost's default retry policy: attempt n (from 1) that fails is retried
 * 30 s x 2^(n-1) later, and the eleventh failure is final. A retry that comes
 * due while the destination is off is dropped, not kept for later.
 */
const RETRY_BASE_MS = 30_000;
const LAST_ATTEMPT = 11;
/** Longer than the whole retry schedule (8.5 h): an older failure is owed nothing. */
const RETRY_SPAN_MS = 10 * 3_600_000;
/**
 * Retry times come from Outpost's clock and `enabled_at` from ours. A retry due
 * this close to the enable may have been dropped or may still come, so its
 * event waits until the delivery history shows which.
 */
const RETRY_DOUBT_MS = 2 * 60_000;
/**
 * How late an attempt may show in the delivery history: Outpost tries a failed
 * log write again for five minutes (`LOG_WRITE_RETRY_SECONDS`). A retry that
 * came due more recently than this may have run without a trace so far.
 */
const HISTORY_LAG_MS = 10 * 60_000;
/**
 * Outpost writes attempts to its history in batches, up to ten seconds late,
 * and may still have work queued when a destination is switched off. For this
 * long after a disable, a published event with no attempt in the history may
 * have been delivered.
 */
const IN_FLIGHT_MS = 60_000;

export function heldSince(
  disabledAt: Date,
  backlogAt: Date | null,
  now: Date,
  createdAt?: string | null,
): Date {
  return new Date(
    Math.max(
      now.getTime() - HELD_MS,
      disabledAt.getTime() - HELD_MS,
      Math.min(disabledAt.getTime() - OBSERVED_LOOKBACK_MS, backlogAt?.getTime() ?? Infinity),
      createdAt ? Date.parse(createdAt) : 0,
    ),
  );
}
export function heldTopics(topics: readonly string[]): string[] {
  return [
    ...new Set([
      ...topics,
      ...Object.entries(compat)
        .filter(([, value]) => topics.includes(value))
        .map(([key]) => key),
    ]),
  ];
}
const topicPredicate = (topics: readonly string[]) =>
  topics.includes('*') ? sql`true` : sql`e.topic = any(${sql.param(heldTopics(topics))}::text[])`;

async function findHold(tx: TenantTx, d: DestinationView): Promise<Hold | undefined> {
  if (!d.disabledAt) return undefined;
  return (
    await tx
      .select()
      .from(holds)
      .where(and(eq(holds.destinationId, d.id), eq(holds.disabledAt, new Date(d.disabledAt))))
  )[0];
}
/** This destination's latest skip decision: nothing recorded before it is ever sent there. */
async function lastSkip(tx: TenantTx, destinationId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: holds.decidedAt })
    .from(holds)
    .where(
      and(
        eq(holds.destinationId, destinationId),
        eq(holds.choice, 'skip'),
        sql`${holds.decidedAt} is not null`,
      ),
    )
    .orderBy(sql`${holds.decidedAt} desc`)
    .limit(1);
  return row?.at ?? null;
}
/**
 * Where the work an unfinished earlier catch-up still owes begins, or null. The
 * new window supersedes that hold, so it must take over every event it had not
 * recorded, not sent, or handed to Outpost too recently to have been delivered.
 */
async function unfinishedSince(
  tx: TenantTx,
  destinationId: string,
  disabledAt: Date,
): Promise<Date | null> {
  const [previous] = await latestHold(tx, destinationId);
  if (!previous || previous.choice === 'skip' || previous.resolvedAt) return null;
  // Nothing recorded yet, or part-way through one commit.
  if (previous.recordedThroughSeq === null || previous.recordingSeq !== null) return previous.since;
  const row = (
    await tx.execute<{ at: string | Date | null }>(sql`
    select least(
      -- Events are stamped before their commit is: the caller's lookback covers the difference.
      (select c.created_at from event_commits c
       where c.workspace_id = ${tx.workspaceId}::uuid and c.seq > ${previous.recordedThroughSeq}::bigint
       order by c.seq limit 1) - ${`${OBSERVED_FLOOR_MS} milliseconds`}::interval,
      (select min(e.created_at) from destination_held_deliveries d
       join outbound_events e on e.workspace_id = d.workspace_id and e.id = d.event_id
       where d.workspace_id = ${tx.workspaceId}::uuid and d.hold_id = ${previous.id}
         and (d.state in ('held', 'cancelled', 'sending')
           -- Accepted, then dropped by this disable before the first attempt.
           -- A later try than the first may be the one that was accepted.
           or (d.state in ('published', 'skipped')
             and d.first_sent_at >= ${new Date(disabledAt.getTime() - RESEND_SPAN_MS - OBSERVED_FLOOR_MS)})))
    ) as at`)
  ).rows[0]?.at;
  return row ? new Date(Math.max(new Date(row).getTime(), previous.since.getTime())) : null;
}
async function windowFor(
  tx: TenantTx,
  d: DestinationView,
  now: Date,
  /** We made this disable, just now. */
  observed = false,
) {
  const existing = await findHold(tx, d);
  if (existing) return existing;
  const disabledAt = new Date(d.disabledAt as string);
  const skippedAt = await lastSkip(tx, d.id);
  // A skip is final for everything recorded before it, whatever this window holds.
  const after = (since: Date) =>
    skippedAt && skippedAt.getTime() > since.getTime() ? skippedAt : since;
  if (!observed) {
    // Current unpublished rows cannot reconstruct the queue at a past disable:
    // accepted events have already left that query even without any attempt.
    // Neither prompt discovery nor a fixed floor bounds the remote queue age.
    // Use our retention clock, not a difference between unsynchronised clocks;
    // a future remote disabledAt must not shrink the eligible local window.
    return {
      destinationId: d.id,
      disabledAt,
      since: after(
        new Date(Math.max(now.getTime() - HELD_MS, d.createdAt ? Date.parse(d.createdAt) : 0)),
      ),
      topics: d.topics,
    };
  }
  const queuedAt = new Date(disabledAt.getTime() - OBSERVED_FLOOR_MS);
  const oldest = (
    await tx.execute<{ at: string | Date | null }>(sql`
      select least(
        (select min(created_at) from outbound_publications
         where published_at is null and unpublished_at is null and publish_stopped_at is null
           and created_at >= ${new Date(now.getTime() - HELD_MS)}),
        -- Published late and only just now: this disable drops what Outpost had
        -- not delivered yet, and the event itself is older than the lookback.
        -- The interval term is outbound_publications_late_idx's predicate.
        (select min(created_at) from outbound_publications
         where workspace_id = ${tx.workspaceId}::uuid and published_at >= ${queuedAt}
           and published_at - created_at > interval '15 minutes')
      ) as at
    `)
  ).rows[0]?.at;
  const owed = [
    oldest ? new Date(oldest) : null,
    await unfinishedSince(tx, d.id, disabledAt),
  ].flatMap((at) => (at ? [at.getTime()] : []));
  return {
    destinationId: d.id,
    disabledAt,
    since: after(
      heldSince(disabledAt, owed.length ? new Date(Math.min(...owed)) : null, now, d.createdAt),
    ),
    topics: d.topics,
  };
}
/** Failed attempts read per page, and the pages one window reads at most. */
const FAILED_PAGE = 100;
const FAILED_PAGES = 20;
/**
 * The delivery IDs whose last scheduled retry a disable can have dropped: they
 * failed within the retry schedule and have not been delivered since. Null when
 * there are too many to read.
 */
async function failedIds(
  client: EventsClient,
  workspaceId: string,
  destinationId: string,
  disabledAt: Date,
): Promise<string[] | null> {
  const query = { destinationId, since: new Date(disabledAt.getTime() - RETRY_SPAN_MS) };
  const owed = new Set<string>();
  const checked = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < FAILED_PAGES; page++) {
    const failed = await client.attempts(workspaceId, {
      ...query,
      status: 'failed',
      oldestFirst: true,
      pageLimit: FAILED_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    const eventIds = [...new Set(failed.attempts.map((a) => a.eventId))].filter(
      (id) => !checked.has(id),
    );
    if (eventIds.length) {
      const attempts = await eventAttempts(
        client,
        workspaceId,
        destinationId,
        eventIds,
        query.since,
        'success',
      );
      const delivered = new Set(attempts.map((a) => a.eventId));
      for (const id of eventIds) {
        checked.add(id);
        if (!delivered.has(id)) owed.add(id);
      }
    }
    if (!failed.nextCursor || failed.nextCursor === cursor) return [...owed];
    cursor = failed.nextCursor;
  }
  return null;
}
/**
 * Open a window back to the oldest event with a failure it owes. The event can
 * be much older than its failure: ordinary publishing was behind, or an earlier
 * catch-up sent it.
 * The job and the enable do this, not the disable: switching a destination off
 * must not wait for delivery history. A history that can't be read fails the
 * page, which runs again; catch-up needs the same history to know what was
 * delivered.
 */
async function withFailures(
  run: TenantRunner,
  client: EventsClient,
  hold: Hold,
  now: Date,
): Promise<{ hold: Hold; owed: string[] }> {
  const { workspaceId, destinationId, disabledAt } = hold;
  const started = hold.recordedThroughSeq !== null || hold.recordingSeq !== null;
  // A failure from just before the disable can reach the history after the
  // first page has run, so look again until none can still be on its way.
  if (hold.choice === 'skip' || (started && now.getTime() > disabledAt.getTime() + HISTORY_LAG_MS))
    return { hold, owed: [] };
  const limit = disabledAt.getTime() - HELD_MS;
  // The window already reaches as far back as any window can.
  if (hold.since.getTime() <= limit) return { hold, owed: [] };
  const ids = await failedIds(client, workspaceId, destinationId, disabledAt);
  if (ids && !ids.length) return { hold, owed: [] };
  // Nothing recorded before the destination existed was ever owed to it.
  const { createdAt } = await client.destination(workspaceId, destinationId);
  return run(async (tx) => {
    const owed = [
      ...new Set(
        (ids ?? []).flatMap((id) => {
          const event = (heldOriginalId(id) ?? id).replace(/\.commonroom$/, '');
          return z.uuid().safeParse(event).success ? [event] : [];
        }),
      ),
    ];
    const oldest = ids
      ? (
          await tx.execute<{ at: string | Date | null }>(sql`
          select min(e.created_at) as at from outbound_events e
          where e.workspace_id = ${workspaceId}::uuid
            and e.id = any(${sql.param(owed)}::uuid[])`)
        ).rows[0]?.at
      : new Date(limit);
    if (!oldest) return { hold, owed };
    const since = new Date(
      Math.max(
        new Date(oldest).getTime(),
        limit,
        createdAt ? Date.parse(createdAt) : 0,
        (await lastSkip(tx, destinationId))?.getTime() ?? 0,
      ),
    );
    if (since >= hold.since) return { hold, owed };
    const [saved] = await tx
      .update(holds)
      // The wider window is recorded again from its start; receipts that are
      // there already stay as they are.
      .set({
        since,
        recordedThroughSeq: null,
        recordedThroughId: null,
        recordingSeq: null,
        recordingId: null,
        recordedThroughCreatedAt: null,
      })
      .where(and(eq(holds.id, hold.id), sql`${holds.since} > ${since}::timestamptz`))
      .returning();
    return { hold: saved ?? hold, owed };
  });
}
export async function destinationWithHeld<T extends DestinationView>(
  run: TenantRunner,
  d: T,
  now = new Date(),
  /** Events with a failed delivery that this disable may have cut short. */
  owed: readonly string[] = [],
): Promise<T> {
  if (!d.disabledAt || d.id.startsWith('cr_')) return { ...d, held: null };
  const held = await run(async (tx) => {
    const window = await windowFor(tx, d, now);
    const workspace = tx.workspaceId;
    const since = new Date(Math.max(window.since.getTime(), now.getTime() - HELD_MS));
    // Read the database clock once, in this statement's snapshot. A volatile
    // clock_timestamp() beside every event would not bound an index scan.
    const range = sql`e.workspace_id = ${workspace}::uuid
      and e.created_at >= ${since} and e.created_at < (select until from bounds)`;
    // An earlier window may have left a retry to Outpost that this disable then
    // dropped: such an event is owed again.
    const notOwed = sql`h.event_id <> all(${sql.param([...owed])}::uuid[]) and not exists (
      select 1 from destination_held_deliveries p
      where p.workspace_id = h.workspace_id and p.event_id = h.event_id
        and p.hold_id = ${'id' in window ? window.id : null}::uuid
        and p.state in ('held', 'cancelled', 'sending'))`;
    const unattempted = sql`not exists (
      select 1 from destination_held_deliveries h
      where h.workspace_id = ${workspace}::uuid and h.destination_id = ${d.id}
        and h.state = 'attempted' and h.event_id = e.id and ${notOwed})`;
    // The sink walk index orders rows by creation time. A separate
    // first-row probe for each absent topic could walk the entire window
    // repeatedly. Get the minimum with the count and only seek again if an
    // attempt in this window could have excluded that event.
    const topics = topicPredicate(window.topics);
    const row = (
      await tx.execute<{ count: number; oldestAt: string | null }>(sql`
      with bounds as materialized (
        select greatest(${now}::timestamptz, clock_timestamp()) as until
      ), attempted as materialized (
        -- A native and compatibility receipt, or two disable windows, must
        -- subtract the event only once. Published receipts do not subtract it.
        select distinct h.event_id from destination_held_deliveries h
        where h.workspace_id = ${workspace}::uuid and h.destination_id = ${d.id}
          and h.state = 'attempted' and ${notOwed}
      ), totals as materialized (
        select count(*) as candidates, min(e.created_at) as oldest
        from outbound_events e where ${range} and ${topics}
      ), excluded as materialized (
        select count(*) as n, min(matched.created_at) as first_attempted
        from attempted a cross join lateral (
          -- Probe the window by attempted ID.
          select e.created_at from outbound_events e
          where e.id = a.event_id and ${range} and ${topics}
          offset 0
        ) matched
      )
      select (candidates - n)::integer as count,
        case when candidates = n then null
             when n = 0 or first_attempted > oldest then oldest::text
             else (select e.created_at::text from outbound_events e
                   where ${range} and ${topics} and ${unattempted}
                   order by e.created_at, e.id limit 1)
        end as "oldestAt"
      from totals cross join excluded
    `)
    ).rows[0];
    return {
      count: row?.count ?? 0,
      oldestAt: row?.oldestAt ? new Date(row.oldestAt).toISOString() : null,
      keepHours: 72 as const,
    };
  });
  return { ...d, held };
}
async function retainWindow(
  run: TenantRunner,
  d: DestinationView,
  now: Date,
  observed = false,
): Promise<Hold> {
  return run(async (tx) => {
    const window = await windowFor(tx, d, now, observed);
    await tx.insert(holds).values(window).onConflictDoNothing();
    const saved = await findHold(tx, d);
    if (!saved) throw new Error('Held destination window was not retained');
    return saved;
  });
}
async function audit(
  tx: TenantTx,
  actor: Actor,
  action: string,
  destinationId: string,
  detail: Record<string, unknown> = {},
) {
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action,
    subjects: { destinationId, ...detail },
  });
}

/** Hold the mutex across remote calls, but commit the decision in a separate
 * tenant transaction so a failed filter/enable remains recoverable. The mutex
 * transaction never reads a hold: lock ordering stays destination then hold. */
function withDestinationLock<T>(
  run: TenantRunner,
  workspaceId: string,
  id: string,
  fn: () => Promise<T>,
): Promise<T> {
  return run(async (tx) => {
    // Share the external-checkout budget used by credential refreshes: reserve
    // the mutex connection and its independent decision writer, without waiting
    // while checked out. Distinct destinations must not exhaust the pool either.
    const guard = tx.tryReserveCredentialRefresh?.();
    const writer = guard === null ? null : tx.tryReserveCredentialRefresh?.();
    try {
      if (guard === null || writer === null)
        throw new DestinationConfigError(
          'Destination changes are busy.',
          'Retry shortly; destination changes need two database connections.',
        );
      // A waiting lock must not occupy the holder's decision-writing connection.
      const lock = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(20261209, hashtext(${`${workspaceId.toLowerCase()}:${id}`})) as locked`,
      );
      if (!lock.rows[0]?.locked)
        throw new DestinationConfigError(
          'A destination change is already in progress.',
          'Retry after that change completes.',
        );
      return await fn();
    } finally {
      writer?.();
      guard?.();
    }
  });
}

async function enableHeld(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  hold: Hold,
  actor: Actor,
  recovered = false,
): Promise<DestinationView> {
  // Never round-trip decided_at through a millisecond Date, including recovery.
  const decidedAt = await run(async (tx) => {
    await tx
      .update(holds)
      .set({ decidedAt: sql`coalesce(${holds.decidedAt}, now())` })
      .where(eq(holds.id, hold.id));
    return (
      await tx
        .select({ at: publicationTimestamp(holds.decidedAt) })
        .from(holds)
        .where(eq(holds.id, hold.id))
    )[0]?.at;
  });
  if (!decidedAt) throw new Error('Held destination decision has no timestamp');
  // Earlier skip decisions on this destination: the only unmarked fences that
  // are provably Datum's (written by builds before the ownership marker).
  const ownedFences = await run(async (tx) =>
    (
      await tx
        .select({ at: publicationTimestamp(holds.decidedAt) })
        .from(holds)
        .where(
          and(
            eq(holds.destinationId, hold.destinationId),
            eq(holds.choice, 'skip'),
            sql`${holds.decidedAt} is not null`,
          ),
        )
    ).flatMap((row) => (row.at ? [row.at] : [])),
  );
  await client.setDestinationFence(
    workspaceId,
    hold.destinationId,
    // A skip is final: a later catch-up keeps the latest skip's fence.
    // Fixed-width UTC strings sort in time order.
    hold.choice === 'deliver' ? ([...ownedFences].sort().at(-1) ?? null) : decidedAt,
    ownedFences,
  );
  const result = await client.setDestinationEnabled(workspaceId, hold.destinationId, true);
  await run(async (tx) => {
    await tx
      .update(holds)
      // Database clock: recordPage compares it with event created_at, so an
      // app clock behind the database would leave late events out of catch-up.
      .set({ enabledAt: sql`clock_timestamp()` })
      .where(and(eq(holds.id, hold.id), sql`${holds.enabledAt} is null`));
    // Enabled with nothing held, and so without a choice to record.
    if (hold.choice === 'skip' || hold.selectedCount !== 0)
      await audit(
        tx,
        actor,
        hold.choice === 'deliver'
          ? 'destination.held_delivery_requested'
          : 'destination.held_skipped',
        hold.destinationId,
        { count: hold.selectedCount, holdId: hold.id, ...(recovered ? { recovered: true } : {}) },
      );
    await audit(
      tx,
      actor,
      'destination.enabled',
      hold.destinationId,
      recovered ? { recovered: true } : {},
    );
  });
  return { ...result, held: null };
}

/** Persist the decision before the external mutation: the sweep repairs a crashed request. */
export async function setDestinationHeld(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  id: string,
  enabled: boolean,
  actor: Actor,
  choice?: 'deliver' | 'skip',
  now = () => new Date(),
): Promise<DestinationView> {
  return withDestinationLock(run, workspaceId, id, async () => {
    const current = await client.destination(workspaceId, id);
    if (!enabled) {
      if (current.archivedAt) return destinationWithHeld(run, current, now());
      const disabled = current.disabledAt
        ? current
        : await client.setDestinationEnabled(workspaceId, id, false);
      await retainWindow(run, disabled, now(), !current.disabledAt);
      await run((tx) => audit(tx, actor, 'destination.disabled', id));
      return destinationWithHeld(run, disabled, now());
    }
    if (!current.disabledAt) return { ...current, held: null };
    // A refused enable must leave no decision behind: a saved one can't be
    // changed, and the sweep would apply it once the destination is corrected.
    await client.assertDestinationEnableable?.(workspaceId, id);
    // Common Room compatibility destinations keep no windows.
    if (id.startsWith('cr_')) {
      const result = await client.setDestinationEnabled(workspaceId, id, true);
      await run((tx) => audit(tx, actor, 'destination.enabled', id));
      return { ...result, held: null };
    }
    let hold = await retainWindow(run, current, now());
    let view = await destinationWithHeld(run, current, now());
    // Failures still owed are sent too, so ask about them: the job that opens
    // the window back to them may not have run yet. A delivery history that
    // cannot be read must not keep the destination off; the job reads it again
    // before it delivers.
    if (choice === undefined && !hold.choice) {
      const found = await withFailures(run, client, hold, now()).catch(() => null);
      if (found) {
        hold = found.hold;
        view = await destinationWithHeld(run, current, now(), found.owed);
      }
    }
    const count = view.held?.count ?? 0;
    if (count > 0 && choice === undefined) {
      const age = Math.max(
        0,
        Math.floor((now().getTime() - Date.parse(view.held?.oldestAt ?? '')) / 60_000),
      );
      throw new DestinationConfigError(
        `Up to ${count} events were held while this destination was off (oldest ${age} minutes ago).`,
        'Choose held: "deliver" or held: "skip"; at a terminal use --held deliver or --held skip. Skip: events created while it was disabled are never delivered to it. A retry of an earlier event, already scheduled before you disabled it, may still complete. Events older than 72 hours will not be delivered.',
      );
    }
    const decided = await run(async (tx) => {
      const saved = (await tx.select().from(holds).where(eq(holds.id, hold.id)).for('update'))[0];
      if (saved?.choice && choice && saved.choice !== choice)
        throw new DestinationConfigError(
          'A held-event decision is already in progress.',
          'Retry the same held choice.',
        );
      // Nothing was held when we counted, so nobody was asked. Anything that
      // commits between that count and the enable is still owed: deliver it.
      const decision = saved?.choice ?? choice ?? 'deliver';
      await tx
        .update(holds)
        .set({
          choice: decision,
          selectedCount: count,
          nextScanAt: now(),
          decidedAt: sql`coalesce(${holds.decidedAt}, now())`,
        })
        .where(eq(holds.id, hold.id));
      return decision;
    });
    return enableHeld(
      run,
      client,
      workspaceId,
      { ...hold, choice: decided, selectedCount: count },
      actor,
    );
  });
}

/** One bounded event-ID-filtered history walk; never a destination-wide count scan. */
async function eventAttempts(
  client: EventsClient,
  workspaceId: string,
  destinationId: string,
  eventIds: string[],
  since: Date,
  status?: AttemptQuery['status'],
): Promise<AttemptView[]> {
  const found: AttemptView[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.attempts(workspaceId, {
      destinationId,
      eventIds,
      since,
      pageLimit: 1000,
      ...(status ? { status } : {}),
      ...(cursor ? { cursor } : {}),
    });
    for (const a of page.attempts)
      if (a.destinationId === destinationId && eventIds.includes(a.eventId)) found.push(a);
    if (page.nextCursor && page.nextCursor === cursor)
      throw new Error('Delivery history cursor did not advance');
    cursor = page.nextCursor;
  } while (cursor);
  return found;
}
/** Every id with any attempt at all, whatever its outcome. */
export async function attemptedIds(
  ...args: Parameters<typeof eventAttempts>
): Promise<Set<string>> {
  return new Set((await eventAttempts(...args)).map((a) => a.eventId));
}
/**
 * The ids Outpost has dealt with (`settled`): delivered, out of retries, or with
 * a retry still to come once the destination is on again. A failure whose retry
 * came due before that is not one of them, because Outpost dropped the retry.
 * `waiting` ids have a retry that came due so recently, or so close to the
 * enable, that it may have run without a trace yet. Once the doubt has passed, a
 * new attempt shows that it ran.
 */
export function settledIds(
  attempts: readonly AttemptView[],
  enabledAt: Date | null,
  now: Date,
): { settled: Set<string>; waiting: Set<string>; seen: Set<string> } {
  const settled = new Set<string>();
  const waiting = new Set<string>();
  const last = new Map<string, AttemptView>();
  for (const a of attempts) {
    // Without a time and a number there is no schedule to work out.
    if (a.status !== 'failed' || !a.time || !a.attemptNumber || a.attemptNumber >= LAST_ATTEMPT)
      settled.add(a.eventId);
    const previous = last.get(a.eventId);
    if (a.time && (!previous?.time || a.time > previous.time)) last.set(a.eventId, a);
  }
  if (enabledAt)
    for (const [id, a] of last) {
      if (settled.has(id)) continue;
      const due = Date.parse(a.time as string) + RETRY_BASE_MS * 2 ** ((a.attemptNumber ?? 1) - 1);
      if (due > enabledAt.getTime() + RETRY_DOUBT_MS) settled.add(id);
      else if (now.getTime() <= due + HISTORY_LAG_MS) waiting.add(id);
    }
  return { settled, waiting, seen: new Set(attempts.map((a) => a.eventId)) };
}
export function heldDeliveryId(holdId: string, eventId: string, topic: string): string {
  return `held_${holdId}_${eventId}${topic.startsWith('commonroom.') ? '.commonroom' : ''}`;
}
export function heldOriginalId(id: string): string | undefined {
  const value = /^held_[0-9a-f-]{36}_([0-9a-f-]{36})(\.commonroom)?$/.exec(id);
  return value && z.uuid().safeParse(value[1]).success ? `${value[1]}${value[2] ?? ''}` : undefined;
}

/**
 * Where a hold's first page starts. Commits are numbered under a per-workspace
 * lock and stamped at commit, so every commit holding a window event is
 * numbered after the last commit stamped before the window opens. Five
 * minutes of margin absorbs a database clock step.
 */
const FLOOR_MARGIN = '5 minutes';
/**
 * Records one page of the window as receipts, in commit order, and saves the
 * resume point with them. Late commits remain discoverable: they are numbered
 * after the head this page read.
 */
async function recordPage(run: TenantRunner, hold: Hold, now: Date): Promise<number> {
  return run(async (tx) => {
    // Every commit numbered at or below the head is visible (0161's lock), so
    // a commit that lands later is numbered after it: the resume point never
    // skips a late commit, and no page rescans the window from its start.
    const head = (
      await tx.execute<{ head: string | null }>(
        sql`select max(seq)::text as head from event_commits where workspace_id = ${hold.workspaceId}::uuid`,
      )
    ).rows[0]?.head;
    if (head === null || head === undefined) return 0;
    let floorSeq = hold.recordedThroughSeq ?? null;
    let floorId = hold.recordedThroughId ?? null;
    if (floorSeq === null) {
      // Order by the bigint column, not the text output: `order by seq`
      // would name the output column and sort '99' after '100'.
      const before = (
        await tx.execute<{ floor: string | null }>(sql`
        select c.seq::text as floor from event_commits c
        where c.workspace_id = ${hold.workspaceId}::uuid
          and c.created_at < ${hold.since}::timestamptz - ${FLOOR_MARGIN}::interval
        order by c.seq desc limit 1`)
      ).rows[0]?.floor;
      floorSeq = before ? Number(before) : 0;
      floorId = null;
    }
    // During a rolling upgrade, the previous worker reads (seq, id) in UUID
    // order. Its partial commit must be reread from the beginning. Conversely,
    // if it advanced past our saved page, ignore the stale time-ordered cursor.
    const firstSeq = floorId === null ? floorSeq + 1 : floorSeq;
    const within =
      floorId === null &&
      hold.recordingSeq === firstSeq &&
      hold.recordingId &&
      hold.recordedThroughCreatedAt
        ? sql`and (e.created_at, e.id) > (
          case when c.seq = ${firstSeq}::bigint then ${hold.recordedThroughCreatedAt}::timestamptz else '-infinity'::timestamptz end,
          case when c.seq = ${firstSeq}::bigint then ${hold.recordingId}::uuid else '00000000-0000-0000-0000-000000000000'::uuid end)`
        : sql``;
    const rows = (
      await tx.execute<{ id: string; topic: string; seq: string; createdAt: string }>(sql`
      select e.id, e.topic, c.seq::text as seq, e.created_at::text as "createdAt"
      from event_commits c
      cross join lateral (
        select e.id, e.topic, e.created_at from outbound_events e
        where e.workspace_id = ${hold.workspaceId}::uuid and e.commit_id = c.id
          and e.created_at >= ${hold.since}
          -- A JS Date truncates the last fraction of a millisecond before enable.
          -- A superseded window may have only the synthetic cutoff from the next disable.
          and e.created_at < ${hold.enabledAt ? sql`coalesce((select enabled_at from destination_holds where id = ${hold.id}), ${hold.enabledAt}::timestamptz)` : sql`greatest(${now}::timestamptz, clock_timestamp())`}
          ${within}
          and ${topicPredicate(hold.topics)}
        -- Bound each commit before the outer ordering: even a huge commit
        -- seeks in commit_created_idx and contributes at most one page.
        order by e.created_at, e.id limit ${HELD_PAGE}
      ) e
      where c.workspace_id = ${hold.workspaceId}::uuid
        and c.seq >= ${firstSeq}::bigint and c.seq <= ${head}::bigint
      order by c.seq, e.created_at, e.id limit ${HELD_PAGE}
    `)
    ).rows;
    // A full page resumes after its last row; a short one has seen every
    // commit up to the head. Saved with the receipts, in this transaction.
    const last = rows.length === HELD_PAGE ? rows.at(-1) : undefined;
    await tx
      .update(holds)
      .set(
        last
          ? {
              // UUID-only workers may take the next job. Expose only the
              // completed prefix to them, never an ID from creation order.
              recordedThroughSeq: Number(last.seq) - 1,
              recordedThroughId: null,
              recordingSeq: Number(last.seq),
              recordingId: last.id,
              recordedThroughCreatedAt: last.createdAt,
            }
          : {
              recordedThroughSeq: Number(head),
              recordedThroughId: null,
              recordingSeq: null,
              recordingId: null,
              recordedThroughCreatedAt: null,
            },
      )
      // A window opened further back meanwhile starts again from its beginning.
      .where(
        and(
          eq(holds.id, hold.id),
          sql`date_trunc('milliseconds', ${holds.since}) = ${hold.since}::timestamptz`,
        ),
      );
    const values = rows.flatMap((row) =>
      [row.topic, compat[row.topic]]
        .filter(
          (topic): topic is string =>
            !!topic &&
            (hold.topics.includes(topic) ||
              (hold.topics.includes('*') && !topic.startsWith('commonroom.'))),
        )
        .map((topic) => ({
          id: heldDeliveryId(hold.id, row.id, topic),
          holdId: hold.id,
          destinationId: hold.destinationId,
          eventId: row.id,
          topic,
          originalId: `${row.id}${topic.startsWith('commonroom.') ? '.commonroom' : ''}`,
        })),
    );
    if (values.length) await tx.insert(deliveries).values(values).onConflictDoNothing();
    return rows.length;
  });
}
type Outcomes = Partial<Record<Receipt['state'], string[]>>;
/** One transaction, one statement per state. */
async function setStates(run: TenantRunner, outcomes: Outcomes) {
  const entries = Object.entries(outcomes).filter(([, ids]) => ids?.length) as [
    Receipt['state'],
    string[],
  ][];
  if (!entries.length) return;
  await run(async (tx) => {
    // A manual recovery or another worker may have settled the receipt
    // while this page was reading history. Never rewind a terminal state.
    for (const [state, ids] of entries)
      await tx
        .update(deliveries)
        .set({ state })
        .where(
          and(
            inArray(deliveries.id, ids),
            inArray(deliveries.state, ['held', 'cancelled', 'sending']),
          ),
        );
  });
}
function add(outcomes: Outcomes, state: Receipt['state'], id: string) {
  const ids = outcomes[state] ?? [];
  ids.push(id);
  outcomes[state] = ids;
}
type HeldEvent = Awaited<ReturnType<typeof getEventRows>>[number];
interface HeldChunkOptions {
  manual?: boolean;
  stopped?: () => boolean;
  signal?: AbortSignal | undefined;
  window?: Hold;
}

function latestHold(tx: TenantTx, destinationId: string) {
  return tx
    .select()
    .from(holds)
    .where(eq(holds.destinationId, destinationId))
    .orderBy(sql`${holds.disabledAt} desc`)
    .limit(1);
}

/** Check the decision again after transport setup, before releasing any body.
 * A destination may now be enabled under a different hold and a new choice. */
async function readSendingEvents(
  run: TenantRunner,
  ready: Receipt[],
  now: () => Date,
  options: HeldChunkOptions,
) {
  if (!ready.length) return new Map<string, HeldEvent>();
  return run(async (tx) => {
    const window = options.window;
    if (window && (await latestHold(tx, window.destinationId))[0]?.id !== window.id) return null;
    if (options.signal?.aborted) return null;
    const rows = await getEventRows(tx, [...new Set(ready.map((r) => r.eventId))], true);
    if (options.signal?.aborted) return null;
    // The send clock starts in the same commit that releases the payloads.
    await tx
      .update(deliveries)
      .set({ firstSentAt: now() })
      .where(
        and(
          inArray(
            deliveries.id,
            ready.map((r) => r.id),
          ),
          isNull(deliveries.firstSentAt),
        ),
      );
    return new Map(rows.map((row) => [row.id, row]));
  });
}

let heldGate: Promise<void> = Promise.resolve();
/** Serialize held chunks within a process; FIFO, like the publication slots. */
async function withHeldGate<T>(fn: () => Promise<T>): Promise<T> {
  const previous = heldGate;
  let release!: () => void;
  heldGate = new Promise<void>((done) => {
    release = done;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // A reader may never arrive (its transport setup failed); never unhandled.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export async function deliverHeldReceipt(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  receipt: Receipt,
  now: () => Date,
  publicUrl?: string,
  manual = false,
): Promise<void> {
  await deliverHeldChunk(run, client, workspaceId, [receipt], now, publicUrl, { manual });
}

/**
 * Up to {@link HELD_CHUNK} sends with one claim, one destination check, one
 * locked event read and one result transaction, publishing concurrently in
 * between. A failed send leaves its receipt `sending` (its idempotency key is
 * stable) and is rethrown after its siblings' results are recorded.
 */
export async function deliverHeldChunk(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  receipts: Receipt[],
  now: () => Date,
  publicUrl?: string,
  options: HeldChunkOptions = {},
): Promise<boolean> {
  if (receipts.length === 0) return true;
  if (receipts.length > HELD_CHUNK)
    throw new Error(`Held chunks contain at most ${HELD_CHUNK} receipts`);
  return withHeldGate(async () => {
    await acquirePublicationSlots(receipts.length);
    try {
      // The gate and the slots may have waited behind other chunks: a job
      // cancelled or out of time meanwhile must not claim (publish.ts does the same).
      if (options.stopped?.() || options.signal?.aborted) return false;
      return await runHeldChunk(run, client, workspaceId, receipts, now, publicUrl, options);
    } finally {
      releasePublicationSlots(receipts.length);
    }
  });
}

async function runHeldChunk(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  receipts: Receipt[],
  now: () => Date,
  publicUrl: string | undefined,
  options: HeldChunkOptions,
): Promise<boolean> {
  const ids = receipts.map((r) => r.id);
  // A previously accepted send is never republished after its progress commit.
  const sending = await run(async (tx) => {
    const saved = new Map(
      (
        await tx
          .select()
          .from(deliveries)
          .where(inArray(deliveries.id, ids))
          .orderBy(deliveries.id)
          .for('update')
      ).map((r) => [r.id, r]),
    );
    const claimed: Receipt[] = [];
    const uncertain: string[] = [];
    for (const id of ids) {
      const row = saved.get(id);
      if (!row || !['held', 'cancelled', 'sending'].includes(row.state)) continue;
      if (row.firstSentAt && now().getTime() - row.firstSentAt.getTime() >= 55 * 60_000)
        uncertain.push(row.id);
      else claimed.push(row);
    }
    if (uncertain.length)
      await tx
        .update(deliveries)
        .set({ state: 'uncertain' })
        .where(inArray(deliveries.id, uncertain));
    // `firstSentAt` is stamped only for sends that reach their payload read
    // (below): a chunk that fails its destination check or transport setup
    // never left, and must not age into `uncertain` sixteen receipts at a time.
    if (claimed.length)
      await tx
        .update(deliveries)
        .set({ state: 'sending' })
        .where(
          inArray(
            deliveries.id,
            claimed.map((r) => r.id),
          ),
        );
    return claimed;
  });
  if (!sending.length) return true;
  // Once per chunk rather than per send: a disable during the chunk is still
  // caught by Outpost matching no enabled destination (recorded as skipped).
  for (const destinationId of new Set(sending.map((r) => r.destinationId))) {
    const destination = await client.destination(workspaceId, destinationId);
    if (destination.disabledAt || destination.archivedAt)
      throw new DestinationConfigError(
        'This destination is off again.',
        'Enable it and choose what to do with held events.',
      );
  }
  // Transport setup first, then one locked read; never hold a transaction
  // across provider I/O (the publication chunk's barrier, publish.ts).
  const ready = sending.map(() => deferred<void>());
  const reads = deferred<Map<string, HeldEvent> | null>();
  const arrived = new Set<string>();
  const sends = sending.map(async (saved, index) => {
    try {
      return await publishCurrent(
        client,
        workspaceId,
        async () => {
          arrived.add(saved.id);
          ready[index]?.resolve();
          const row = (await reads.promise)?.get(saved.eventId);
          if (!row || (!options.manual && row.createdAt.getTime() < now().getTime() - HELD_MS))
            return null;
          const data = row.redactedAt
            ? redactedEventPayload(row.payload, row.redactedAt)
            : row.payload;
          const rendered = saved.topic.startsWith('commonroom.')
            ? renderCommonRoom(row.topic, data, { publicUrl })
            : undefined;
          if (saved.topic.startsWith('commonroom.') && !rendered) return null;
          return {
            id: saved.id,
            workspaceId,
            destinationId: saved.destinationId,
            topic: saved.topic,
            occurredAt: row.occurredAt,
            createdAt: row.createdAtIso,
            data: rendered?.body ?? data,
          };
        },
        // The destination was just enabled: refresh the list once per chunk;
        // the rest share it (the cache's five-second bound, as live publishing).
        { freshDestinations: index === 0 },
      );
    } finally {
      // A failed setup must not strand the other sends at the barrier.
      ready[index]?.resolve();
    }
  });
  // Observe every send now: one that fails its transport setup rejects while
  // the others are still setting up or the read is in flight, and an
  // unobserved rejection across that I/O ends the process.
  const settled = Promise.allSettled(sends);
  await Promise.all(ready.map((r) => r.promise));
  let interrupted = false;
  try {
    const events = options.signal?.aborted
      ? null
      : await readSendingEvents(
          run,
          sending.filter((r) => arrived.has(r.id)),
          now,
          options,
        );
    interrupted = events === null || !!options.signal?.aborted;
    reads.resolve(interrupted ? null : events);
  } catch (error) {
    reads.reject(error);
  }
  const results = await settled;
  // No payload was released. Leave the receipts pending for the next page,
  // which will honor a superseding hold. Null here does not mean expired.
  if (interrupted) return false;
  const outcomes: Outcomes = {};
  let failure: unknown;
  results.forEach((result, index) => {
    const saved = sending[index] as Receipt;
    if (result.status === 'rejected')
      failure ??= result.reason ?? new Error('Held delivery failed');
    else if (result.value === null) add(outcomes, 'expired', saved.id);
    else if (!result.value) failure ??= new Error('Held delivery acceptance was not confirmed');
    else if (!result.value.duplicate && !result.value.destinationIds.includes(saved.destinationId))
      add(outcomes, 'skipped', saved.id);
    else add(outcomes, 'published', saved.id);
  });
  await setStates(run, outcomes);
  if (failure !== undefined) throw failure;
  return true;
}

/**
 * Which of these events can still wait to see whether they arrived, and whether
 * ordinary publishing handed them to Outpost. One that is about to expire can't.
 */
async function ableToWait(
  run: TenantRunner,
  ids: string[],
  now: Date,
): Promise<Map<string, boolean>> {
  if (!ids.length) return new Map();
  const { outboundPublications: p } = schema;
  const rows = await run((tx) =>
    tx
      .select({ id: p.id, published: sql<boolean>`${p.publishedAt} is not null` })
      .from(p)
      .where(
        and(
          inArray(p.id, ids),
          gt(p.createdAt, new Date(now.getTime() - HELD_MS + 3 * IN_FLIGHT_MS)),
        ),
      ),
  );
  return new Map(rows.map((row) => [row.id, row.published]));
}
/** A short slice; the durable window is also the enqueue outbox and recovery checkpoint. */
export async function processHeldPage(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  holdId: string,
  now: () => Date,
  publicUrl?: string,
  options: {
    signal?: AbortSignal | undefined;
    hosted?: boolean | undefined;
    /** The calling job's own slice: pages run back to back must share one budget. */
    sliceExpired?: (() => boolean) | undefined;
  } = {},
): Promise<boolean> {
  let hold = await run(
    async (tx) => (await tx.select().from(holds).where(eq(holds.id, holdId)))[0],
  );
  if (!hold || hold.resolvedAt) return false;
  const startedAt = now().getTime();
  const destinationId = hold.destinationId;
  const [latest] = await run((tx) => latestHold(tx, destinationId));
  // A later disable supersedes an earlier catch-up choice. It gets its own
  // prompt; an old deliver job must not override a newer skip decision.
  if (latest && latest.id !== hold.id)
    hold = { ...hold, choice: 'skip', enabledAt: hold.enabledAt ?? latest.disabledAt };
  // Move discovery past a failing window, so it cannot starve other tenants.
  await run((tx) =>
    tx
      .update(holds)
      .set({ nextScanAt: new Date(now().getTime() + 60_000) })
      .where(eq(holds.id, holdId))
      .then(() => undefined),
  );
  if (hold.choice && !hold.enabledAt) {
    const recoveredId = hold.id;
    const recovered = await withDestinationLock(run, workspaceId, destinationId, async () => {
      const [saved] = await run((tx) => latestHold(tx, destinationId));
      if (!saved || saved.id !== recoveredId) return undefined;
      if (saved.enabledAt) return saved;
      const current = await client.destination(workspaceId, destinationId);
      if (
        current.disabledAt &&
        new Date(current.disabledAt).getTime() !== saved.disabledAt.getTime()
      )
        return undefined;
      await enableHeld(run, client, workspaceId, saved, { type: 'system' }, true);
      const enabled = await run(
        async (tx) =>
          (
            await tx
              .select({ enabledAt: holds.enabledAt })
              .from(holds)
              .where(eq(holds.id, saved.id))
          )[0]?.enabledAt,
      );
      return { ...saved, enabledAt: enabled ?? now() };
    });
    if (!recovered) return false;
    hold = recovered;
  }

  if (!Object.keys(hold.prunedCounts).length)
    ({ hold } = await withFailures(run, client, hold, now()));
  // Somebody chose while the history was read, and the destination is not on
  // yet. Which retries were dropped depends on when it is.
  if (hold.choice && !hold.enabledAt) return false;
  // Manual recovery may reopen a partly pruned hold. Its summary is also a
  // durable scan fence: never recreate the receipts already compacted away.
  const recorded = Object.keys(hold.prunedCounts).length ? 0 : await recordPage(run, hold, now());
  const paused =
    hold.choice === 'deliver' &&
    options.hosted === true &&
    (await run((tx) => movementPaused(tx, true, now())));
  // Paused rows stay pending, so oldest-first alone would hide every
  // erasure behind the first full page until the pause lifts.
  // One index range per state (pending_idx), merged here: an IN list or an
  // OR across states would read and sort every pending receipt of the hold.
  const pendingStates: Receipt['state'][] = [
    'held',
    'sending',
    ...(hold.choice !== null ? (['cancelled'] as const) : []),
  ];
  const stopped = () =>
    !!options.signal?.aborted ||
    now().getTime() - startedAt >= HELD_SLICE_MS ||
    !!options.sliceExpired?.();
  /** Receipts this page has looked at already, when it had to look past some that wait. */
  const looked: string[] = [];
  const readPending = () =>
    run(async (tx) => {
      const ready = looked.length ? notInArray(deliveries.id, looked) : undefined;
      const queries = [
        ...pendingStates.map((state) =>
          tx
            .select()
            .from(deliveries)
            .where(
              and(
                eq(deliveries.workspaceId, workspaceId),
                eq(deliveries.holdId, holdId),
                eq(deliveries.state, state),
                ready,
              ),
            )
            .orderBy(deliveries.createdAt, deliveries.id)
            .limit(HELD_PAGE),
        ),
        // Paused rows stay pending, so oldest-first alone would hide every
        // erasure behind the first full page until the pause lifts.
        ...(paused
          ? pendingStates.map((state) =>
              tx
                .select()
                .from(deliveries)
                .where(
                  and(
                    eq(deliveries.workspaceId, workspaceId),
                    eq(deliveries.holdId, holdId),
                    eq(deliveries.state, state),
                    sql`${deliveries.topic} = 'member.redacted'`,
                    ready,
                  ),
                )
                .orderBy(deliveries.createdAt, deliveries.id)
                .limit(HELD_PAGE),
            )
          : []),
      ];
      // One connection: one statement at a time.
      const ranges: Receipt[][] = [];
      for (const query of queries) ranges.push(await query);
      const unique = new Map(ranges.flat().map((r) => [r.id, r]));
      const redacted = (r: Receipt) => (paused && r.topic === 'member.redacted' ? 0 : 1);
      return [...unique.values()]
        .sort(
          (a, b) =>
            redacted(a) - redacted(b) ||
            a.createdAt.getTime() - b.createdAt.getTime() ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .slice(0, HELD_PAGE);
    });
  const outcomes: Outcomes = {};
  let pending: Receipt[] = [];
  const unseen: Receipt[] = [];
  let undecided = 0;
  let decided = 0;
  // Receipts that may have been delivered without a trace yet stay pending for a
  // later page. Look past them, or they would hide the ready ones behind them.
  do {
    pending = await readPending();
    // A second disable window must also recognize attempts from earlier catch-ups.
    const aliases = pending.length
      ? await run(
          async (tx) =>
            // The lateral boundary keeps the event probes inside each hold. A
            // semi-join can instead read every receipt and filter by event later.
            (
              await tx.execute<{ id: string; eventId: string; topic: string; sent: boolean }>(sql`
          select a.id, a.event_id as "eventId", a.topic, a.first_sent_at is not null as sent
          from destination_holds h
          cross join lateral (
            select d.id, d.event_id, d.topic, d.first_sent_at from destination_held_deliveries d
            where d.workspace_id = ${workspaceId}::uuid and d.hold_id = h.id
              and d.destination_id = ${hold.destinationId}
              and d.event_id = any(${sql.param([...new Set(pending.map((r) => r.eventId))])}::uuid[])
            offset 0
          ) a
          where h.workspace_id = ${workspaceId}::uuid and h.destination_id = ${hold.destinationId}
        `)
            ).rows,
        )
      : [];
    const { settled, waiting, seen } = pending.length
      ? settledIds(
          await eventAttempts(
            client,
            workspaceId,
            hold.destinationId,
            [...new Set([...pending.map((r) => r.originalId), ...aliases.map((r) => r.id)])],
            // Attempt times are Outpost's, the window's start is ours.
            new Date(hold.since.getTime() - OBSERVED_FLOOR_MS),
          ),
          hold.enabledAt,
          now(),
        )
      : { settled: new Set<string>(), waiting: new Set<string>(), seen: new Set<string>() };
    // Handed to Outpost just before the disable, and no word of it yet.
    const recent =
      hold.choice === 'deliver' && now().getTime() < hold.disabledAt.getTime() + IN_FLIGHT_MS;
    const able = recent
      ? await ableToWait(run, [...new Set(pending.map((r) => r.eventId))], now())
      : new Map<string, boolean>();
    const inFlight = (receipt: Receipt) =>
      able.has(receipt.eventId) &&
      ((able.get(receipt.eventId) && !seen.has(receipt.originalId)) ||
        aliases.some(
          (a) =>
            a.sent &&
            a.id !== receipt.id &&
            a.eventId === receipt.eventId &&
            a.topic === receipt.topic &&
            !seen.has(a.id),
        ));
    undecided = 0;
    for (const receipt of pending) {
      looked.push(receipt.id);
      const isIn = (ids: Set<string>) =>
        ids.has(receipt.originalId) ||
        aliases.some(
          (a) => a.eventId === receipt.eventId && a.topic === receipt.topic && ids.has(a.id),
        );
      if (isIn(settled)) {
        add(outcomes, 'attempted', receipt.id);
        decided++;
      } else if (hold.choice === 'deliver' && (isIn(waiting) || inFlight(receipt))) {
        // A skip sends nothing, so it can't repeat and never waits.
        undecided++;
      } else {
        unseen.push(receipt);
        decided++;
      }
    }
    // With a slow history, send what is ready before the slice ends.
  } while (
    pending.length === HELD_PAGE &&
    undecided &&
    decided < HELD_PAGE &&
    (!unseen.length || now().getTime() - startedAt < HELD_SLICE_MS / 3) &&
    !stopped()
  );
  // Only senders need a body. Other paths check expiry from timestamps alone.
  const events =
    (hold.choice === 'deliver' && !paused) || !unseen.length
      ? null
      : await run(async (tx) => {
          const { outboundEvents } = schema;
          const rows = await tx
            .select({ id: outboundEvents.id, createdAt: outboundEvents.createdAt })
            .from(outboundEvents)
            .where(
              inArray(
                outboundEvents.id,
                unseen.map((r) => r.eventId),
              ),
            );
          return new Map(rows.map((r) => [r.id, r]));
        });
  const send: Receipt[] = [];
  for (const receipt of unseen) {
    if (events) {
      const row = events.get(receipt.eventId);
      if (!row || row.createdAt.getTime() < now().getTime() - HELD_MS) {
        add(outcomes, 'expired', receipt.id);
        continue;
      }
    }
    if (!hold.choice) add(outcomes, 'cancelled', receipt.id);
    else if (hold.choice === 'skip') add(outcomes, 'skipped', receipt.id);
    else if (!paused || receipt.topic === 'member.redacted') send.push(receipt);
  }
  await setStates(run, outcomes);
  let yielded = false;
  for (let i = 0; i < send.length; i += HELD_CHUNK) {
    const chunk = send.slice(i, i + HELD_CHUNK);
    if (
      stopped() ||
      !(await deliverHeldChunk(run, client, workspaceId, chunk, now, publicUrl, {
        stopped,
        signal: options.signal,
        window: hold,
      }))
    ) {
      yielded = true;
      break;
    }
  }
  const fullPage =
    pending.length === HELD_PAGE &&
    decided > 0 &&
    (!paused || pending.every((receipt) => receipt.topic === 'member.redacted'));
  const more = yielded || recorded === HELD_PAGE || fullPage;
  // Keep scanning for late commits for 72 hours after enable. Resolve only
  // after every recorded receipt has left the automatic-work states; a
  // pause must not turn pending work into a completed hold.
  await run(async (tx) => {
    // Serialize resolution with manual recovery and the retention sweeper.
    await tx.select({ id: holds.id }).from(holds).where(eq(holds.id, holdId)).for('update');
    // Separate equality ranges also make the empty check cheap after millions
    // of receipts have been published. Stop at the first unfinished state.
    let unsettled = false;
    for (const state of ['held', 'sending', 'cancelled'] as const) {
      const rows = await tx
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(
          and(
            eq(deliveries.workspaceId, workspaceId),
            eq(deliveries.holdId, holdId),
            eq(deliveries.state, state),
          ),
        )
        .limit(1);
      if (rows.length) {
        unsettled = true;
        break;
      }
    }
    const resolved =
      !more && !unsettled && hold.enabledAt && now().getTime() - hold.enabledAt.getTime() > HELD_MS;
    await tx
      .update(holds)
      .set({
        ...(resolved ? { resolvedAt: now() } : {}),
        nextScanAt: resolved
          ? sql`'infinity'::timestamptz`
          : new Date(now().getTime() + (more ? 5_000 : 60_000)),
      })
      .where(eq(holds.id, holdId));
  });
  return more;
}

function receiptAttempt(row: Receipt): AttemptView {
  return {
    id: row.id.replace(/\.commonroom$/, '_cr'),
    eventId: row.id,
    originalEventId: row.eventId,
    destinationId: row.destinationId,
    topic: row.topic,
    status: 'failed',
    deliveryStatus:
      row.state === 'cancelled'
        ? 'held'
        : row.state === 'sending' || row.state === 'published'
          ? 'pending'
          : 'skipped',
    reason:
      row.state === 'cancelled'
        ? 'Cancelled by disable; held for up to 72 hours.'
        : row.state === 'uncertain'
          ? 'Delivery acceptance is uncertain; inspect history before retrying.'
          : row.state === 'published'
            ? 'Accepted for delivery; see delivery attempts for the outcome.'
            : `Held delivery ${row.state}.`,
    code: row.state === 'cancelled' ? 'cancelled_by_disable' : `held_${row.state}`,
    time: row.createdAt.toISOString(),
    attemptNumber: null,
    manual: false,
  };
}
const historyCursor = z.object({ at: z.string(), id: z.string() });
export async function heldAttempts(tx: TenantTx, query: AttemptQuery) {
  if (query.status === 'success' || query.destinationId?.startsWith('sub_'))
    return { attempts: [] };
  let cursor: z.infer<typeof historyCursor> | undefined;
  if (query.cursor) {
    try {
      cursor = historyCursor.parse(
        JSON.parse(Buffer.from(query.cursor.replace(/^hd_/, ''), 'base64url').toString()),
      );
    } catch {
      throw new DestinationConfigError(
        'Invalid held delivery cursor.',
        'Restart from the first page.',
      );
    }
  }
  const rows = (
    await tx.execute<
      Omit<Receipt, 'firstSentAt' | 'createdAt'> & {
        firstSentAt: string | Date | null;
        createdAt: string | Date;
        cursorAt: string;
      }
    >(sql`
    select id, workspace_id as "workspaceId", hold_id as "holdId", destination_id as "destinationId",
      event_id as "eventId", topic, original_id as "originalId", state, first_sent_at as "firstSentAt", created_at as "createdAt", created_at::text as "cursorAt"
    from destination_held_deliveries where state not in ('held', 'attempted')
      ${query.destinationId ? sql`and destination_id = ${query.destinationId}` : sql``}
      ${query.eventId ? sql`and (id = ${query.eventId} or original_id = ${query.eventId})` : sql``}
      ${query.since ? sql`and created_at >= ${eventCutoff(query.since, 'ceil')}::timestamptz` : sql``}
      ${cursor ? sql`and (created_at, id) < (${cursor.at}::timestamptz, ${cursor.id})` : sql``}
    order by created_at desc, id desc limit 20
  `)
  ).rows.map((row): Receipt & { cursorAt: string } => ({
    ...row,
    firstSentAt: row.firstSentAt === null ? null : new Date(row.firstSentAt),
    createdAt: new Date(row.createdAt),
  }));
  const last = rows.at(-1);
  return {
    attempts: rows.map(receiptAttempt),
    ...(rows.length === 20 && last
      ? {
          nextCursor: `hd_${Buffer.from(JSON.stringify({ at: last.cursorAt, id: last.id })).toString('base64url')}`,
        }
      : {}),
  };
}
export async function heldAttempt(
  tx: TenantTx,
  id: string,
  destinationId?: string,
): Promise<AttemptView> {
  const row = (
    await tx
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, id.replace(/_cr$/, '.commonroom')))
  )[0];
  if (!row || (destinationId && destinationId !== row.destinationId))
    throw new DestinationConfigError(
      'Held delivery not found.',
      'List delivery attempts in this workspace.',
    );
  return receiptAttempt(row);
}

/** Individual recovery uses the same tenant ledger and erasure guard as batch catch-up. */
export async function retryHeldDelivery(
  run: TenantRunner,
  client: EventsClient,
  workspaceId: string,
  eventId: string,
  destinationId: string,
  actor: Actor,
  now = () => new Date(),
): Promise<{ success: boolean } | undefined> {
  const receipt = await run(
    async (tx) =>
      (
        await tx
          .select()
          .from(deliveries)
          .where(
            and(
              eq(deliveries.destinationId, destinationId),
              sql`(${deliveries.id} = ${eventId} or ${deliveries.originalId} = ${eventId})`,
            ),
          )
          .orderBy(sql`${deliveries.createdAt} desc`)
          .limit(1)
      )[0],
  );
  if (!receipt) return undefined;
  const hold = await run(
    async (tx) => (await tx.select().from(holds).where(eq(holds.id, receipt.holdId)))[0],
  );
  if (hold?.choice === 'skip')
    throw new DestinationConfigError(
      'This hold was skipped; that decision is final.',
      'Only events from an unskipped hold can be retried.',
    );
  const check = () => run((tx) => assertEventRetryable(tx, receipt.originalId));
  await check();
  const destination = await client.destination(workspaceId, destinationId);
  if (destination.disabledAt)
    throw new DestinationConfigError(
      'This destination is disabled.',
      'Enable the destination with held: "deliver" or held: "skip" first.',
    );
  const seen = await attemptedIds(
    client,
    workspaceId,
    destinationId,
    [receipt.id, receipt.originalId],
    new Date(0),
  );
  if (seen.has(receipt.id) || seen.has(receipt.originalId)) {
    await client.retry(
      workspaceId,
      seen.has(receipt.id) ? receipt.id : receipt.originalId,
      destinationId,
      check,
    );
  } else {
    // Explicit retry authorizes another try after an uncertain acceptance.
    // A confirmed accepted publish is left to its existing delivery task.
    if (receipt.state === 'published')
      throw new DestinationConfigError(
        'Delivery is already accepted and has no recorded attempt yet.',
        'Wait for its delivery attempt. If another disable interrupted delivery, enable with held: "deliver" to recover that disable window.',
      );
    await run(async (tx) => {
      // Same lock order as retention: a manual recovery reopens the hold
      // before changing its receipt, so it receives a fresh retention period.
      await tx
        .select({ id: holds.id })
        .from(holds)
        .where(eq(holds.id, receipt.holdId))
        .for('update');
      const updated = await tx
        .update(deliveries)
        .set({ state: 'held', firstSentAt: null })
        // Catch-up may have settled the receipt since we read it: never rewind that.
        .where(and(eq(deliveries.id, receipt.id), eq(deliveries.state, receipt.state)))
        .returning({ id: deliveries.id });
      if (
        !updated.length &&
        (
          await tx
            .select({ id: deliveries.id })
            .from(deliveries)
            .where(eq(deliveries.id, receipt.id))
        ).length
      )
        throw new DestinationConfigError(
          'This held delivery changed while you retried it.',
          'Check its current state in the delivery history, then retry if it still needs it.',
        );
      if (!updated.length)
        throw new DestinationConfigError(
          'This held delivery has expired from history.',
          'Inspect the destination delivery history before retrying the original event.',
        );
      await tx
        .update(holds)
        .set({ resolvedAt: null, nextScanAt: now() })
        .where(eq(holds.id, receipt.holdId));
    });
    await deliverHeldReceipt(
      run,
      client,
      workspaceId,
      { ...receipt, state: 'held', firstSentAt: null },
      now,
      undefined,
      true,
    );
  }
  await run((tx) =>
    audit(tx, actor, 'destination.delivery_retried', destinationId, { eventId: receipt.eventId }),
  );
  return { success: true };
}

/** Catch auto-disables too. Identifier-only workspace discovery; tenant work stays local. */
export async function discoverDestinationHolds(
  db: TenantDb,
  client: EventsClient,
  after?: string,
  now = () => new Date(),
): Promise<string | undefined> {
  if (!client.disabledDestinations) return undefined;
  const rows = await db.sweeper(
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
    select id from workspaces ${after ? sql`where id > ${after}::uuid` : sql``} order by id limit 10
  `)
      ).rows,
  );
  const started = now().getTime();
  let last = after;
  for (const row of rows) {
    for (const destination of await client.disabledDestinations(row.id)) {
      await retainWindow((fn) => db.tenant(row.id, fn), destination, now());
    }
    last = row.id;
    if (now().getTime() - started >= 10_000) return last;
  }
  return rows.length === 10 ? last : undefined;
}
