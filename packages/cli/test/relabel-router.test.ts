/**
 * The relabel router `serve` and a stdio `ocmgr mcp` hold for the life of the
 * process. A failed enqueue pauses retries; it must not disable routing for
 * every workspace until a restart. A recovered queue must be used again.
 */
import type { TenantDb } from '@ocmgr/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRelabelRouter,
  type JobHandles,
  RELABEL_RETRY_MS,
  WORKER_LIVE_MEMO_MS,
} from '../src/worker.js';

vi.mock('@ocmgr/engine', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/engine')>()),
  inboundJobGroups: async (tx: { workspaceId: string }, ids: string[]) =>
    ids.map((id) => ({ workspaceId: tx.workspaceId, id, groupId: 'stored-subject-group' })),
}));
const receiptDb = {
  tenant: async (workspaceId: string, run: (tx: unknown) => unknown) => run({ workspaceId }),
} as unknown as TenantDb;

/** The database half answers "yes, there is something to enqueue" without SQL. */
const db = {
  tenant: async (_workspaceId: string, _run: unknown) => ['member-1'],
} as unknown as TenantDb;

/** A pg-boss handle whose start and send fail while `down` is true. */
function flakyQueue() {
  const state = {
    down: true,
    starts: 0,
    stops: 0,
    sent: [] as unknown[],
    options: [] as unknown[],
  };
  const build = (): JobHandles =>
    ({
      jobs: { evaluate: { name: 'route.evaluate' }, relabel: { name: 'route.relabel' } },
      inbound: { process: { name: 'ingest.inbound' } },
      segments: { refresh: { name: 'segment.refresh' } },
      worker: {
        start: async () => {
          state.starts += 1;
          if (state.down) throw new Error('connect ECONNREFUSED');
        },
        stop: async () => {
          state.stops += 1;
        },
        enqueue: async (_job: unknown, payload: unknown, options?: unknown) => {
          if (state.down) throw new Error('Connection terminated unexpectedly');
          state.sent.push(payload);
          state.options.push(options);
          return 'job-id';
        },
      },
    }) as unknown as JobHandles;
  return { state, build };
}

