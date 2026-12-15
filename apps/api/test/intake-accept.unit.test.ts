/** Real receivers/admission/router; a statement-counting in-memory DB boundary. */
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GenericConfig } from '@ocmgr/connector-generic';
import type { TenantDb } from '@ocmgr/db';
import { recordShortUrlSecret } from '@ocmgr/engine';
import { recordMetric } from '@ocmgr/telemetry';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { createRelabelRouter, type JobHandles } from '../../../packages/cli/src/worker.js';
import { ApiError, STATUS, toApiError } from '../src/errors.js';
import { inboundWebhookRouter } from '../src/inbound-webhooks.js';
import { nativeWebhookRouter } from '../src/native-webhooks.js';
import type { ApiEnv } from '../src/principal.js';
import { webhookIngress } from '../src/rate-limit.js';
import { withCachedWebhookConnection } from '../src/webhook-connection-cache.js';

interface FakeTx {
  statement(): Promise<void>;
  state: {
    row: Record<string, unknown> | undefined;
    credentials: Record<string, string>;
    receipts: unknown[];
    groupId: string | undefined;
  };
}
vi.mock('@ocmgr/engine', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/engine')>()),
  recordShortUrlSecret: vi.fn(async () => true),
  readCredentials: async (tx: FakeTx) => {
    await tx.statement();
    return structuredClone(tx.state.credentials);
  },
  readCredentialsForReceipt: async (tx: FakeTx) => {
    await tx.statement();
    if (!tx.state.row) throw new ApiError('NOT_FOUND', 'No such connection.');
    await tx.statement();
    return {
      connection: structuredClone(tx.state.row),
      credentials: structuredClone(tx.state.credentials),
    };
  },
  recordInbound: async (tx: FakeTx, input: unknown) => {
    await tx.statement();
    tx.state.receipts.push(input);
    return { inbound_event_id: randomUUID(), duplicate: false };
  },
  inboundJobGroups: async (tx: FakeTx, ids: string[]) => {
    await tx.statement();
    return ids.map((id) => ({ id, groupId: tx.state.groupId }));
  },
}));
vi.mock('@ocmgr/telemetry', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/telemetry')>()),
  recordMetric: vi.fn(),
}));
vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  readUsageLimit: async () => undefined, // self-hosted: no usage query
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const secret = 'webhook-secret-at-least-thirty-two-characters';
function fixture(kind: 'generic' | 'github' | 'piece' = 'generic', slots = 8) {
  const id = randomUUID(),
    workspaceId = randomUUID();
  const state: FakeTx['state'] = {
    row: {
      id,
      workspaceId,
      kind: kind === 'piece' ? 'generic' : kind,
      config:
        kind === 'github'
          ? { org: 'example' }
          : kind === 'piece'
            ? { connector: 'piece:hubspot', enabled: true }
            : {},
    },
    credentials: kind === 'github' ? { webhook_secret: secret } : { secret },
    receipts: [],
    groupId: 'subject-group',
  };
  const counts = { api: 0, boss: 0, statements: 0, delayMs: 0 };
  const statement = async () => {
    counts.statements++;
    if (counts.delayMs) await delay(counts.delayMs);
  };
  const tx = {
    state,
    statement,
    select: () => ({
      from: () => ({
        where: async () => {
          await statement();
          return state.row ? [structuredClone(state.row)] : [];
        },
      }),
    }),
  };
  const transaction = async <T>(run: (tx: unknown) => Promise<T>) => {
    counts.api++; // BEGIN on the API pool, SET LOCAL, callback, COMMIT
    await statement();
    await statement();
    try {
      return await run(tx);
    } finally {
      await statement();
    }
  };
  const db = {
    tenant: (_ws: string, run: (tx: unknown) => Promise<unknown>) => transaction(run),
    sweeper: transaction,
  } as unknown as TenantDb;
  const enqueue = vi.fn(async (_job: unknown, _payload: unknown, _options: unknown) => {
    // sendInbound's existing queuedInboundIds SELECT, then pg-boss's INSERT.
    counts.boss += 2;
    await statement();
    await statement();
  });
  const router = createRelabelRouter({
    db,
    connectionString: 'unused',
    buildWorker: () =>
      ({
        inbound: { process: { name: 'ingest.inbound' } },
        worker: { start: async () => {}, stop: async () => {}, enqueue },
      }) as unknown as JobHandles,
  });
  const notify = vi.fn(router.inboundReceived);
  const app = new Hono<ApiEnv>();
  app.onError((err, c) => {
    const api = toApiError(err);
    return c.json({ error: api.code }, STATUS[api.code]);
  });
  app.use(
    '*',
    webhookIngress(
      { limit: 100_000, intervalSeconds: 3600 },
      {
        receiving: 256,
        receivingPerClient: 256,
        databaseSlots: slots,
        databaseWaitMs: 5000,
        queue: 256,
      },
    ),
  );
  const deps = { db, enqueueInbound: notify };
  app.route('/', kind === 'github' ? nativeWebhookRouter(deps) : inboundWebhookRouter(deps));
  let sequence = 0;
  const post = async (key = secret) => {
    const raw = JSON.stringify({
      users: [{ id: String(sequence++) }],
      organization: { login: 'example' },
    });
    return app.request(`/webhooks/${kind}/${id}${kind === 'piece' ? `/${key}` : ''}`, {
      method: 'POST',
      body: raw,
      headers: {
        [kind === 'github' ? 'x-hub-signature-256' : 'x-ocmgr-signature']:
          `sha256=${createHmac('sha256', key).update(raw).digest('hex')}`,
        ...(kind === 'github' ? { 'x-github-event': 'ping' } : {}),
      },
    });
  };
  const reset = () => {
    counts.api = 0;
    counts.boss = 0;
    counts.statements = 0;
  };
  return { state, counts, post, reset, enqueue, notify, router, db, deps, id, workspaceId };
}

