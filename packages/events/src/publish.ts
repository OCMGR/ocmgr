/**
 * Publishing one recorded event to Outpost, idempotently.
 *
 * The function is deliberately small and takes the client as an argument,
 * because it is the thing three callers share: the `events.publish` job, the
 * `ocmgr events publish` recovery command, and the tests. Its contract is
 * one sentence — *publishing the same event id twice results in one event at
 * every destination, and one `published_at`* — and it is kept by two things
 * working together:
 *
 * 1. **Outpost dedupes on our id.** `outbound_events.id` is passed as the
 *    event's `id`, which Outpost treats as an idempotency key.
 * 2. **We check first.** A row that already has `published_at` is skipped
 *    without a network call at all, so the common case of a duplicate job
 *    costs one indexed read.
 *
 * The transaction boundary is per step rather than per publish, for the same
 * reason `route.deliver` is a system job (`packages/engine/src/routing-jobs.ts`):
 * a handler whose middle step is a network call must not hold a pooled
 * connection under a 30-second statement timeout for as long as somebody else's
 * service feels like taking.
 */

import { schema, type TenantTx } from '@ocmgr/db';
import { metricsEnabled, recordMetric, tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { and, eq, gt, sql } from 'drizzle-orm';
import { renderCommonRoom } from './commonroom.js';
import {
  attemptPublishChunk,
  eventPosition,
  eventPositions,
  getEvent,
  markAttempted,
  markFailed,
  markFailedChunk,
  markPublished,
  markPublishedChunk,
  positionAfter,
} from './log.js';
import { type OutboxReceipt, publishTracked, recordOutboxReceipts } from './outbox-publish.js';
import { type EventsClient, OutpostPublishError } from './outpost.js';
import { redactedEventPayload } from './redaction.js';

export type PublishOutcome =
  | { status: 'published' }
  | { status: 'already_published' }
  | { status: 'stopped' }
  | { status: 'not_found' }
  | { status: 'failed'; error: string; retryable: boolean };

export interface PublishOptions {
  /** Queued attempts enforce durable automatic retry limits; explicit recovery does not. */
  automaticJobId?: string;
  /** A restarted batch delegates attempted rows instead of spending another attempt. */
  firstAttemptOnly?: boolean;
  signal?: AbortSignal;
  /** Explicit, inclusive historical replay boundary. */
  since?: string;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** `OCMGR_PUBLIC_URL`, for the `commonRoom…Link` fields. */
  publicUrl?: string | undefined;
}

/**
 * One transaction, opened by whoever is calling.
 *
 * A function rather than `(db, workspaceId)` because the three callers hold
 * three different things: the job has `ctx.db.tenant`, an MCP tool has
 * `ctx.run` and nothing else, and a test has a harness. All three are "open a
 * transaction in this workspace", and asking for that directly is what lets the
 * MCP tool reuse this code instead of reimplementing the idempotency.
 */
export type TenantRunner = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

export async function publishEvent(
  run: TenantRunner,
  workspaceId: string,
  eventId: string,
  client: EventsClient,
  options: PublishOptions = {},
): Promise<PublishOutcome> {
  await publicationSlot();
  try {
    if (options.signal?.aborted) return { status: 'stopped' };
    return await publishEventInSlot(run, workspaceId, eventId, client, options);
  } finally {
    releasePublicationSlot();
  }
}

// Shared by batch, retry and explicit publishers in this process. A waiter holds no DB connection.
// A request for n slots is granted whole or not at all, in FIFO order, so a waiter never
// holds part of its share while it waits (three chunk requesters cannot deadlock).
/** First attempts share one attempt/read transaction and one result transaction per chunk. */
export const PUBLICATION_CHUNK = 16;
export const PUBLICATION_SLOTS = 2 * PUBLICATION_CHUNK;
let publications = 0;
const publicationWaiters: { n: number; grant: () => void }[] = [];
export async function acquirePublicationSlots(n = 1): Promise<void> {
  if (!Number.isInteger(n) || n < 1 || n > PUBLICATION_SLOTS)
    throw new Error(`publication slot request must be 1-${PUBLICATION_SLOTS}`);
  if (publicationWaiters.length === 0 && publications + n <= PUBLICATION_SLOTS) {
    publications += n;
    return;
  }
  if (tracingEnabled())
    await withSpan(
      'events.gate.wait',
      'INTERNAL',
      {
        'gate.kind': 'publication',
        'gate.size': PUBLICATION_SLOTS,
        'gate.queue_position': publicationWaiters.length + 1,
        'event.count': n,
      },
      () => new Promise<void>((grant) => publicationWaiters.push({ n, grant })),
    );
  else await new Promise<void>((grant) => publicationWaiters.push({ n, grant }));
}
export function releasePublicationSlots(n = 1): void {
  if (!Number.isInteger(n) || n < 1 || n > publications)
    throw new Error('publication slots released more than acquired');
  publications -= n;
  for (;;) {
    const head = publicationWaiters[0];
    if (!head || publications + head.n > PUBLICATION_SLOTS) break;
    publicationWaiters.shift();
    publications += head.n;
    head.grant();
  }
}
/** For tests: slots held and requests waiting. */
export function publicationSlotState(): { held: number; waiting: number } {
  return { held: publications, waiting: publicationWaiters.length };
}
async function publicationSlot() {
  await acquirePublicationSlots(1);
}
function releasePublicationSlot() {
  releasePublicationSlots(1);
}

async function publishEventInSlot(
  run: TenantRunner,
  workspaceId: string,
  eventId: string,
  client: EventsClient,
  options: PublishOptions,
): Promise<PublishOutcome> {
  const now = options.now ?? (() => new Date());
  // One short transaction reads the row and spends the attempt — before the
  // call, not after: a process that dies mid-publish must still have spent an
  // attempt, or a permanently poisonous row is retried forever. The erasure
  // mark is read after acquiring the row lock, so a dispatch queued before an
  // erasure sends the redacted form; an erasure that lands *during* the call
  // is followed by its own redaction event, which is the documented remedy.
  const row = await run(async (tx) => {
    const current = await getEvent(tx, eventId);
    if (current === undefined || current.publishedAt !== null) return current;
    const attempts = await markAttempted(
      tx,
      eventId,
      options.automaticJobId,
      options.since,
      options.firstAttemptOnly,
    );
    // READ COMMITTED gives each statement a fresh snapshot. The UPDATE may
    // have waited for erasure to commit after the initial SELECT, so only a
    // read under its row lock is safe to hand to the network publisher.
    const latest = await getEvent(tx, eventId);
    if (latest === undefined || latest.publishedAt !== null) return latest;
    if (attempts === 0) return null;
    return latest;
  });
  if (row === null) return { status: 'stopped' };
  if (row === undefined) return { status: 'not_found' };
  if (row.publishedAt !== null) return { status: 'already_published' };
  if (row.redactedAt !== null) row.payload = redactedEventPayload(row.payload, row.redactedAt);
  try {
    const currentEvent = () => run((tx) => getEvent(tx, row.id, { lockForDelivery: true }));
    await publishTracked(run, client, workspaceId, async () => {
      const latest = await currentEvent();
      return latest
        ? {
            id: row.id,
            workspaceId,
            topic: row.topic,
            occurredAt: row.occurredAt,
            createdAt: row.createdAtIso,
            data: latest.redactedAt
              ? redactedEventPayload(latest.payload, latest.redactedAt)
              : latest.payload,
          }
        : null;
    });
    await publishCommonRoom(run, workspaceId, row, client, options);
  } catch (err) {
    const retryable = err instanceof OutpostPublishError ? err.retryable : true;
    const error = err instanceof Error ? err.message : String(err);
    await run((tx) => markFailed(tx, eventId, error, retryable ? undefined : now()));
    options.log?.('events: publish failed', {
      event_id: eventId,
      topic: row.topic,
      retryable,
      error,
    });
    return { status: 'failed', error, retryable };
  }
  if (await run((tx) => recordPublished(tx, row, client, now()))) recordPublishLag(row, now());
  return { status: 'published' };
}

function recordPublishLag(row: { createdAt: Date }, now: Date) {
  if (metricsEnabled())
    recordMetric('datum.events.publish.lag', (now.getTime() - row.createdAt.getTime()) / 1000);
}

type PublicationRow = NonNullable<Awaited<ReturnType<typeof getEvent>>>;

async function recordPublished(tx: TenantTx, row: PublicationRow, client: EventsClient, now: Date) {
  const published = await markPublished(tx, row.id, now);
  if (!published) return false;
  if (!client.upsertMcpDestination || row.redactedAt || published.redactedAt) return true;
  const subscriptions = await tx
    .select()
    .from(schema.mcpSubscriptions)
    .where(
      and(
        eq(schema.mcpSubscriptions.eventName, row.topic),
        gt(schema.mcpSubscriptions.expiresAt, now),
      ),
    );
  if (!subscriptions.length) return true;
  const position = await eventPosition(tx, row.id);
  const principals = [
    ...new Set(
      subscriptions
        .filter((s) => position && positionAfter(position, s.replayCursor ?? '0'))
        .map((s) => s.principal),
    ),
  ];
  if (principals.length)
    await tx
      .insert(schema.mcpEventDeliveries)
      .values(principals.map((principal) => ({ eventId: row.id, principal })))
      .onConflictDoNothing();
  return true;
}

/** Bulk settlement retains recordPublished's redaction, expiry and replay gates. */
async function recordPublishedChunk(
  tx: TenantTx,
  rows: { row: PublicationRow; at: Date }[],
  client: EventsClient,
  lockIds: string[],
): Promise<string[]> {
  const published = await markPublishedChunk(
    tx,
    rows.map(({ row, at }) => ({ id: row.id, at })),
    lockIds,
  );
  const ids = published.map((row) => row.id);
  if (!client.upsertMcpDestination) return ids;
  const unredacted = new Set(published.filter((row) => !row.redactedAt).map((row) => row.id));
  const eligible = rows.filter(({ row }) => !row.redactedAt && unredacted.has(row.id));
  if (!eligible.length) return ids;
  // Compare expiry to each settlement timestamp in Postgres, as the single
  // path does. Comparing decoded JS Dates would lose sub-millisecond expiry
  // precision and could omit a subscription that was still live at settlement.
  const subscriptions = await tx
    .select({
      eventId: sql<string>`subscription_events.id`,
      principal: schema.mcpSubscriptions.principal,
      replayCursor: schema.mcpSubscriptions.replayCursor,
    })
    .from(schema.mcpSubscriptions)
    .innerJoin(
      sql`unnest(${sql.param(eligible.map(({ row }) => row.id))}::uuid[],
        ${sql.param(eligible.map(({ row }) => row.topic))}::text[],
        ${sql.param(eligible.map(({ at }) => at.toISOString()))}::timestamptz[]) as subscription_events(id, topic, at)`,
      and(
        eq(schema.mcpSubscriptions.eventName, sql`subscription_events.topic`),
        gt(schema.mcpSubscriptions.expiresAt, sql`subscription_events.at`),
      ),
    );
  if (!subscriptions.length) return ids;
  const positions = await eventPositions(
    tx,
    eligible.map(({ row }) => row.id),
  );
  const deliveries = eligible.flatMap(({ row }) => {
    const position = positions.get(row.id);
    const principals = new Set(
      subscriptions
        .filter(
          (s) => s.eventId === row.id && position && positionAfter(position, s.replayCursor ?? '0'),
        )
        .map((s) => s.principal),
    );
    return [...principals].map((principal) => ({ eventId: row.id, principal }));
  });
  if (deliveries.length)
    await tx.insert(schema.mcpEventDeliveries).values(deliveries).onConflictDoNothing();
  return ids;
}

async function publishCommonRoom(
  run: TenantRunner,
  workspaceId: string,
  row: PublicationRow,
  client: EventsClient,
  options: PublishOptions,
) {
  if (row.redactedAt || !renderCommonRoom(row.topic, row.payload, { publicUrl: options.publicUrl }))
    return;
  if (
    options.automaticJobId !== undefined &&
    client.hasCommonRoomDestination &&
    !(await client.hasCommonRoomDestination(workspaceId))
  )
    return;
  await publishTracked(
    run,
    client,
    workspaceId,
    async () => {
      const latest = await run((tx) => getEvent(tx, row.id, { lockForDelivery: true }));
      const delivery =
        latest && latest.redactedAt === null
          ? renderCommonRoom(latest.topic, latest.payload, { publicUrl: options.publicUrl })
          : undefined;
      return delivery
        ? {
            id: `${row.id}.commonroom`,
            workspaceId,
            topic: delivery.topic,
            data: delivery.body as unknown as Record<string, unknown>,
            occurredAt: row.occurredAt,
            createdAt: row.createdAtIso,
          }
        : null;
    },
    { freshDestinations: true },
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** At most {@link PUBLICATION_CHUNK} first attempts, with one attempt/read and one result transaction (plus one Outbox receipt write when anything matched). */
export function publishChunk(
  run: TenantRunner,
  workspaceId: string,
  ids: string[],
  client: EventsClient,
  options: PublishOptions & { automaticJobId: string; sliceExpired?: () => boolean },
): Promise<Map<string, PublishOutcome>> {
  if (!tracingEnabled()) return runPublishChunk(run, workspaceId, ids, client, options);
  return withSpan('outpost.publish.batch', 'INTERNAL', { 'event.count': ids.length }, () =>
    runPublishChunk(run, workspaceId, ids, client, options),
  );
}

async function runPublishChunk(
  run: TenantRunner,
  workspaceId: string,
  ids: string[],
  client: EventsClient,
  options: PublishOptions & { automaticJobId: string; sliceExpired?: () => boolean },
): Promise<Map<string, PublishOutcome>> {
  if (ids.length > PUBLICATION_CHUNK)
    throw new Error(`Publication chunks contain at most ${PUBLICATION_CHUNK} events`);
  if (ids.length === 0) return new Map();
  const outcomes = new Map<string, PublishOutcome>();
  const alone = new Set<string>();
  // Outbox receipts are written once for the chunk, after its results and slots.
  const receipts: OutboxReceipt[] = [];
  // Reserve all slots before transport setup or reading payloads, as one atomic FIFO
  // request: nothing is held while waiting, and no chunk holds a payload meanwhile.
  await acquirePublicationSlots(ids.length);
  try {
    // A full chunk may queue behind other workspaces for the rest of its slice.
    if (options.signal?.aborted || options.sliceExpired?.())
      return new Map(ids.map((id) => [id, { status: 'stopped' }]));
    const ready = ids.map(() => deferred<void>());
    const reads = deferred<Map<string, PublicationRow>>();
    const arrived = new Set<string>();
    const native = ids.map(async (id, index): Promise<PublishOutcome> => {
      try {
        await publishTracked(
          run,
          client,
          workspaceId,
          async () => {
            arrived.add(id);
            ready[index]?.resolve();
            const row = (await reads.promise).get(id);
            return row
              ? {
                  id,
                  workspaceId,
                  topic: row.topic,
                  occurredAt: row.occurredAt,
                  createdAt: row.createdAtIso,
                  data: row.redactedAt
                    ? redactedEventPayload(row.payload, row.redactedAt)
                    : row.payload,
                }
              : null;
          },
          undefined,
          (r) => receipts.push(...r),
        );
        return { status: 'published' };
      } catch (error) {
        return publicationFailure(error);
      } finally {
        // A failed setup must not strand the other callbacks at the barrier.
        ready[index]?.resolve();
      }
    });
    await Promise.all(ready.map((r) => r.promise));
    let rows = new Map<string, PublicationRow>();
    try {
      rows = await run(async (tx) => {
        const current = await attemptPublishChunk(
          tx,
          options.signal?.aborted ? [] : ids.filter((id) => arrived.has(id)),
          options.automaticJobId,
        );
        return new Map(current.map((row) => [row.id, row]));
      });
    } catch {
      // The transaction rolled back, including its attempts. Isolate a bad row
      // using the existing per-event path instead of failing the whole chunk.
    }
    // Transport setup completed before the locked read; sends resume as soon
    // as it commits. Erasure committed before/during that read supplies the
    // redacted body. Erasure during HTTP retains the existing remedy: its own
    // redaction event. Never hold a DB transaction across provider I/O.
    reads.resolve(rows);
    const results = await Promise.all(native);
    await Promise.all(
      ids.map(async (id, i) => {
        const row = rows.get(id);
        if (!row) {
          alone.add(id);
          return;
        }
        let outcome = results[i] as PublishOutcome;
        if (outcome.status === 'published') {
          try {
            await publishCommonRoom(run, workspaceId, row, client, options);
          } catch (error) {
            outcome = publicationFailure(error);
          }
        }
        outcomes.set(id, outcome);
      }),
    );
    const now = options.now ?? (() => new Date());
    const persist = async (tx: TenantTx, id: string) => {
      const row = rows.get(id);
      const outcome = outcomes.get(id);
      if (!row || !outcome) return true;
      if (outcome.status === 'published') return recordPublished(tx, row, client, now());
      if (outcome.status === 'failed')
        return markFailed(tx, id, outcome.error, outcome.retryable ? undefined : now());
      return true;
    };
    if (rows.size) {
      try {
        const dropped = await run(async (tx) => {
          const published: { row: PublicationRow; at: Date }[] = [];
          const failed: { id: string; error: string; stoppedAt?: Date }[] = [];
          for (const id of [...rows.keys()].sort()) {
            const outcome = outcomes.get(id);
            if (outcome?.status === 'published')
              published.push({ row: rows.get(id) as PublicationRow, at: now() });
            else if (outcome?.status === 'failed')
              failed.push({
                id,
                error: outcome.error,
                ...(outcome.retryable ? {} : { stoppedAt: now() }),
              });
          }
          const settled = new Set(
            await recordPublishedChunk(tx, published, client, [...rows.keys()]),
          );
          for (const row of await markFailedChunk(tx, failed)) settled.add(row.id);
          // UPDATE RETURNING is the per-row boolean: a missing id lost the
          // publishedAt guard (or disappeared). Only those ids go through
          // `alone`, which rereads state with firstAttemptOnly and cannot spend
          // another attempt or resend a concurrently completed event.
          return [...published.map(({ row }) => row.id), ...failed.map(({ id }) => id)].filter(
            (id) => !settled.has(id),
          );
        });
        for (const id of dropped) alone.add(id);
        for (const [id, row] of rows)
          if (!dropped.includes(id) && outcomes.get(id)?.status === 'published')
            recordPublishLag(row, now());
      } catch {
        // A result transaction failure rolls back all results, not sends. Persist
        // each result alone; never re-send a successful sibling to recover a write.
        for (const id of rows.keys()) {
          try {
            if (!(await run((tx) => persist(tx, id)))) alone.add(id);
            else if (outcomes.get(id)?.status === 'published')
              recordPublishLag(rows.get(id) as PublicationRow, now());
          } catch {
            outcomes.set(id, {
              status: 'failed',
              retryable: true,
              error: 'Publication result could not be recorded',
            });
          }
        }
      }
    }
    for (const [id, outcome] of outcomes)
      if (outcome.status === 'failed')
        options.log?.('events: publish failed', {
          event_id: id,
          topic: rows.get(id)?.topic,
          retryable: outcome.retryable,
          error: outcome.error,
        });
  } finally {
    releasePublicationSlots(ids.length);
  }
  await recordOutboxReceipts(run, receipts);
  for (const id of alone) {
    try {
      outcomes.set(
        id,
        await publishEvent(run, workspaceId, id, client, { ...options, firstAttemptOnly: true }),
      );
    } catch (error) {
      outcomes.set(id, publicationFailure(error));
    }
  }
  return outcomes;
}

function publicationFailure(error: unknown): PublishOutcome {
  return {
    status: 'failed',
    retryable: error instanceof OutpostPublishError ? error.retryable : true,
    error: error instanceof Error ? error.message : String(error),
  };
}
