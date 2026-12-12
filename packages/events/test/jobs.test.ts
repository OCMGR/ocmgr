/**
 * The two queues, checked where they are cheapest to check: their configuration.
 *
 * The sweep offers workspace lanes without slicing event IDs. Discovery costs
 * nothing when delivery is off; bounded history/boundary work alone re-arms it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createBatchEnqueuer } from '../../jobs/src/enqueue-batch.js';
import { BoundaryProbeError } from '../src/boundary.js';
import {
  BOUNDARY_SLICE_MS,
  EVENTS_SWEEP_BATCH,
  EVENTS_SWEEP_SEND_OPTIONS,
  type EventsRuntime,
  eventsJobs,
} from '../src/jobs.js';
import type { EventsClient } from '../src/outpost.js';

const client = {} as EventsClient;

function context(enqueued: { name: string; payload: unknown }[]) {
  const ctx = {
    jobId: 'job-1',
    jobName: 'events.sweep',
    db: undefined as never,
    now: () => new Date('2026-01-01T00:00:00Z'),
    log: () => undefined,
    enqueue: async (job: { name: string }, payload: unknown) => {
      enqueued.push({ name: job.name, payload });
      return 'id';
    },
  };
  return ctx as unknown as Parameters<ReturnType<typeof eventsJobs>['sweep']['run']>[1];
}

describe('events.publish', () => {
  const { publish } = eventsJobs({ client: () => client });

  /**
   * A `singletonKey` on a `standard` queue is silently a no-op, so the pair has
   * to be asserted together or the coalescing quietly is not there.
   */
  it('coalesces on the event id, which needs the short policy to mean anything', () => {
    expect(publish.queue?.policy).toBe('short');
    expect(
      publish.sendOptions?.({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        eventId: '22222222-2222-4222-8222-222222222222',
      }),
    ).toEqual({ singletonKey: '22222222-2222-4222-8222-222222222222' });
  });

  /** A 4xx is not retried for four hours; everything else is. */
  it('retries eight times, capped at four hours', () => {
    expect(publish.queue?.retryLimit).toBe(8);
    expect(publish.queue?.retryDelayMax).toBe(14_400);
  });

  /**
   * The operator-facing recovery window in test/fixtures/site/events.md, derived from the
   * queue: pg-boss waits retryDelay × 2^n to retryDelay × 2^(n+1) after the
   * failure with retry_count n (measured against pg-boss 12).
   */
  it('documents the automatic retry window the queue configuration produces', () => {
    const delay = publish.queue?.retryDelay ?? 0;
    const retries = publish.queue?.retryLimit ?? 0;
    let least = 0;
    for (let n = 0; n < retries; n++)
      least += Math.min(delay * 2 ** n, publish.queue?.retryDelayMax ?? Infinity);
    const most = Math.min(least * 2, retries * (publish.queue?.retryDelayMax ?? Infinity));
    const minutes = `${Math.floor(least / 60)}–${Math.round(most / 60)} minutes`;
    expect(minutes).toBe('42–85 minutes');
    const docs = readFileSync(
      new URL('../../../test/fixtures/site/events.md', import.meta.url),
      'utf8',
    );
    expect(docs.replace(/\s+/g, ' ')).toContain(`roughly ${minutes} of waits in total`);
  });
});