it.each(['generic', 'github'] as const)(
  '%s skips enqueue at the process cap while preserving the committed receipt and 202',
  async (kind) => {
    vi.stubEnv('OCMGR_WEBHOOK_ENQUEUE_INFLIGHT', '1');
    const firstServer = fixture(kind, 1);
    const secondServer = fixture(kind === 'generic' ? 'github' : 'generic', 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    firstServer.notify.mockImplementationOnce(async () => held);
    const first = firstServer.post();
    await vi.waitFor(() => expect(firstServer.notify).toHaveBeenCalledOnce());
    let response: Response | undefined;
    const second = secondServer.post().then((res) => {
      response = res;
    });
    try {
      await vi.waitFor(() => expect(response?.status).toBe(202), { timeout: 300 });
      expect(secondServer.state.receipts).toHaveLength(1);
      expect(secondServer.notify).not.toHaveBeenCalled();
      expect(secondServer.enqueue).not.toHaveBeenCalled();
      expect(recordMetric).toHaveBeenCalledWith('datum.webhook.enqueue_skipped', 1);
    } finally {
      release();
      await first;
      await second;
    }
    // A completed enqueue returns its permit for the next receipt.
    expect((await secondServer.post()).status).toBe(202);
    expect(secondServer.enqueue).toHaveBeenCalledOnce();
  },
);

it('releases the enqueue permit after a rejected notification', async () => {
  vi.stubEnv('OCMGR_WEBHOOK_ENQUEUE_INFLIGHT', '1');
  const f = fixture();
  f.notify.mockRejectedValueOnce(new Error('queue unavailable'));
  expect((await f.post()).status).toBe(202);
  expect((await f.post()).status).toBe(202);
  expect(f.notify).toHaveBeenCalledTimes(2);
  expect(f.enqueue).toHaveBeenCalledOnce();
});

it('defaults to at most 32 in-flight webhook enqueues', async () => {
  vi.stubEnv('OCMGR_WEBHOOK_ENQUEUE_INFLIGHT', '');
  const f = fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.notify.mockImplementation(async () => held);
  const active = Array.from({ length: 32 }, () => f.post());
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(32));
  let response: Response | undefined;
  const overflow = f.post().then((res) => {
    response = res;
  });
  try {
    await vi.waitFor(() => expect(response?.status).toBe(202), { timeout: 300 });
    expect(f.notify).toHaveBeenCalledTimes(32);
    expect(f.state.receipts).toHaveLength(33);
  } finally {
    release();
    await Promise.all([...active, overflow]);
  }
});