describe('createRelabelRouter', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each(['https://login.ocmgr.com', ''])(
    'persists GitHub failure markers with relay %j and exposes failed writes for retry',
    async (relay) => {
      vi.stubEnv('OCMGR_OAUTH_RELAY_URL', relay);
      const { state, build } = flakyQueue();
      const ops = {
        query: vi.fn(async () => {
          throw new Error('must not check worker liveness');
        }),
      };
      const router = createRelabelRouter({
        db,
        ops,
        connectionString: 'postgres://unused',
        buildWorker: build,
      });
      const failedAt = '2026-12-06T12:00:00.000Z';
      await expect(router.githubIntakeFailed(failedAt)).rejects.toThrow('ECONNREFUSED');
      expect(state.stops).toBe(1);
      state.down = false;
      await router.githubIntakeFailed(failedAt);
      expect(state.sent).toEqual([{ failedAt }]);
      expect(state.options).toEqual([{ startAfter: 60 }]);
      expect(ops.query).not.toHaveBeenCalled();
      state.down = true;
      await expect(router.githubIntakeFailed(failedAt)).rejects.toThrow('terminated');
      await router.close();
    },
  );
  it('pauses after a failure and uses the queue again once it is back', async () => {
    const { state, build } = flakyQueue();
    let clock = 1_000_000;
    const warnings: string[] = [];
    const router = createRelabelRouter({
      db,
      connectionString: 'postgres://unused',
      buildWorker: build,
      now: () => clock,
      warn: (m) => warnings.push(m),
    });

    await router.membersChanged('ws-1', ['member-1']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ECONNREFUSED');
    // The half-started handle is closed rather than leaked per retry.
    expect(state.stops).toBe(1);

    // Inside the pause nothing reaches the queue, and nothing more is warned.
    await router.activityTagged('ws-2', 'event-1');
    expect(state.starts).toBe(1);
    expect(warnings).toHaveLength(1);

    // Still down after the pause: one more attempt, a longer pause.
    clock += RELABEL_RETRY_MS.first;
    await router.toneWritten('ws-1', ['event-2']);
    expect(state.starts).toBe(2);
    expect(warnings).toHaveLength(2);
    clock += RELABEL_RETRY_MS.first;
    await router.membersChanged('ws-1', ['member-1']);
    expect(state.starts).toBe(2);

    // The queue recovers: the next call after the pause enqueues, for any workspace.
    state.down = false;
    clock += RELABEL_RETRY_MS.first;
    await router.membersChanged('ws-3', ['member-1']);
    await router.activityTagged('ws-2', 'event-3');
    expect(router.enqueued).toBe(2);
    expect(state.sent).toEqual([
      { workspaceId: 'ws-3', memberId: 'member-1' },
      { workspaceId: 'ws-2', activityId: 'event-3', activityTagged: true },
    ]);

    // A failure on an open handle (a Postgres restart) pauses again from the
    // shortest pause, and the same handle is used once the database is back.
    state.down = true;
    await router.membersChanged('ws-1', ['member-1']);
    expect(warnings).toHaveLength(3);
    state.down = false;
    clock += RELABEL_RETRY_MS.first;
    await router.membersChanged('ws-1', ['member-1']);
    expect(router.enqueued).toBe(3);
    expect(state.starts).toBe(3);

    await router.close();
  });

  it('queues webhook receipts on one shared handle, never failing the receipt', async () => {
    // Every receipt shares one pg-boss handle, avoiding queue setup per
    // delivery inside the request.
    const { state, build } = flakyQueue();
    state.down = false;
    const router = createRelabelRouter({
      db: receiptDb,
      connectionString: 'postgres://unused',
      buildWorker: build,
    });
    await router.inboundReceived('ws-1', 'receipt-1');
    await router.inboundReceived('ws-2', 'receipt-2');
    expect(state.starts).toBe(1);
    expect(state.sent).toEqual([
      { workspaceId: 'ws-1', id: 'receipt-1' },
      { workspaceId: 'ws-2', id: 'receipt-2' },
    ]);
    expect(state.options).toEqual([
      { group: { id: 'stored-subject-group' } },
      { group: { id: 'stored-subject-group' } },
    ]);
    // Receipts are not relabels: the command's own count is unchanged.
    expect(router.enqueued).toBe(0);
    state.down = true;
    await expect(router.inboundReceived('ws-1', 'receipt-3')).resolves.toBeUndefined();
    await router.close();
  });

  it.each(['missing', 'lookup error'])(
    'queues receipts without a group when the lookup is %s',
    async (lookup) => {
      const { state, build } = flakyQueue();
      state.down = false;
      const warn = vi.fn();
      const router = createRelabelRouter({
        db: {
          tenant: async () => {
            if (lookup === 'lookup error') throw new Error('lookup failed');
            return [];
          },
        } as unknown as TenantDb,
        connectionString: 'postgres://unused',
        buildWorker: build,
        warn,
      });
      await router.inboundReceived('ws-1', 'receipt-1');
      await router.inboundReceived('ws-1', 'receipt-2');
      expect(state.sent).toEqual([
        { workspaceId: 'ws-1', id: 'receipt-1' },
        { workspaceId: 'ws-1', id: 'receipt-2' },
      ]);
      expect(warn).toHaveBeenCalledTimes(lookup === 'lookup error' ? 2 : 0);
      if (lookup === 'lookup error') {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Queuing without a group'));
      }
      await router.close();
    },
  );

  it('asks whether a worker is alive once per memo, and again after a no', async () => {
    const { state, build } = flakyQueue();
    state.down = false;
    let clock = 1_000_000;
    let age: number | null = null;
    let asked = 0;
    const ops = {
      query: async <R>(text: string) => {
        if (text.includes('to_regclass')) return { rows: [{ present: true }] as R[] };
        asked += 1;
        return { rows: [{ age }] as R[] };
      },
    };
    const router = createRelabelRouter({
      db: receiptDb,
      connectionString: 'postgres://unused',
      buildWorker: build,
      now: () => clock,
      ops,
    });
    // No completed canary: nothing is queued, and the next receipt asks again.
    await router.inboundReceived('ws-1', 'receipt-1');
    await router.inboundReceived('ws-1', 'receipt-2');
    expect(asked).toBe(2);
    expect(state.sent).toEqual([]);
    // A fresh canary: one question covers every receipt inside the memo.
    age = 30;
    await router.inboundReceived('ws-1', 'receipt-3');
    await router.inboundReceived('ws-2', 'receipt-4');
    expect(asked).toBe(3);
    expect(state.sent).toHaveLength(2);
    clock += WORKER_LIVE_MEMO_MS;
    age = null;
    await router.inboundReceived('ws-1', 'receipt-5');
    expect(asked).toBe(4);
    expect(state.sent).toHaveLength(2);
    await router.close();
  });

  it('sends segment.refresh for what a committed save deferred, only with a live worker', async () => {
    const { state, build } = flakyQueue();
    state.down = false;
    let deferred: string[] = [];
    const segmentDb = {
      tenant: async () => deferred,
    } as unknown as TenantDb;
    let age: number | null = null;
    const ops = {
      query: async <R>(text: string) => {
        if (text.includes('to_regclass')) return { rows: [{ present: true }] as R[] };
        return { rows: [{ age }] as R[] };
      },
    };
    const router = createRelabelRouter({
      db: segmentDb,
      connectionString: 'postgres://unused',
      buildWorker: build,
      ops,
    });
    // Nothing deferred: pg-boss is never opened.
    await router.segmentsDeferred('ws-1');
    expect(state.starts).toBe(0);
    // Deferred, but no worker alive: the mark stays for whichever worker starts.
    deferred = ['segment-a', 'segment-b'];
    await router.segmentsDeferred('ws-1');
    expect(state.starts).toBe(0);
    expect(state.sent).toEqual([]);
    // A live worker: one refresh per deferred segment, in this workspace.
    age = 30;
    await router.segmentsDeferred('ws-1');
    expect(state.sent).toEqual([
      { workspaceId: 'ws-1', segmentId: 'segment-a' },
      { workspaceId: 'ws-1', segmentId: 'segment-b' },
    ]);
    expect(router.enqueued).toBe(2);
    await router.close();
  });

  it('caps the pause, so a long outage costs one attempt a minute', async () => {
    const { state, build } = flakyQueue();
    let clock = 0;
    const router = createRelabelRouter({
      db,
      connectionString: 'postgres://unused',
      buildWorker: build,
      now: () => clock,
    });
    for (let i = 0; i < 10; i += 1) {
      await router.membersChanged('ws-1', ['member-1']);
      clock += RELABEL_RETRY_MS.max;
    }
    expect(state.starts).toBe(10);
    state.down = false;
    await router.membersChanged('ws-1', ['member-1']);
    expect(router.enqueued).toBe(1);
    await router.close();
  });
});