describe('events.sweep', () => {
  it('makes no database round trip when there is no Outpost', async () => {
    let asked = 0;
    const runtime: EventsRuntime = {
      client: () => null,
      pending: async () => {
        asked += 1;
        return [];
      },
    };
    const enqueued: { name: string; payload: unknown }[] = [];
    await eventsJobs(runtime).sweep.run({}, context(enqueued));
    expect(asked, 'the client is checked before the query, not after').toBe(0);
    expect(enqueued).toEqual([]);
  });

  /**
   * The handle a process that only *enqueues* holds cannot see the backlog, and
   * a handle that cannot see it must not report that there is none.
   */
  it('does nothing at all without a cross-workspace read', async () => {
    const enqueued: { name: string; payload: unknown }[] = [];
    await eventsJobs({ client: () => client }).sweep.run({}, context(enqueued));
    expect(enqueued).toEqual([]);
  });

  it('offers two lanes per workspace without slicing or rearming for backlog', async () => {
    const rows = [
      { workspaceId: 'w1', eventId: 'e1' },
      { workspaceId: 'w1', eventId: 'e2' },
    ];
    const enqueued: { name: string; payload: unknown }[] = [];
    await eventsJobs({ client: () => client, pending: async () => rows }).sweep.run(
      {},
      context(enqueued),
    );
    expect(enqueued.map((e) => e.name)).toEqual(['events.publish_drain', 'events.publish_drain']);
    expect(enqueued.map((e) => e.payload)).toEqual([
      { workspaceId: 'w1', lane: 0 },
      { workspaceId: 'w1', lane: 1 },
    ]);
  });

  /**
   * The first sweep a process runs walks every workspace's
   * destinations outside the delivery boundary, and a walk that failed is
   * tried again by the next sweep rather than never.
   */
  it('walks the delivery boundary once per process, retrying a walk that failed', async () => {
    let walks = 0;
    let fail = true;
    const logged: string[] = [];
    const runtime: EventsRuntime = {
      client: () => client,
      pending: async () => [],
      boundary: async () => {
        walks += 1;
        if (fail) throw new Error('delivery service unavailable');
        return { workspaces: 2, tenants: 1, uncovered: [] };
      },
    };
    const jobs = eventsJobs(runtime);
    const ctx = () => {
      const c = context([]);
      (c as { log: (m: string) => void }).log = (m) => logged.push(m);
      return c;
    };
    await jobs.sweep.run({}, ctx());
    expect(walks).toBe(1);
    expect(logged.some((l) => l.includes('boundary walk failed'))).toBe(true);
    fail = false;
    await jobs.sweep.run({}, ctx());
    await jobs.sweep.run({}, ctx());
    expect(walks, 'once it has completed, a process does not walk again').toBe(2);
    expect(logged.some((l) => l.includes('boundary enforced across workspaces'))).toBe(true);
  });

  /*
   * The walk goes a slice per sweep, from where the last slice
   * stopped, publishing in between, and the sweep re-arms itself until the
   * walk is done.
   */
  it('walks the boundary a slice per sweep and publishes between slices', async () => {
    const slices: { after?: string; budgetMs: number }[] = [];
    const answers = [
      { workspaces: 2, tenants: 1, uncovered: [], next: 'w2' },
      { workspaces: 1, tenants: 0, uncovered: [] },
    ];
    const runtime: EventsRuntime = {
      client: () => client,
      pending: async () => [{ workspaceId: 'w1', eventId: 'e1' }],
      boundary: async (slice) => {
        slices.push(slice);
        return answers[slices.length - 1] ?? null;
      },
    };
    const jobs = eventsJobs(runtime);
    const first: { name: string; payload: unknown }[] = [];
    await jobs.sweep.run({}, context(first));
    expect(slices).toEqual([{ budgetMs: BOUNDARY_SLICE_MS }]);
    expect(BOUNDARY_SLICE_MS).toBeLessThan((jobs.sweep.queue?.expireInSeconds ?? 0) * 1000);
    expect(first.map((e) => e.name)).toEqual([
      'events.publish_drain',
      'events.publish_drain',
      'events.sweep',
    ]);
    const second: { name: string; payload: unknown }[] = [];
    await jobs.sweep.run({}, context(second));
    expect(slices[1]).toEqual({ after: 'w2', budgetMs: BOUNDARY_SLICE_MS });
    expect(second.map((e) => e.name)).toEqual(['events.publish_drain', 'events.publish_drain']);
    await jobs.sweep.run({}, context([]));
    expect(slices, 'a completed walk is not repeated').toHaveLength(2);
  });

  it('logs a failed walk through the failure summary, never the message', async () => {
    const fields: Record<string, unknown>[] = [];
    const secret = new Error('GET https://outpost.internal/api/v1?key=SECRET-MARKER failed');
    const run = async (runtime: EventsRuntime) => {
      const c = context([]);
      (c as { log: (m: string, f?: Record<string, unknown>) => void }).log = (m, f) => {
        if (m.includes('boundary walk failed')) fields.push(f ?? {});
      };
      await eventsJobs(runtime).sweep.run({}, c);
    };
    const boundary = async () => {
      throw secret;
    };
    await run({ client: () => client, pending: async () => [], boundary });
    await run({
      client: () => client,
      pending: async () => [],
      boundary,
      describeFailure: () => ({ error_class: 'Error', message: 'summarised' }),
    });
    expect(fields).toEqual([
      { error_class: 'Error' },
      { error_class: 'Error', message: 'summarised' },
    ]);
    expect(JSON.stringify(fields)).not.toContain('SECRET-MARKER');
  });

  /*
   * A slice can spend its whole budget, so the sweep enqueues its
   * publishing first and walks after; the per-publish check covers the
   * workspaces the walk has not reached yet.
   */
  it("enqueues the sweep's publishing before it walks a boundary slice", async () => {
    const enqueued: { name: string; payload: unknown }[] = [];
    const seenAtWalk: string[][] = [];
    await eventsJobs({
      client: () => client,
      pending: async () => [
        { workspaceId: 'w1', eventId: 'e1' },
        { workspaceId: 'w2', eventId: 'e2' },
      ],
      boundary: async () => {
        seenAtWalk.push(enqueued.map((e) => e.name));
        return { workspaces: 2, tenants: 0, uncovered: [], next: 'w2' };
      },
    }).sweep.run({}, context(enqueued));
    expect(seenAtWalk).toEqual([Array(4).fill('events.publish_drain')]);
    expect(enqueued.map((e) => e.name)).toEqual([
      ...Array(4).fill('events.publish_drain'),
      'events.sweep',
    ]);
  });

  it("logs a failed probe's OUTPOST_URL hint, which the failure summary replaces", async () => {
    const fields: Record<string, unknown>[] = [];
    const c = context([]);
    (c as { log: (m: string, f?: Record<string, unknown>) => void }).log = (m, f) => {
      if (m.includes('boundary walk failed')) fields.push(f ?? {});
    };
    await eventsJobs({
      client: () => client,
      pending: async () => [],
      boundary: async () => {
        throw new BoundaryProbeError();
      },
      // As the engine's summary does for an error it does not classify.
      describeFailure: () => ({
        error_class: 'BoundaryProbeError',
        message: 'Unexpected failure; see the error class, codes and frames.',
      }),
    }).sweep.run({}, c);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ error_class: 'BoundaryProbeError' });
    expect(String(fields[0]?.hint)).toContain('check OUTPOST_URL');
  });

  it('does not create another sweep chain for a full backlog', async () => {
    const rows = Array.from({ length: EVENTS_SWEEP_BATCH }, (_, i) => ({
      workspaceId: 'w1',
      eventId: `e${i}`,
    }));
    const enqueued: { name: string; payload: unknown }[] = [];
    await eventsJobs({ client: () => client, pending: async () => rows }).sweep.run(
      {},
      context(enqueued),
    );
    expect(enqueued.filter((e) => e.name === 'events.sweep')).toHaveLength(0);
    expect(enqueued.filter((e) => e.name === 'events.publish_drain')).toHaveLength(2);
  });
});