it('records a cached piece short-secret refusal only once across its fresh retry', async () => {
  const f = fixture('piece');
  f.state.credentials = { secret: 'short' };
  // A positive load can be cached before another delivery finishes verification.
  await withCachedWebhookConnection(
    f.deps,
    `piece:${f.id}`,
    async () => ({
      target: { workspaceId: f.workspaceId },
      loaded: {
        row: structuredClone(f.state.row),
        stored: structuredClone(f.state.credentials),
        config: GenericConfig.parse({}),
      },
    }),
    async () => undefined,
  );
  expect((await f.post('short')).status).toBe(404);
  expect(recordShortUrlSecret).toHaveBeenCalledTimes(1);
  expect(f.state.receipts).toHaveLength(0);
  // The next request still records its own refusal.
  expect((await f.post('short')).status).toBe(404);
  expect(recordShortUrlSecret).toHaveBeenCalledTimes(2);
});

it.each(['generic', 'github'] as const)(
  '%s warm acceptance uses one API transaction plus queue preflight and insert',
  async (kind) => {
    const f = fixture(kind);
    expect((await f.post()).status).toBe(202);
    f.reset();
    expect((await f.post()).status).toBe(202);
    console.log(`${kind}: API=${f.counts.api}, queue=${f.counts.boss}`);
    expect(f.counts).toMatchObject({ api: 1, boss: 2 });
    expect(f.enqueue.mock.calls.at(-1)).toEqual([
      { name: 'ingest.inbound' },
      expect.any(Object),
      { group: { id: 'subject-group' } },
    ]);
  },
);

