import { randomUUID } from 'node:crypto';
import { GenericConfig, mapGenericPayload } from '@ocmgr/connector-generic';
import { createSlackApiConnector, SlackApiConfig } from '@ocmgr/connector-slack';
import { MembersBusyError, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { fakeSlack } from '../../connectors/slack/test/fake-slack.js';
import {
  type InboundPreparation,
  type InboundPrepare,
  mergeInboundFetch,
  processInbound,
} from '../src/inbound.js';
import { inboundJobs } from '../src/inbound-jobs.js';
import { mergeableInbound } from '../src/inbound-mergeable.js';
import { IdentityMembershipChanged } from '../src/ingest-member-locks.js';
import * as ingestTransactions from '../src/ingest-transaction.js';
import { ingestTransaction, SegmentDefinitionWrite } from '../src/ingest-transaction.js';

type Prepared = Awaited<ReturnType<InboundPrepare>>;
const result = (): Prepared => ({ page: { fragments: [], activities: [] } });
it('restores fetch order after an unordered receipt query before preparing greedy candidates', async () => {
  const workspaceId = randomUUID();
  const connection = {
    id: randomUUID(),
    kind: 'generic',
    status: 'active',
    config: { connector: 'fixture-merge' },
  };
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const entries = ids.map((id) => ({
    row: {
      id,
      connectionId: connection.id,
      adapter: 'connector',
      status: 'received',
      verified: true,
      replayedFrom: null,
      providerEventId: id,
      payload: {},
    },
    historicalGitHubInstallation: null,
  }));
  const tx = {
    execute: vi.fn(),
    select: () => ({
      from: (table: unknown) => {
        const query = {
          innerJoin: () => query,
          where: async () =>
            table === schema.inboundEvents
              ? [entries[2], entries[0], entries[1]]
              : table === schema.connections
                ? [connection]
                : [],
        };
        return query;
      },
    }),
  };
  const tenant = vi.fn(async (_ws: string, run: (tx: TenantTx) => Promise<unknown>) =>
    run(tx as unknown as TenantTx),
  );
  // No commit is needed to prove the load-to-prepare ordering boundary.
  const prepare = vi.fn<InboundPrepare>(async () => ({ ...result(), discard: 'unit-order' }));
  const dispatch = vi.fn();
  const done = await mergeInboundFetch({ tenant } as unknown as TenantDb, workspaceId, ids, {
    deadline: Date.now() + 20_000,
    now: () => new Date(),
    prepare,
    dispatch,
  });
  expect(prepare.mock.calls.map(([input]) => input.row.id)).toEqual(ids);
  expect(tenant).toHaveBeenCalledOnce();
  expect(done.size).toBe(0);
  expect(dispatch).not.toHaveBeenCalled();
});

it('accepts the reviewed vocabulary and an unchanged piece store', () => {
  const prepared = result();
  expect(mergeableInbound('push', prepared)).toBe(true);
  prepared.page = {
    ...prepared.page,
    labels: [],
    threads: [],
    events: [],
    stats: { fetched: 1 },
    pieceStore: { a: 1 },
  };
  expect(mergeableInbound('connector', prepared, { a: 1 })).toBe(true);
  expect(mergeableInbound('connector', prepared, { a: 2 })).toBe(false);
});
it.each([
  'presence',
  'crmAssertions',
  'attendance',
  'gamification',
  'quizResults',
  'confirmedSlackChannel',
  'discardPrivateContent',
  'discardUnselectedChannel',
  'futureSideEffect',
])('refuses %s, including empty side effects', (key) => {
  const prepared = result();
  Object.assign(prepared.page, { [key]: [] });
  expect(mergeableInbound('connector', prepared)).toBe(false);
});
it('refuses manual, discard and config changes', () => {
  expect(mergeableInbound('manual', result())).toBe(false);
  expect(mergeableInbound('connector', { ...result(), discard: 'private' })).toBe(false);
  expect(mergeableInbound('connector', { ...result(), configPatch: {} })).toBe(false);
});
it.each([
  ['discourse', 'like'],
  ['discourse', 'li\0ke'],
  ['github', 'commit'],
  ['github', 'com\0mit'],
])('refuses %s %s actor repair', (source, type) => {
  const prepared = result();
  prepared.page.activities.push({ source, type } as Prepared['page']['activities'][number]);
  expect(mergeableInbound('connector', prepared)).toBe(false);
});
it('keeps the default job shape and allocates a lazy coordinator only when enabled', () => {
  vi.stubEnv('OCMGR_INBOUND_MERGE', 'off');
  vi.stubEnv('OCMGR_INBOUND_MAX_SHARE', '0');
  try {
    const dispatch = vi.fn();
    const off = inboundJobs({ dispatch }).process;
    expect(off.work).toEqual({
      inboundMaxShare: 0,
      localConcurrency: 8,
      groupConcurrency: 1,
      notifyPollingIntervalSeconds: 2,
    });
    expect(off.prepareBatch).toBeUndefined();
    vi.stubEnv('OCMGR_INBOUND_MERGE', 'on');
    const on = inboundJobs({ dispatch }).process;
    expect(on.work).toMatchObject({ batchSize: 16, localConcurrency: 8, groupConcurrency: 1 });
    expect(on.queue?.expireInSeconds).toBe(300);
    expect(typeof on.prepareBatch?.([], Date.now() + 300_000)).toBe('function');
    expect(dispatch).not.toHaveBeenCalled();
    expect(inboundJobs({ dispatch, name: 'piece.inbound' }).process.prepareBatch).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('accepts the real generic mapper including its inert null cursor', () => {
  const page = mapGenericPayload(
    {
      connectionId: randomUUID(),
      ingestRunId: randomUUID(),
      config: GenericConfig.parse({}),
      credentials: {},
      now: () => '2026-11-01T00:00:00Z',
    },
    {
      users: [{ id: 'a', name: 'Alice' }],
      activities: [
        { id: 'event', userId: 'a', type: 'joined', occurredAt: '2026-11-01T00:00:00Z' },
      ],
    },
  );
  expect(mergeableInbound('push', { page })).toBe(true);
  expect(page.fragments[0]?.externalId).toBe('id:a');
  expect(page.activities[0]?.identityExternalId).toBe('id:a');
});

it.each([new MembersBusyError(), new SegmentDefinitionWrite(), new IdentityMembershipChanged()])(
  'rolls a merged attempt back without retrying or escalating (%s)',
  async (error) => {
    const tenant = vi.fn(async (_ws: string, run: (tx: TenantTx) => Promise<unknown>) =>
      run({} as TenantTx),
    );
    const commit = vi.fn(async (_tx: TenantTx, _mode: 'shared' | 'exclusive') => {
      throw error;
    });
    await expect(
      ingestTransaction({ tenant } as Pick<TenantDb, 'tenant'>, randomUUID(), commit, {
        singleAttempt: true,
        memberBusyRetries: 3,
        exclusiveOnBusy: true,
      }),
    ).rejects.toBe(error);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]?.[1]).toBe('shared');
  },
);

it.each([false, true])(
  'prepares queued Slack channel receipts once with uncached actors (rate limit: %s)',
  async (rateLimited) => {
    const fixture = slackFetchFixture(rateLimited);
    // Exercise the real queue, coordinator, connector and single-receipt retry
    // handler. Only the database commit is replaced: this suite opens no DB.
    const commit = vi.spyOn(ingestTransactions, 'ingestTransaction').mockResolvedValue(null);
    try {
      const job = inboundJobs({ prepare: fixture.prepare, dispatch: vi.fn() }).process;
      const payloads = fixture.rows.map((row) => ({
        workspaceId: fixture.workspaceId,
        id: row.id,
      }));
      const run = job.prepareBatch?.(payloads, Date.now() + 300_000);
      expect(run).toBeTypeOf('function');
      if (!run) throw new Error('default-on batch handler missing');
      const outcomes = await Promise.allSettled(payloads.map((p) => run(p, fixture.ctx)));
      if (!rateLimited) {
        for (const call of fixture.prepare.mock.results) await call.value;
      }
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(fixture.prepare.mock.calls.map(([input]) => input.row.id)).toEqual(
        fixture.rows.map((row) => row.id),
      );
      expect(fixture.fake.calls.filter((method) => method === 'users.info')).toHaveLength(2);
      expect(commit).toHaveBeenCalledTimes(rateLimited ? 1 : 2);
      if (rateLimited) {
        const deferred = fixture.rows.find((row) => row.nextAttemptAt);
        expect(deferred?.nextAttemptAt).toEqual(new Date(fixture.ctx.now().getTime() + 3000));
        expect(deferred?.status).toBe('received');
        expect(deferred?.error).toMatch(/requested delay/);
        if (!deferred) throw new Error('missing deferred receipt');
        const p = { workspaceId: fixture.workspaceId, id: deferred.id };
        // An early duplicate queue job respects the durable eligibility clock.
        await job.run(p, fixture.ctx);
        expect(fixture.prepare).toHaveBeenCalledTimes(2);
        fixture.advance(3001);
        await job.run(p, fixture.ctx);
        expect(fixture.prepare).toHaveBeenCalledTimes(3);
        expect(fixture.fake.calls.filter((method) => method === 'users.info')).toHaveLength(3);
      } else {
        for (const call of fixture.prepare.mock.results) {
          const prepared = await call.value;
          expect(prepared.page.confirmedSlackChannel).toBe(true);
        }
      }
    } finally {
      commit.mockRestore();
    }
  },
);

it.each(['page', 'row', 'connection'])(
  'falls back successfully when the %s cannot be cloned for preparation reuse',
  async (nonCloneable) => {
    const fixture = slackFetchFixture();
    const first = fixture.rows[0];
    if (!first) throw new Error('missing receipt');
    const value = () => 'not cloneable';
    if (nonCloneable === 'row') Object.assign(first.payload, { value });
    else if (nonCloneable === 'connection') Object.assign(fixture.connection.config, { value });
    const prepare = vi.fn<InboundPrepare>(async (input) => {
      const prepared = await fixture.prepare(input);
      if (nonCloneable === 'page' && input.row.id === first.id)
        Object.assign(prepared.page, { value });
      return prepared;
    });
    const commit = vi.spyOn(ingestTransactions, 'ingestTransaction').mockResolvedValue(null);
    try {
      const job = inboundJobs({ prepare, dispatch: vi.fn() }).process;
      const payloads = fixture.rows.map((row) => ({
        workspaceId: fixture.workspaceId,
        id: row.id,
      }));
      const run = job.prepareBatch?.(payloads, Date.now() + 300_000);
      if (!run) throw new Error('default-on batch handler missing');
      const outcomes = await Promise.allSettled(
        payloads.map((payload) => run(payload, fixture.ctx)),
      );
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(commit).toHaveBeenCalledTimes(2);
      for (const row of fixture.rows) {
        // Unrecordable inputs/pages prepare once speculatively, then once in
        // fallback. An unaffected sibling still reuses its original preparation.
        const affected = row === first || nonCloneable === 'connection';
        expect(prepare.mock.calls.filter(([input]) => input.row.id === row.id)).toHaveLength(
          affected ? 2 : 1,
        );
        expect(row.status).not.toBe('failed');
        expect(row.error).toBeNull();
        expect(row.nextAttemptAt).toBeNull();
      }
    } finally {
      commit.mockRestore();
    }
  },
);

it.each(['payload', 'config', 'piece store'])(
  'reprepares a fallback when its %s changed after speculative preparation',
  async (changed) => {
    const fixture = slackFetchFixture();
    const preparations = new Map<string, InboundPreparation>();
    const commit = vi.spyOn(ingestTransactions, 'ingestTransaction').mockResolvedValue(null);
    try {
      const done = await mergeInboundFetch(
        fixture.ctx.db,
        fixture.workspaceId,
        fixture.rows.map((row) => row.id),
        {
          deadline: Date.now() + 20_000,
          now: fixture.ctx.now,
          prepare: fixture.prepare,
          dispatch: vi.fn(),
          onPrepared: (id, preparation) => preparations.set(id, preparation),
        },
      );
      expect(done.size).toBe(0);
      expect(preparations.size).toBe(2);
      const row = fixture.rows[0];
      if (!row) throw new Error('missing receipt');
      if (changed === 'payload') {
        row.payload.event.ts = '1732000000.000001';
        row.rawPayload = Buffer.from(JSON.stringify(row.payload));
      } else if (changed === 'config') fixture.connection.config.pacing = 0.5;
      else fixture.store.push({ key: 'other', value: true });
      await processInbound(
        fixture.ctx.db,
        fixture.workspaceId,
        row.id,
        fixture.prepare,
        fixture.ctx.now,
        undefined,
        undefined,
        fixture.ctx.log,
        undefined,
        { preparation: preparations.get(row.id) },
      );
      expect(fixture.prepare).toHaveBeenCalledTimes(3);
      expect(commit).toHaveBeenCalledOnce();
      expect(fixture.prepare.mock.calls[2]?.[0].runId).not.toBe(
        fixture.prepare.mock.calls[0]?.[0].runId,
      );
    } finally {
      commit.mockRestore();
    }
  },
);

function slackFetchFixture(rateLimited = false) {
  const workspaceId = randomUUID();
  let now = new Date();
  const connection = {
    id: randomUUID(),
    kind: 'slack',
    status: 'active',
    config: { connector: 'slack', teamId: 'T0ACME', pacing: 0 },
  };
  const rows = ['U1ALICE', 'U2BOB'].map((user, i) => {
    const payload = {
      type: 'event_callback',
      team_id: 'T0ACME',
      event: {
        type: 'message',
        channel_type: 'channel',
        channel: 'C0GENERAL',
        user,
        ts: `${1731000000 + i}.000001`,
      },
    };
    return {
      id: randomUUID(),
      connectionId: connection.id,
      adapter: 'connector',
      status: 'received',
      verified: true,
      replayedFrom: null,
      providerEventId: `event-${i}`,
      headers: {},
      payload,
      rawPayload: Buffer.from(JSON.stringify(payload)),
      observedAt: now,
      nextAttemptAt: null as Date | null,
      error: null as string | null,
    };
  });
  const store: Array<{ key: string; value: unknown }> = [];
  const dialect = new PgDialect();
  const matching = (where: SQL) => {
    const { params } = dialect.sqlToQuery(where);
    return rows.filter((row) => params.includes(row.id));
  };
  const tx = {
    execute: vi.fn(),
    select: () => ({
      from: (table: unknown) => {
        const query = {
          innerJoin: () => query,
          where: async (where: SQL) =>
            table === schema.inboundEvents
              ? matching(where).map((row) => ({ row, historicalGitHubInstallation: null }))
              : table === schema.connections
                ? [connection]
                : table === schema.pieceStore
                  ? store
                  : [],
        };
        return query;
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where: SQL) => {
          for (const row of matching(where)) {
            const next = values.nextAttemptAt;
            const until =
              next instanceof SQL
                ? dialect.sqlToQuery(next).params.find((p) => p instanceof Date)
                : next;
            Object.assign(row, values, next instanceof SQL ? { nextAttemptAt: until } : {});
          }
        },
      }),
    }),
  };
  const tenant = vi.fn(async (_ws: string, run: (tx: TenantTx) => Promise<unknown>) =>
    run(tx as unknown as TenantTx),
  );
  const ctx = {
    db: { tenant },
    now: () => now,
    log: vi.fn(),
    enqueue: vi.fn(),
  } as unknown as JobContext;
  const fake = fakeSlack(rateLimited ? { rateLimitOnce: ['users.info'] } : {});
  const connector = createSlackApiConnector({ fetch: fake.fetch, maxRetries: 0 });
  const handleWebhook = connector.handleWebhook;
  if (!handleWebhook) throw new Error('missing Slack webhook handler');
  const prepare = vi.fn<InboundPrepare>(async ({ row, runId, pieceStore }) => ({
    page: await handleWebhook(
      {
        connectionId: connection.id,
        ingestRunId: runId,
        config: SlackApiConfig.parse({ teamId: connection.config.teamId, pacing: 0 }),
        credentials: { token: 'xoxb-test' },
        now: () => now.toISOString(),
        webhookVerified: true,
        ...(pieceStore ? { pieceStore } : {}),
      },
      {
        method: 'POST',
        url: '/webhooks/slack',
        headers: {},
        rawBody: row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload),
      },
    ),
  }));
  return {
    workspaceId,
    rows,
    connection,
    store,
    ctx,
    fake,
    prepare,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}