it('throttles only scheduled sweep sends and accepts a covered re-arm slot', async () => {
  const jobs = eventsJobs({
    client: () => client,
    pending: async () => [],
    boundary: async () => ({ next: 'w2', workspaces: 1, tenants: 1, uncovered: [] }),
  });
  const ctx = context([]);
  const enqueue = vi.fn(async () => null);
  ctx.enqueue = enqueue;
  await expect(jobs.sweep.run({}, ctx)).resolves.toBeUndefined();
  expect(jobs.sweep.queue).toMatchObject({ policy: 'singleton', retryLimit: 0 });
  expect(jobs.sweep.sendOptions).toBeUndefined();
  expect(EVENTS_SWEEP_SEND_OPTIONS).toEqual({
    singletonKey: 'events.sweep:scheduled',
    singletonSeconds: 5,
  });
  expect(enqueue).toHaveBeenCalledWith(
    jobs.sweep,
    {},
    {
      ...EVENTS_SWEEP_SEND_OPTIONS,
      startAfter: 5,
      singletonNextSlot: true,
    },
  );
});

it('inserts flat drain lanes in batches of 500 without falling back to individual sends', async () => {
  const workspaces = Array.from({ length: 251 }, (_, n) => ({ workspaceId: `workspace-${n}` }));
  const jobs = eventsJobs({
    client: () => client,
    pending: async () => [...workspaces, ...workspaces.slice(0, 1)],
  });
  const insert = vi.fn(async (_name, rows) => rows.map((row: { id: string }) => row.id));
  const send = vi.fn();
  const ctx = context([]);
  ctx.enqueueBatch = createBatchEnqueuer({ insert, send } as unknown as Parameters<
    typeof createBatchEnqueuer
  >[0]);
  await jobs.sweep.run({}, ctx);
  expect(send).not.toHaveBeenCalled();
  expect(insert).toHaveBeenCalledTimes(2);
  expect(insert.mock.calls.map((call) => call[1].length)).toEqual([500, 2]);
  const inserted = insert.mock.calls.flatMap((call) => call[1]);
  expect(new Set(inserted.map((row) => row.singletonKey)).size).toBe(502);
  for (const row of inserted) expect(row.priority).toBe(row.data.lane === 0 ? 1 : 0);
  expect(inserted.map((row) => row.data)).toEqual(
    expect.arrayContaining([
      { workspaceId: 'workspace-0', lane: 0 },
      { workspaceId: 'workspace-0', lane: 1 },
      { workspaceId: 'workspace-250', lane: 0 },
      { workspaceId: 'workspace-250', lane: 1 },
    ]),
  );
  // A second sweep can coalesce every lane without being considered a failure.
  insert.mockResolvedValue([]);
  await expect(jobs.sweep.run({}, ctx)).resolves.toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it('coalesces held replay by workspace and durable disable window', () => {
  const job = eventsJobs({ client: () => client }).held;
  expect(job.name).toBe('events.held');
  expect(job.queue).toMatchObject({ policy: 'stately', retryLimit: 8, expireInSeconds: 120 });
  expect(job.sendOptions?.({ workspaceId: 'workspace', holdId: 'window' })).toEqual({
    singletonKey: 'workspace:window',
  });
});

it('discovers disabled windows after normal drains and enqueues their durable outbox', async () => {
  const enqueued: { name: string; payload: unknown }[] = [];
  const discover = vi.fn(async () => {
    expect(enqueued.map((j) => j.name)).toEqual(['events.publish_drain', 'events.publish_drain']);
  });
  const jobs = eventsJobs({
    client: () => client,
    pending: async () => [{ workspaceId: 'workspace' }],
    discoverHeld: discover,
    heldPending: async () => [{ workspaceId: 'workspace', holdId: 'window' }],
  });
  await jobs.sweep.run({}, context(enqueued));
  expect(discover).toHaveBeenCalledOnce();
  expect(enqueued.at(-1)).toEqual({
    name: 'events.held',
    payload: { workspaceId: 'workspace', holdId: 'window' },
  });
});