it.each(['generic', 'github'] as const)(
  '%s frees its only slot before enqueue resolves, including the final release',
  async (kind) => {
    const f = fixture(kind, 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.notify.mockImplementationOnce(async () => held);
    const first = f.post();
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
    let secondDone = false;
    const second = f.post().then((res) => {
      secondDone = true;
      return res;
    });
    try {
      await vi.waitFor(() => expect(secondDone).toBe(true), { timeout: 300 });
    } finally {
      release();
      await first;
      await second;
    }
    expect((await f.post()).status).toBe(202);
  },
);

it.each(['generic', 'github'] as const)(
  '%s retries stale rotated credentials once and evicts failed verification',
  async (kind) => {
    vi.stubEnv('OCMGR_WEBHOOK_CONNECTION_CACHE_MS', '30000');
    const f = fixture(kind);
    expect((await f.post()).status).toBe(202);
    expect(f.state.receipts).toHaveLength(1);
    f.reset();
    f.state.credentials =
      kind === 'github' ? { webhook_secret: `${secret}-new` } : { secret: `${secret}-new` };
    expect((await f.post()).status).toBe(kind === 'github' ? 401 : 404);
    expect(f.counts.api).toBe(3); // failed cached fence, fresh target, fresh credentials
    expect(f.state.receipts).toHaveLength(1);
    f.reset();
    expect((await f.post(`${secret}-new`)).status).toBe(202);
    expect(f.state.receipts).toHaveLength(2);
    expect(f.counts.api).toBe(3); // verification failure evicted even the fresh value
  },
);

it.each(['generic', 'github'] as const)(
  '%s accepts a newly rotated signing key on its first request',
  async (kind) => {
    const f = fixture(kind);
    await f.post();
    f.reset();
    await f.post();
    expect(f.counts.api).toBe(1);
    f.state.credentials =
      kind === 'github' ? { webhook_secret: `${secret}-new` } : { secret: `${secret}-new` };
    expect((await f.post(`${secret}-new`)).status).toBe(202);
  },
);

it.each(['generic', 'github'] as const)(
  '%s removes deleted connections from the positive cache',
  async (kind) => {
    const f = fixture(kind);
    await f.post();
    f.reset();
    await f.post();
    expect(f.counts.api).toBe(1);
    f.state.row = undefined;
    expect((await f.post()).status).toBe(404);
    f.reset();
    expect((await f.post()).status).toBe(404);
    expect(f.counts.api).toBe(1); // only target lookup, no cached tenant fence
  },
);

it('uses changed generic config after one transparent retry', async () => {
  const f = fixture();
  await f.post();
  f.reset();
  await f.post();
  expect(f.counts.api).toBe(1);
  f.reset();
  if (f.state.row) f.state.row.config = { dedupeKey: '/users/0/id' };
  expect((await f.post()).status).toBe(202);
  expect(f.counts.api).toBe(4); // fence, target, load, new receipt
  expect(f.state.receipts.at(-1)).toMatchObject({ providerEventId: '2' });
});

it('refuses a cached piece immediately after it is disabled', async () => {
  const f = fixture('piece');
  expect((await f.post()).status).toBe(202);
  f.reset();
  if (f.state.row) f.state.row.config = { connector: 'piece:hubspot', enabled: false };
  expect((await f.post()).status).toBe(404);
  expect(f.counts.api).toBe(3);
  expect(f.state.receipts).toHaveLength(1);
});

it.each(['generic', 'github'] as const)(
  '%s expires at 30 seconds without extending TTL on a hit',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    const f = fixture(kind);
    await f.post();
    f.reset();
    vi.setSystemTime(new Date('2026-12-15T00:00:29.999Z'));
    await f.post();
    expect(f.counts.api).toBe(1);
    f.reset();
    vi.setSystemTime(new Date('2026-12-15T00:00:30Z'));
    await f.post();
    expect(f.counts.api).toBe(3);
  },
);

it.each(['generic', 'github'] as const)('%s supports disabling the cache', async (kind) => {
  vi.stubEnv('OCMGR_WEBHOOK_CONNECTION_CACHE_MS', '0');
  const f = fixture(kind);
  await f.post();
  f.reset();
  await f.post();
  expect(f.counts.api).toBe(3);
  expect(f.counts.boss).toBe(2);
});

it('does not read a group again when the receipt explicitly has no group; legacy callers still read it', async () => {
  const f = fixture();
  f.state.groupId = undefined;
  await f.post();
  f.reset();
  await f.post();
  expect(f.counts.api).toBe(1);
  expect(f.enqueue.mock.calls.at(-1)?.[2]).toEqual({});
  f.reset();
  await f.router.inboundReceived('workspace', 'receipt');
  expect(f.counts.api).toBe(1);
});

it('benchmarks 32 warm accepted webhooks with 8 slots and 50 ms per simulated SQL statement', async () => {
  const f = fixture();
  await f.post();
  f.reset();
  f.counts.delayMs = 50;
  const start = performance.now();
  const responses = await Promise.all(Array.from({ length: 32 }, () => f.post()));
  const seconds = (performance.now() - start) / 1000;
  console.log(
    `intake bench: ${responses.filter((r) => r.status === 202).length}/32 accepted, ${(32 / seconds).toFixed(2)} webhooks/s, ${seconds.toFixed(3)}s, API=${f.counts.api}, queue=${f.counts.boss}, statements=${f.counts.statements}`,
  );
  expect(responses.every((r) => r.status === 202)).toBe(true);
  expect(f.counts.api).toBe(32);
});

it('preserves the native verifier refusal for invalid stored config', async () => {
  const f = fixture('github');
  if (f.state.row) f.state.row.config = {};
  expect((await f.post()).status).toBe(401);
});
