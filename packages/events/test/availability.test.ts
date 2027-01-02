import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  assertEventRetryable,
  ErasedEventRetryError,
  eventsDeliverySince,
  eventsDeliverySinceIso,
  markBeforeDeliveryUnpublished,
  prepareEventsDelivery,
  recordEventsDeliverySince,
  UNPUBLISHED_REASON,
  UnpublishedEventRetryError,
} from '../src/availability.js';
import { eventsJobs } from '../src/jobs.js';
import {
  eventCounts,
  listEvents,
  markAttempted,
  pendingEventsAcrossWorkspaces,
  pendingEventWorkspaces,
  recordEvent,
  recordEvents,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import { publishEvent } from '../src/publish.js';
import type { EventsPublishBatchPayload } from '../src/publish-batch.js';
import { publishRecordedEvents } from '../src/recovery.js';
import { redactOutboundEvents } from '../src/redaction.js';

const DAY = 86_400_000;
// Relative to the real clock: `created_at` and a workspace's creation are the
// database's `now()`, and the boundary is compared with them.
const T = Date.now();
const since = new Date(T - 7 * DAY);
const before = new Date(T - 14 * DAY);
const weeksAgo = new Date(T - 30 * DAY);
const member = () => ({
  topic: 'member.created',
  data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Ada' } },
});

/** A workspace that has existed for a while. */
async function oldWorkspace(t: TestDatabase): Promise<string> {
  const ws = await seedWorkspace(t.system);
  await t.superuser.query('update workspaces set created_at = $2 where id = $1', [
    ws,
    new Date(T - 90 * DAY),
  ]);
  return ws;
}

/** Rows recorded in the past: `created_at` is the moment a row was recorded. */
async function recordedAt(t: TestDatabase, ids: string[], at: (i: number) => Date) {
  for (const [i, id] of ids.entries()) {
    await t.superuser.query('update outbound_events set created_at = $2 where id = $1', [
      id,
      at(i),
    ]);
    await t.superuser.query('update outbound_publications set created_at = $2 where id = $1', [
      id,
      at(i),
    ]);
  }
}

async function workspaceCreatedAt(t: TestDatabase, ws: string): Promise<Date | undefined> {
  const { rows } = await t.superuser.query<{ created_at: Date }>(
    'select created_at from workspaces where id = $1',
    [ws],
  );
  return rows[0]?.created_at;
}

function sweepHarness(t: TestDatabase, client: () => EventsClient | null, now?: () => Date) {
  const sent: EventsPublishBatchPayload[] = [];
  const jobs = eventsJobs({
    client,
    prepare: async () => {
      const c = client();
      return c === null ? false : prepareEventsDelivery(t.db, c, now);
    },
    pending: () => t.db.eventSweep((tx) => pendingEventWorkspaces(tx)),
  });
  const ctx: JobContext = {
    db: t.db,
    jobId: randomUUID(),
    jobName: 'events.sweep',
    now: () => new Date(),
    log: () => {},
    enqueue: async (_job, payload) => {
      sent.push(payload as EventsPublishBatchPayload);
      return randomUUID();
    },
  };
  const drain = async () => {
    const batch = sent.splice(0);
    for (const p of batch)
      await jobs.publishDrain.run(jobs.publishDrain.schema.parse(p), {
        ...ctx,
        jobId: randomUUID(),
      });
    return batch.map((p) => p.workspaceId);
  };
  return { jobs, ctx, sent, drain };
}

describe.skipIf(databaseUrl() === null)('publishing starts when delivery becomes available', () => {
  describe('the boundary', () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => t?.close());

    it('probes first, keeps the first timestamp across outages and restarts, and is protected in the database', async () => {
      const ws = await oldWorkspace(t);
      const health = vi.fn(async () => ({ ok: false }));
      const client = { health } as unknown as EventsClient;
      await prepareEventsDelivery(t.db, client, () => since);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toBeNull();
      health.mockResolvedValue({ ok: true });
      await prepareEventsDelivery(t.db, client, () => since);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(since);
      // An outage and its return, then a "restart" with a later clock.
      health.mockResolvedValue({ ok: false });
      await prepareEventsDelivery(t.db, client, () => new Date(T));
      health.mockResolvedValue({ ok: true });
      await prepareEventsDelivery(t.db, client, () => new Date(T));
      await t.db.tenant(ws, (tx) => recordEventsDeliverySince(tx, before));
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(since);
      await expect(
        t.db.tenant(ws, (tx) =>
          tx.execute(
            sql`update workspace_settings set events_delivery_since = ${before.toISOString()}::timestamptz`,
          ),
        ),
      ).rejects.toThrow();
      await expect(
        t.db.sweeper((tx) => tx.execute(sql`select privacy from workspace_settings`)),
      ).rejects.toThrow();
      await expect(
        t.db.sweeper((tx) =>
          tx.execute(sql`update workspace_settings set events_delivery_since = now()`),
        ),
      ).rejects.toThrow();
    });

    it('starts a workspace created after delivery was switched on at its own creation, so none of it is history', async () => {
      const ws = await seedWorkspace(t.system);
      // Recorded before any sweep has seen the workspace — including a new
      // connection's backfill, whose `occurred_at` is years old.
      const rows = await t.db.tenant(ws, (tx) =>
        recordEvents(tx, [member(), { ...member(), occurredAt: new Date('2019-01-01T00:00:00Z') }]),
      );
      const publish = vi.fn(async () => {});
      const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
      const { jobs, ctx, sent, drain } = sweepHarness(
        t,
        () => client,
        () => new Date(T),
      );
      await jobs.sweep.run({}, ctx);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(await workspaceCreatedAt(t, ws));
      expect(sent.filter((p) => p.workspaceId === ws)).toEqual([
        { workspaceId: ws, lane: 0 },
        { workspaceId: ws, lane: 1 },
      ]);
      expect(rows).toHaveLength(2);
      await drain();
      expect(
        (await t.db.tenant(ws, (tx) => listEvents(tx, { status: 'unpublished' }))).events,
      ).toEqual([]);
      expect(await t.db.tenant(ws, eventCounts)).toMatchObject({ pending: 0, total: 2 });
    });
  });

  it('discovers missing boundaries and stopped/claimed pending history, but skips empty and current workspaces', async () => {
    const t = await freshDatabase();
    try {
      const missing = await oldWorkspace(t);
      const empty = await oldWorkspace(t);
      const current = await oldWorkspace(t);
      const history = await oldWorkspace(t);
      for (const ws of [empty, current, history])
        await t.db.tenant(ws, (tx) => recordEventsDeliverySince(tx, since));
      const live = await t.db.tenant(current, (tx) => recordEvents(tx, [member(), member()]));
      await recordedAt(
        t,
        live.map((row) => row.id),
        (i) => new Date(since.getTime() + i),
      );
      const old = await t.db.tenant(history, (tx) => recordEvents(tx, [member(), member()]));
      await recordedAt(
        t,
        old.map((row) => row.id),
        () => before,
      );
      await t.db.tenant(history, (tx) =>
        tx.execute(sql`update outbound_publications set
          publish_stopped_at = case when id = ${old[0]?.id}::uuid then now() end,
          publish_job_id = case when id = ${old[1]?.id}::uuid then gen_random_uuid() end,
          publish_claimed_at = case when id = ${old[1]?.id}::uuid then now() end`),
      );
      const tenant = vi.spyOn(t.db, 'tenant');
      const client = { health: async () => ({ ok: true }) } as unknown as EventsClient;
      expect(await prepareEventsDelivery(t.db, client, () => since)).toBe(false);
      expect(tenant.mock.calls.map(([ws]) => ws).sort()).toEqual([missing, history].sort());
      tenant.mockRestore();
      expect(await t.db.tenant(missing, eventsDeliverySince)).toEqual(since);
      expect(await t.db.tenant(history, eventCounts)).toMatchObject({ unpublished: 2, pending: 0 });
      expect(await t.db.tenant(current, eventCounts)).toMatchObject({ pending: 2, unpublished: 0 });
    } finally {
      await t.close();
    }
  });

  it('the issue: weeks of pending rows, then a client appears; only what is recorded from then on is sent', async () => {
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const old = await t.db.tenant(ws, (tx) =>
        recordEvents(
          tx,
          Array.from({ length: 5 }, (_, i) => ({
            ...member(),
            occurredAt: new Date(weeksAgo.getTime() + i * DAY),
          })),
        ),
      );
      await recordedAt(
        t,
        old.map((r) => r.id),
        (i) => new Date(weeksAgo.getTime() + i * DAY),
      );
      const publish = vi.fn(async (_e: { id: string }) => {});
      let client: EventsClient | null = null;
      const live = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
      // No client: the sweep does nothing at all.
      const h = sweepHarness(t, () => client);
      await h.jobs.sweep.run({}, h.ctx);
      expect(h.sent).toEqual([]);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toBeNull();
      // The client appears. Its first sweep sets the boundary with the
      // database's clock and holds back everything recorded before it.
      client = live;
      await h.jobs.sweep.run({}, h.ctx);
      const boundary = await t.db.tenant(ws, eventsDeliverySince);
      expect(boundary).not.toBeNull();
      expect(h.sent).toEqual([]);
      const fresh = await t.db.tenant(ws, (tx) =>
        recordEvents(tx, [member(), { ...member(), occurredAt: weeksAgo }]),
      );
      await h.jobs.sweep.run({}, h.ctx);
      expect(await h.drain()).toEqual([ws, ws]);
      const delivered = publish.mock.calls.map(([e]) => e.id.replace(/\.commonroom$/, ''));
      expect(new Set(delivered)).toEqual(new Set(fresh.map((r) => r.id)));
      for (const r of old) expect(delivered).not.toContain(r.id);
      const held = await t.db.tenant(ws, (tx) => listEvents(tx, { status: 'unpublished' }));
      expect(held.events.map((e) => e.id).sort()).toEqual(old.map((r) => r.id).sort());
      for (const e of held.events)
        expect(e).toMatchObject({ attempts: 0, lastError: UNPUBLISHED_REASON });
      // A second sweep touches nothing.
      const stamped = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEventRead));
      await h.jobs.sweep.run({}, h.ctx);
      expect(h.sent).toEqual([]);
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEventRead))).toEqual(
        stamped,
      );
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(boundary);
    } finally {
      await t.close();
    }
  });

  it('an install upgrading while it delivers keeps its in-flight tail and its retries', async () => {
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const [done, tail, retrying] = await t.db.tenant(ws, (tx) =>
        recordEvents(tx, [member(), member(), member()]),
      );
      await recordedAt(t, [done?.id ?? '', tail?.id ?? '', retrying?.id ?? ''], () => before);
      await t.superuser.query(
        'update outbound_publications set published_at = now() where id = $1',
        [done?.id],
      );
      await t.superuser.query(
        `update outbound_publications set attempts = 1, last_error = 'timeout' where id = $1`,
        [retrying?.id],
      );
      const client = { health: async () => ({ ok: true }) } as unknown as EventsClient;
      expect(await prepareEventsDelivery(t.db, client)).toBe(false);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(await workspaceCreatedAt(t, ws));
      expect(
        (await t.db.tenant(ws, (tx) => listEvents(tx, { status: 'unpublished' }))).events,
      ).toEqual([]);
      expect(
        (await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).map((r) => r.eventId),
      ).toEqual([tail?.id]);
    } finally {
      await t.close();
    }
  });

  it('marks a row recorded in the boundary’s own millisecond, before it', async () => {
    // A boundary written by `now()` carries microseconds; read back as a JS
    // Date it lost them, so a row recorded just before it in the same
    // millisecond was neither eligible to publish nor relabelled.
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const row = await run((tx) => recordEvent(tx, { ...member(), occurredAt: before }));
      const preview = (event_id?: string) =>
        publishRecordedEvents(run, ws, null, { event_id, dry_run: true });
      expect(await preview(row.id)).toMatchObject({ matched: 0, matchedTotal: 0 });
      expect(await preview()).toMatchObject({ matched: 0, matchedTotal: 0 });
      const boundary = new Date(T - 7 * DAY).toISOString().replace('Z', '');
      await t.superuser.query(
        `update outbound_events set created_at = ($2 || '400+00')::timestamptz where id = $1`,
        [row?.id, boundary],
      );
      await t.superuser.query(
        `update outbound_publications set created_at = ($2 || '400+00')::timestamptz where id = $1`,
        [row?.id, boundary],
      );
      await t.superuser.query(
        `insert into workspace_settings (workspace_id, events_delivery_since)
           values ($1, ($2 || '900+00')::timestamptz)
         on conflict (workspace_id) do update set events_delivery_since = excluded.events_delivery_since`,
        [ws, boundary],
      );
      expect(await run(eventsDeliverySinceIso)).toBe(`${boundary}900Z`);
      expect((await run((tx) => listEvents(tx))).eventsDeliverySince).toBe(`${boundary}900Z`);
      expect(await preview(row.id)).toMatchObject({ matched: 0, matchedTotal: 0 });
      expect(await preview()).toMatchObject({ matched: 0, matchedTotal: 0 });
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx))).toBe(1);
      expect(await preview(row.id)).toMatchObject({ matched: 0, matchedTotal: 0 });
    } finally {
      await t.close();
    }
  });

  it('keeps the oldest waiting instant and the suggested history cutoff distinct', async () => {
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const oldest = '2026-09-08T12:34:56.102815Z';
      const target = '2026-09-08T12:34:56.102865Z';
      const rows = await run((tx) =>
        recordEvents(
          tx,
          [oldest, target, '2026-09-08T12:34:56.102950Z'].map((occurredAt) => ({
            ...member(),
            occurredAt,
          })),
        ),
      );
      await run((tx) => recordEventsDeliverySince(tx));
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx))).toBe(3);
      expect((await run(eventCounts)).oldestWaitingOccurredAt).toBe(oldest);
      const error = await run((tx) => assertEventRetryable(tx, rows[1]?.id ?? '')).catch(
        (e: unknown) => e,
      );
      if (!(error instanceof UnpublishedEventRetryError)) throw new Error('Missing retry guidance');
      const cutoff = error.hint.match(/--since (\S+)/)?.[1];
      expect(cutoff).toBe(target);
      expect(
        await publishRecordedEvents(run, ws, null, { since: cutoff, dry_run: true }),
      ).toMatchObject({ matched: 2, matchedTotal: 2, unpublished: 2 });
    } finally {
      await t.close();
    }
  });

  it('marks exactly once, in bounds, leaving failed and published rows alone; replays history explicitly', async () => {
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const rows = await run((tx) =>
        recordEvents(tx, [
          { ...member(), occurredAt: weeksAgo },
          { ...member(), occurredAt: before },
          { ...member(), occurredAt: before },
          { ...member(), occurredAt: before },
          { ...member(), occurredAt: before },
        ]),
      );
      const [oldest, a, b, failed, published] = rows;
      await recordedAt(
        t,
        rows.map((r) => r.id),
        (i) => new Date(before.getTime() + i),
      );
      await t.superuser.query(
        `update outbound_publications set attempts = 2, last_error = 'refused' where id = $1`,
        [failed?.id],
      );
      await t.superuser.query(
        'update outbound_publications set published_at = now() where id = $1',
        [published?.id],
      );
      // The published row would make this an upgrade; the boundary is set as
      // a first probe on a never-delivering workspace would set it.
      await t.superuser.query(
        'insert into workspace_settings (workspace_id, events_delivery_since) values ($1, $2) on conflict (workspace_id) do update set events_delivery_since = excluded.events_delivery_since',
        [ws, since],
      );
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx, 2))).toBe(2);
      expect(
        (await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).filter(
          (r) => r.workspaceId === ws,
        ),
      ).toEqual([]);
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx, 2))).toBe(1);
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx, 2))).toBe(0);
      const status = async () =>
        Object.fromEntries(
          (await run((tx) => listEvents(tx, {}))).events.map((e) => [e.id, e.status]),
        );
      expect(await status()).toEqual({
        [oldest?.id ?? '']: 'unpublished',
        [a?.id ?? '']: 'unpublished',
        [b?.id ?? '']: 'unpublished',
        [failed?.id ?? '']: 'failed',
        [published?.id ?? '']: 'published',
      });

      // Without `since`, even a named id cannot send marked history, and a
      // delivery retry of it is refused with the replay named.
      const publish = vi.fn(async (_e: { id: string }) => {});
      const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
      expect(await publishEvent(run, ws, a?.id ?? '', client)).toEqual({ status: 'stopped' });
      expect(await publishRecordedEvents(run, ws, client, { event_id: a?.id ?? '' })).toMatchObject(
        { touched: 0, published: 0 },
      );
      expect(publish).not.toHaveBeenCalled();
      for (const id of [a?.id ?? '', `${a?.id}.commonroom`]) {
        const refused = await run((tx) => assertEventRetryable(tx, id)).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(UnpublishedEventRetryError);
        expect((refused as UnpublishedEventRetryError).hint).toContain(
          `ocmgr events publish --since ${before.toISOString()}`,
        );
      }
      await run((tx) => assertEventRetryable(tx, published?.id ?? ''));
      expect(
        await publishRecordedEvents(run, ws, client, {
          event_id: published?.id ?? '',
          dry_run: true,
        }),
      ).toMatchObject({ matched: 1, alreadyPublished: 1, published: 0 });
      await run((tx) => assertEventRetryable(tx, 'not-an-event'));

      // A dry run counts and writes nothing.
      const stamped = await run((tx) => tx.select().from(schema.outboundEventRead));
      const dry = await publishRecordedEvents(run, ws, client, {
        since: before.toISOString(),
        dry_run: true,
      });
      expect(dry).toMatchObject({ matched: 3, unpublished: 2, touched: 0, dryRun: true });
      // A bounded dry run still previews the whole of what `since` reaches
      //: one call, not repeated dry runs of the same first page.
      expect(
        await publishRecordedEvents(run, ws, client, {
          since: before.toISOString(),
          limit: 1,
          dry_run: true,
        }),
      ).toMatchObject({ matched: 1, matchedTotal: 3, touched: 0, dryRun: true });
      expect(
        await publishRecordedEvents(run, ws, client, {
          since: weeksAgo.toISOString(),
          limit: 2,
          dry_run: true,
        }),
      ).toMatchObject({ matched: 2, matchedTotal: 4 });
      expect(await run((tx) => tx.select().from(schema.outboundEventRead))).toEqual(stamped);
      expect(publish).not.toHaveBeenCalled();

      // A replay whose publication fails is left failed and replayable, and
      // the automatic path does not pick it up.
      publish.mockRejectedValueOnce(new OutpostPublishError('down', true));
      const first = await publishRecordedEvents(run, ws, client, {
        since: before.toISOString(),
        limit: 1,
      });
      expect(first).toMatchObject({ matched: 1, unpublished: 1, touched: 1, failed: 1 });
      expect(
        (await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).filter(
          (r) => r.workspaceId === ws,
        ),
      ).toEqual([]);
      const replay = await publishRecordedEvents(run, ws, client, { since: before.toISOString() });
      expect(replay).toMatchObject({ matched: 3, touched: 3, published: 3 });
      expect(await status()).toMatchObject({
        [oldest?.id ?? '']: 'unpublished',
        [a?.id ?? '']: 'published',
        [b?.id ?? '']: 'published',
        [failed?.id ?? '']: 'published',
      });
      // Both dialects went for each.
      expect(publish.mock.calls.map(([e]) => e.id)).toContain(`${b?.id}.commonroom`);
      expect(
        await publishRecordedEvents(run, ws, client, { since: before.toISOString() }),
      ).toMatchObject({ touched: 0, matched: 0, matchedTotal: 0 });
    } finally {
      await t.close();
    }
  });

  it('refuses a delivery retry of a pending or failed event the service never accepted, naming events publish --id', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const [pending, failed] = await run((tx) => recordEvents(tx, [member(), member()]));
      await t.superuser.query(
        `update outbound_publications set attempts = 2, last_error = 'refused' where id = $1`,
        [failed?.id],
      );
      for (const row of [pending, failed]) {
        for (const id of [row?.id ?? '', `${row?.id}.commonroom`]) {
          const refused = await run((tx) => assertEventRetryable(tx, id)).catch((e: unknown) => e);
          expect(refused).toBeInstanceOf(UnpublishedEventRetryError);
          expect((refused as UnpublishedEventRetryError).reason).toBe('not_published');
          expect((refused as UnpublishedEventRetryError).hint).toContain(
            `ocmgr events publish --id ${row?.id} --json`,
          );
          expect((refused as UnpublishedEventRetryError).hint).toContain('publish_events');
        }
      }
      // Once accepted, a retry goes to the delivery service as before.
      await t.superuser.query(
        'update outbound_publications set published_at = now() where id = $1',
        [failed?.id],
      );
      await run((tx) => assertEventRetryable(tx, failed?.id ?? ''));
    } finally {
      await t.close();
    }
  });

  it('refuses a delivery retry of a published event an erasure has since redacted (ADR 0016)', async () => {
    /*
     * The delivery service keeps the body it was sent and has no delete, so a
     * retry would deliver the pre-erasure copy of the person again.
     */
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const event = member();
      const [row] = await run((tx) => recordEvents(tx, [event]));
      await t.superuser.query(
        'update outbound_publications set published_at = now() where id = $1',
        [row?.id],
      );
      await run((tx) => assertEventRetryable(tx, row?.id ?? ''));
      await t.db.redactor(ws, (tx) =>
        redactOutboundEvents(tx, [event.data.member_id], [], new Date()),
      );
      for (const id of [row?.id ?? '', `${row?.id}.commonroom`]) {
        const refused = await run((tx) => assertEventRetryable(tx, id)).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(ErasedEventRetryError);
        expect((refused as ErasedEventRetryError).eventId).toBe(id);
      }
    } finally {
      await t.close();
    }
  });

  it('an explicit attempt clears the unpublished reason with the label, so a death mid-call leaves no stale error', async () => {
    const t = await freshDatabase();
    try {
      const ws = await oldWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const [held] = await run((tx) => recordEvents(tx, [{ ...member(), occurredAt: before }]));
      await recordedAt(t, [held?.id ?? ''], () => before);
      await run((tx) => recordEventsDeliverySince(tx, since));
      expect(await run((tx) => markBeforeDeliveryUnpublished(tx))).toBe(1);
      // The explicit replay spends its attempt, then the process dies before
      // the delivery service answers: neither markPublished nor markFailed runs.
      expect(
        await run((tx) => markAttempted(tx, held?.id ?? '', undefined, before.toISOString())),
      ).toBe(1);
      const [view] = (await run((tx) => listEvents(tx, {}))).events;
      expect(view).toMatchObject({ id: held?.id, attempts: 1, status: 'pending' });
      expect(view?.lastError).toBeUndefined();
    } finally {
      await t.close();
    }
  });

  it('a workspace with no boundary is never swept', async () => {
    const t = await freshDatabase();
    try {
      const other = await seedWorkspace(t.system);
      await t.db.tenant(other, (tx) => recordEvent(tx, member()));
      expect(await t.db.tenant(other, eventsDeliverySince)).toBeNull();
      expect(await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).toEqual([]);
    } finally {
      await t.close();
    }
  });
});
