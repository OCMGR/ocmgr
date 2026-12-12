import { createDiscourseConnector } from '@ocmgr/connector-discourse';
import { OAuthClientError } from '@ocmgr/connector-oauth';
import { type Connector, ConnectorRateLimitError } from '@ocmgr/core';
import { createBillingWriter, schema } from '@ocmgr/db';
import { lockWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { updateConnection } from '../src/connections.js';
import { configurePresence, listPresence } from '../src/presence.js';
import { presenceJobs, syncPresence } from '../src/presence-jobs.js';
import { wakeFailingPresence } from '../src/presence-wake.js';
import { listConnections } from '../src/unmerge.js';

// A frozen clock for the backoff cases, derived from today rather than a calendar literal.
const frozen = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);

describe.skipIf(databaseUrl() === null)('presence snapshot checkpoints', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  async function source() {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'discourse');
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: 'https://forum.example.com', connector: 'discourse' } })
        .where(eq(schema.connections.id, id));
      await seedIdentity(tx, id, { externalId: '42' });
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    return { ws, id };
  }
  const page = () => ({
    fragments: [],
    activities: [],
    stats: {},
    nextCursor: null,
    presence: [
      {
        externalId: '42',
        day: '2026-09-01',
        basis: 'last_seen' as const,
        firstAt: '2026-09-01T10:00:00Z',
        lastAt: '2026-09-01T10:00:00Z',
      },
    ],
  });
  const context = () => ({
    db: t.db,
    now: () => new Date(),
    jobId: 'presence-test',
    jobName: 'presence.poll',
    log: () => {},
    enqueue: async () => null,
  });
  const state = async (ws: string, id: string) =>
    (
      await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.presenceSources).where(eq(schema.presenceSources.connectionId, id)),
      )
    )[0];
  const stubConnector = (backfill: Connector['backfill']): Connector => ({
    ...(createDiscourseConnector() as Connector),
    backfill,
  });
  it('pauses presence only for a lapsed hosted plan and resumes after payment', async () => {
    const { ws, id } = await source();
    const backfill = vi.fn(async () => page());
    const connector = stubConnector(backfill);
    const billing = createBillingWriter(t.pool);
    const now = new Date();
    await billing.writePlan(ws, {
      status: 'canceled',
      endsAt: new Date(now.getTime() - 31 * 86400000),
    });
    const hosted = presenceJobs({ connectorFor: () => connector, billingMode: 'polar' });
    const payload = { workspaceId: ws, connectionId: id };
    await hosted.poll.run(payload, context());
    expect(backfill).not.toHaveBeenCalled();
    expect((await state(ws, id))?.cursor).toBeNull();
    expect((await state(ws, id))?.nextPollAt?.getTime()).toBeGreaterThan(now.getTime());
    const due = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.presenceSources)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.presenceSources.connectionId, id)),
      );
    await due();
    await presenceJobs({ connectorFor: () => connector, billingMode: 'off' }).poll.run(
      payload,
      context(),
    );
    expect(backfill).toHaveBeenCalledTimes(1);
    await billing.writePlan(ws, {
      status: 'active',
      endsAt: new Date(now.getTime() + 86400000),
      includedEvents: 0,
    });
    // Free presence also continues at a monetary cap after the plan resumes.
    await t.db.tenant(ws, (tx) => tx.update(schema.workspaceSettings).set({ usageCapEvents: 0 }));
    await due();
    await hosted.poll.run(payload, context());
    expect(backfill).toHaveBeenCalledTimes(2);
  });

  it.each([null, new Date(frozen.getTime() - 4 * 86_400_000)])(
    'preserves failure history %s on Retry-After and honors its bounded delay',
    async (failingSince) => {
      const { ws, id } = await source();
      const now = new Date(frozen);
      await t.db.tenant(ws, (tx) => tx.update(schema.presenceSources).set({ failingSince }));
      for (const [seconds, delay] of [
        [10, 60_000],
        [120, 120_000],
        [172800, 86_400_000],
      ] as const) {
        const connector = stubConnector(async () => {
          throw new ConnectorRateLimitError(seconds);
        });
        await expect(
          syncPresence(t.db, ws, id, { connectorFor: () => connector, now: () => now }),
        ).rejects.toThrow('Presence sync failed');
        expect(await state(ws, id)).toMatchObject({
          failingSince,
          nextPollAt: new Date(now.getTime() + delay),
          revision: 0,
        });
      }
    },
  );
  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, null, -1])(
    'backs off malformed Retry-After %s as an ordinary failure',
    async (retryAfterSeconds) => {
      const { ws, id } = await source();
      let now = new Date(frozen);
      const first = now;
      const connector = stubConnector(async () => {
        throw Object.assign(new Error('failed'), { retryAfterSeconds });
      });
      const runtime = { connectorFor: () => connector, now: () => now };
      await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
      expect(await state(ws, id)).toMatchObject({
        failingSince: first,
        nextPollAt: new Date(first.getTime() + 300_000),
      });
      now = new Date(first.getTime() + 2 * 3_600_000);
      await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
      expect(await state(ws, id)).toMatchObject({
        failingSince: first,
        nextPollAt: new Date(now.getTime() + 3_600_000),
      });
    },
  );
  it('uses the current failure streak when overlapping failures loaded a healthy source', async () => {
    const { ws, id } = await source();
    const first = new Date(frozen);
    let now = first;
    const failure = stubConnector(async () => {
      throw new Error('failed');
    });
    const slowFailure = stubConnector(async () => {
      await expect(
        syncPresence(t.db, ws, id, { connectorFor: () => failure, now: () => now }),
      ).rejects.toThrow('Presence sync failed');
      now = new Date(first.getTime() + 2 * 3_600_000);
      throw new Error('older request finally failed');
    });
    await expect(
      syncPresence(t.db, ws, id, { connectorFor: () => slowFailure, now: () => now }),
    ).rejects.toThrow('Presence sync failed');
    expect(await state(ws, id)).toMatchObject({
      failingSince: first,
      nextPollAt: new Date(now.getTime() + 3_600_000),
      revision: 0,
    });
  });
  it.each(['success', 'enable', 'disable'] as const)(
    'does not overwrite a newer %s with an in-flight failure',
    async (change) => {
      const { ws, id } = await source();
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.presenceSources).set({
          failingSince: new Date(0),
          nextPollAt: new Date(Date.now() + 86_400_000),
        }),
      );
      let after: Awaited<ReturnType<typeof state>>;
      const connector = stubConnector(async () => {
        if (change === 'success')
          await syncPresence(t.db, ws, id, {
            connectorFor: () => stubConnector(async () => page()),
          });
        else
          await t.db.tenant(ws, (tx) =>
            configurePresence(tx, { connectionId: id, enabled: change === 'enable' }),
          );
        after = await state(ws, id);
        throw new Error('stale failure');
      });
      await expect(syncPresence(t.db, ws, id, { connectorFor: () => connector })).rejects.toThrow(
        'Presence sync failed',
      );
      const current = await state(ws, id);
      expect(current).toEqual(after);
      expect(current).toMatchObject({ failingSince: null, revision: 1 });
      if (change === 'disable') expect(current?.nextPollAt).toBeNull();
      if (change === 'enable')
        expect(current?.nextPollAt?.getTime()).toBeLessThanOrEqual(Date.now());
    },
  );
  it('clears a failure recorded while a successful page was in flight', async () => {
    const { ws, id } = await source();
    const connector = stubConnector(async () => {
      const failing = stubConnector(async () => {
        throw new Error('failed');
      });
      await expect(syncPresence(t.db, ws, id, { connectorFor: () => failing })).rejects.toThrow();
      expect((await state(ws, id))?.failingSince).toBeInstanceOf(Date);
      return page();
    });
    await syncPresence(t.db, ws, id, { connectorFor: () => connector });
    expect(await state(ws, id)).toMatchObject({ failingSince: null, revision: 1, lastError: null });
  });
  it('leaves dry-run failures out of the failure history', async () => {
    const { ws, id } = await source();
    const before = await state(ws, id);
    const connector = stubConnector(async () => {
      throw new Error('failed');
    });
    await expect(
      syncPresence(t.db, ws, id, { connectorFor: () => connector }, true),
    ).rejects.toThrow();
    expect(await state(ws, id)).toEqual(before);
  });
  it.each([
    { enabled: false, mode: 'discourse' },
    { enabled: true, mode: 'push' },
    { enabled: true, mode: 'circle' },
    { enabled: true, mode: 'posthog' },
  ])('ignores failure history outside enabled Discourse collection: %j', async (settings) => {
    const { ws, id } = await source();
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.presenceSources).set({ ...settings, failingSince: new Date(0) }),
    );
    const [connection] = await t.db.tenant(ws, (tx) => listConnections(tx, undefined, { id }));
    expect(connection?.health?.reason).not.toBe('presence_failed');
  });
  it.each(['busy', 'changed'] as const)(
    'lets the sweep recover a %s poll without queue retries',
    async (failure) => {
      const { ws, id } = await source();
      const now = new Date();
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.presenceSources).set({ nextPollAt: new Date(0) }),
      );
      let fail = true;
      const connector = stubConnector(async () => {
        if (fail) {
          if (failure === 'busy') throw new OAuthClientError('busy');
          await t.db.tenant(ws, (tx) =>
            tx.update(schema.connections).set({
              config: {
                baseUrl: 'https://forum.example.com',
                connector: 'discourse',
                topics: false,
              },
            }),
          );
        }
        return page();
      });
      const jobs = presenceJobs({ connectorFor: () => connector });
      const ctx = { ...context(), now: () => now };
      await expect(jobs.poll.run({ workspaceId: ws, connectionId: id }, ctx)).rejects.toThrow();
      expect(await state(ws, id)).toMatchObject({
        failingSince: null,
        lastError: null,
        nextPollAt: new Date(0),
      });
      const enqueued: unknown[] = [];
      await jobs.sweep.run(
        {},
        {
          ...ctx,
          enqueue: async (_job, payload) => {
            enqueued.push(payload);
            return null;
          },
        },
      );
      expect(enqueued).toContainEqual({ workspaceId: ws, connectionId: id });
      fail = false;
      await jobs.poll.run({ workspaceId: ws, connectionId: id }, ctx);
      expect((await state(ws, id))?.revision).toBe(1);
    },
  );
  it('recovers through the sweep when writing the failure state fails', async () => {
    const { ws, id } = await source();
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.presenceSources).set({ nextPollAt: new Date(0) }),
    );
    let failWrite = false;
    let failPoll = true;
    const connector = stubConnector(async () => {
      if (failPoll) {
        failWrite = true;
        throw new Error('provider failed');
      }
      return page();
    });
    const ctx = {
      ...context(),
      db: {
        ...t.db,
        tenant: (async (workspaceId, fn) => {
          if (failWrite) {
            failWrite = false;
            throw new Error('failure transaction unavailable');
          }
          return t.db.tenant(workspaceId, fn);
        }) as typeof t.db.tenant,
      },
    };
    const jobs = presenceJobs({ connectorFor: () => connector });
    await expect(jobs.poll.run({ workspaceId: ws, connectionId: id }, ctx)).rejects.toThrow(
      'failure transaction unavailable',
    );
    expect(await state(ws, id)).toMatchObject({ failingSince: null, nextPollAt: new Date(0) });
    const enqueued: unknown[] = [];
    await jobs.sweep.run(
      {},
      {
        ...ctx,
        enqueue: async (_job, payload) => {
          enqueued.push(payload);
          return null;
        },
      },
    );
    expect(enqueued).toContainEqual({ workspaceId: ws, connectionId: id });
    failPoll = false;
    await jobs.poll.run({ workspaceId: ws, connectionId: id }, ctx);
    expect((await state(ws, id))?.revision).toBe(1);
  });
  it('accepts a visit during the Discourse request and holds the checkpoint for a future visit', async () => {
    const { ws, id } = await source();
    const start = new Date(Date.now() - 60_000);
    const received = new Date(start.getTime() + 2000);
    let clock = start;
    let visit = new Date(start.getTime() + 1000);
    const discourse = createDiscourseConnector({
      sleep: async () => {},
      fetch: async () => {
        clock = received;
        return Response.json([
          {
            id: 42,
            username: 'reader',
            created_at: '2025-01-01',
            last_seen_at: visit.toISOString(),
          },
        ]);
      },
    }) as Connector;
    const connector: Connector = {
      ...discourse,
      backfill: (ctx, cursor) =>
        discourse.backfill(
          { ...ctx, credentials: { apiKey: 'fixture', apiUsername: 'system' } },
          cursor,
        ),
    };
    const runtime = { connectorFor: () => connector, now: () => clock };
    expect(await syncPresence(t.db, ws, id, runtime)).toMatchObject({
      complete: true,
      counts: { changed: 1 },
    });
    clock = start;
    visit = new Date(received.getTime() + 1000);
    await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
    await t.db.tenant(ws, async (tx) => {
      const [source] = await tx.select().from(schema.presenceSources);
      expect(source).toMatchObject({ revision: 1, cursor: null });
      expect(await tx.select({ at: schema.presenceDays.lastAt }).from(schema.presenceDays)).toEqual(
        [{ at: new Date(start.getTime() + 1000) }],
      );
    });
  });
  it('keeps a resumed Discourse page after an invalid success response', async () => {
    const { ws, id } = await source();
    const cursor = { stream: 'users', page: 2, categories: [] };
    await t.db.tenant(ws, (tx) => tx.update(schema.presenceSources).set({ cursor }));
    let response: unknown = { errors: ['unavailable'] };
    const discourse = createDiscourseConnector({
      fetch: async () => Response.json(response),
      sleep: async () => {},
    }) as Connector;
    const connector: Connector = {
      ...discourse,
      backfill: (ctx, current) =>
        discourse.backfill(
          { ...ctx, credentials: { apiKey: 'fixture', apiUsername: 'system' } },
          current,
        ),
    };
    const runtime = { connectorFor: () => connector };
    await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
    const [state] = await t.db.tenant(ws, (tx) => tx.select().from(schema.presenceSources));
    expect(state).toMatchObject({ cursor, revision: 0, lastError: expect.any(String) });
    response = [];
    expect(await syncPresence(t.db, ws, id, runtime)).toMatchObject({ complete: true });
  });
  it('backs off a source that keeps failing, shows it on health and clears it on success', async () => {
    const { ws, id } = await source();
    let fail = true;
    const discourse = createDiscourseConnector({
      sleep: async () => {},
      fetch: async () => {
        if (fail) throw new TypeError('fetch failed');
        return Response.json([]);
      },
    }) as Connector;
    const connector: Connector = {
      ...discourse,
      backfill: (ctx, cursor) =>
        discourse.backfill(
          { ...ctx, credentials: { apiKey: 'fixture', apiUsername: 'system' } },
          cursor,
        ),
    };
    const start = new Date(Date.now() - 3 * 3_600_000);
    let clock = start;
    const runtime = { connectorFor: () => connector, now: () => clock };
    const state = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.presenceSources)
            .where(eq(schema.presenceSources.connectionId, id)),
        )
      )[0];
    await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
    expect((await state())?.failingSince).toEqual(start);
    expect((await state())?.nextPollAt?.getTime()).toBe(start.getTime() + 300_000);
    clock = new Date(start.getTime() + 2 * 3_600_000);
    await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
    expect((await state())?.failingSince).toEqual(start);
    expect((await state())?.nextPollAt?.getTime()).toBe(clock.getTime() + 3_600_000);
    const health = async () =>
      (await t.db.tenant(ws, (tx) => listConnections(tx, undefined, { id })))[0]?.health;
    expect(await health()).toMatchObject({
      state: 'attention',
      reason: 'presence_failed',
      since: start.toISOString(),
    });
    fail = false;
    clock = new Date();
    expect(await syncPresence(t.db, ws, id, runtime)).toMatchObject({ complete: true });
    expect((await state())?.failingSince).toBeNull();
    expect(await health()).not.toMatchObject({ reason: 'presence_failed' });
  });
  it('polls a failing source again as soon as its settings, credentials or status are fixed', async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(frozen);
    const { ws, id } = await source();
    const later = new Date(Date.now() + 86_400_000);
    const failing = (failingSince: Date | null) =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.presenceSources)
          .set({ failingSince, nextPollAt: later })
          .where(eq(schema.presenceSources.connectionId, id)),
      );
    const nextPoll = async () => (await state(ws, id))?.nextPollAt;
    const connectorFor = () => createDiscourseConnector() as Connector;
    const update = (
      input: Partial<Omit<Parameters<typeof updateConnection>[1], 'connectionId' | 'connectorFor'>>,
    ) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId: id, connectorFor, config: {}, ...input }),
      );

    // The seeded config lacks the connector's defaults; store them first.
    await update({});
    // An edit that changes nothing fixes nothing; a healthy source keeps its schedule.
    await failing(new Date(Date.now() - 3_600_000));
    await update({});
    expect(await nextPoll()).toEqual(later);
    await failing(null);
    await update({ config: { includeStaged: true } });
    expect(await nextPoll()).toEqual(later);

    await failing(new Date(Date.now() - 3_600_000));
    await update({ config: { includeStaged: false } });
    expect(await nextPoll()).toEqual(frozen);

    await failing(new Date(Date.now() - 3_600_000));
    await update({ credentials: { apiKey: 'replacement' } });
    expect(await nextPoll()).toEqual(frozen);

    await failing(new Date(Date.now() - 3_600_000));
    await update({ credentials: { apiKey: 'replacement' } });
    expect(await nextPoll()).toEqual(later);

    await update({ status: 'paused' });
    await failing(new Date(Date.now() - 3_600_000));
    await update({ status: 'active' });
    expect(await nextPoll()).toEqual(frozen);
  });
  it.each(
    (['settings', 'credentials', 'resume'] as const).flatMap((fix) =>
      (['failure', 'rate limit', 'success'] as const).map((result) => ({ fix, result })),
    ),
  )('preserves a $fix wake against an in-flight $result', async ({ fix, result }) => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    const { ws, id } = await source();
    // Store defaults before starting the failure streak, so a credential-only
    // edit or resume cannot accidentally exercise the settings-change path.
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: id,
        connectorFor: () => createDiscourseConnector() as Connector,
        config: {},
      }),
    );
    const failingSince = new Date(frozen.getTime() - 3_600_000);
    const cursor = { stream: 'users', page: 2, categories: [] };
    await t.db.tenant(ws, async (tx) => {
      if (fix === 'resume')
        await tx
          .update(schema.connections)
          .set({ status: 'paused' })
          .where(eq(schema.connections.id, id));
      await tx.update(schema.presenceSources).set({
        cursor,
        failingSince,
        lastError: 'Previous failure',
        nextPollAt: new Date(frozen.getTime() + 86_400_000),
      });
    });
    let after: Awaited<ReturnType<typeof state>>;
    const connector = stubConnector(async () => {
      // Commit the fix while the old request is outside its transaction.
      // No sleeps: the response cannot complete until the wake has committed.
      await t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: id,
          connectorFor: () => createDiscourseConnector() as Connector,
          config: fix === 'settings' ? { includeStaged: true } : {},
          ...(fix === 'credentials' ? { credentials: { apiKey: 'replacement' } } : {}),
          ...(fix === 'resume' ? { status: 'active' as const } : {}),
        }),
      );
      after = await state(ws, id);
      if (result === 'failure') throw new Error('stale failure');
      if (result === 'rate limit') throw new ConnectorRateLimitError(3600);
      return page();
    });
    await expect(syncPresence(t.db, ws, id, { connectorFor: () => connector })).rejects.toThrow(
      result === 'success' ? 'while this page was being read' : 'Presence sync failed',
    );
    expect(await state(ws, id)).toEqual(after);
    expect(after).toMatchObject({ cursor, failingSince, lastError: 'Previous failure' });
    expect(after?.revision).toBe(1);
  });
  it.each([
    { enabled: false, mode: 'discourse', failingSince: new Date(0) },
    { enabled: true, mode: 'push', failingSince: new Date(0) },
    { enabled: true, mode: 'circle', failingSince: new Date(0) },
    { enabled: true, mode: 'posthog', failingSince: new Date(0) },
    { enabled: true, mode: 'discourse', failingSince: null },
  ])('does not wake an ineligible presence source: %j', async (settings) => {
    const { ws, id } = await source();
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.presenceSources).set({ ...settings, nextPollAt: frozen }),
    );
    const before = await state(ws, id);
    await t.db.tenant(ws, (tx) => wakeFailingPresence(tx, id));
    expect(await state(ws, id)).toEqual(before);
  });
  it('cannot wake a source in another tenant', async () => {
    const { ws, id } = await source();
    const other = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.presenceSources).set({ failingSince: new Date(0), nextPollAt: frozen }),
    );
    const before = await state(ws, id);
    await t.db.tenant(other, (tx) => wakeFailingPresence(tx, id));
    expect(await state(ws, id)).toEqual(before);
  });
  it.each(['paused', 'disconnected', 'needs_reauth'] as const)(
    'defers automatic presence while %s and resumes without discarding its cursor',
    async (status) => {
      const { ws, id } = await source();
      let calls = 0;
      const connector: Connector = {
        ...(createDiscourseConnector() as Connector),
        backfill: async () => {
          calls++;
          return page();
        },
      };
      const jobs = presenceJobs({ connectorFor: () => connector });
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.connections).set({ status }).where(eq(schema.connections.id, id)),
      );
      const before = Date.now();
      await jobs.poll.run({ workspaceId: ws, connectionId: id }, context());
      expect(calls).toBe(0);
      const [state] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.presenceSources).where(eq(schema.presenceSources.connectionId, id)),
      );
      expect(state).toMatchObject({ revision: 0, cursor: null, lastSuccessAt: null });
      expect(state?.nextPollAt?.getTime()).toBeGreaterThanOrEqual(before + 60_000);
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, id));
        await tx
          .update(schema.presenceSources)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.presenceSources.connectionId, id));
      });
      await jobs.poll.run({ workspaceId: ws, connectionId: id }, context());
      expect(calls).toBe(1);
      expect(
        (await t.db.tenant(ws, (tx) => listPresence(tx, { from: '2026-09-01', to: '2026-09-01' })))
          .days,
      ).toHaveLength(1);
    },
  );
  it('tells somebody syncing a Circle source that it collects during imports', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'circle');
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    await expect(
      syncPresence(t.db, ws, id, { connectorFor: () => createDiscourseConnector() as Connector }),
    ).rejects.toMatchObject({
      code: 'USAGE',
      message: expect.stringMatching(/Circle collects during imports/),
    });
  });
  it('discards an automatic snapshot when the connection pauses in flight, but permits an explicit sync', async () => {
    const { ws, id } = await source();
    const connector: Connector = {
      ...(createDiscourseConnector() as Connector),
      backfill: async () => {
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'paused' })
            .where(eq(schema.connections.id, id)),
        );
        return {
          ...page(),
          nextCursor: { stream: 'users', page: 2, before: null, categoryIndex: 0, categories: [] },
        };
      },
    };
    const runtime = { connectorFor: () => connector };
    await presenceJobs(runtime).poll.run({ workspaceId: ws, connectionId: id }, context());
    const [state] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.presenceSources).where(eq(schema.presenceSources.connectionId, id)),
    );
    expect(state).toMatchObject({ revision: 0, cursor: null, lastSuccessAt: null });
    expect(
      (await t.db.tenant(ws, (tx) => listPresence(tx, { from: '2026-09-01', to: '2026-09-01' })))
        .days,
    ).toEqual([]);
    expect((await syncPresence(t.db, ws, id, runtime)).counts.changed).toBe(1);
    const [connection] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(connection?.status).toBe('paused');
  });
  /*
   * A connection edit racing a poll is retryable, so the answer is CONNECTOR
   * (exit 5, "retry") with a message that names the race. CONFLICT would
   * incorrectly tell the caller that retrying cannot help.
   */
  it('answers a source changed in flight as a race to retry, not a source failure', async () => {
    const { ws, id } = await source();
    const connector: Connector = {
      ...(createDiscourseConnector() as Connector),
      backfill: async () => {
        // An operator edits the connection while the page is in flight.
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({
              config: { baseUrl: 'https://forum.example.com', connector: 'discourse', x: 1 },
            })
            .where(eq(schema.connections.id, id)),
        );
        return page();
      },
    };
    await expect(
      syncPresence(t.db, ws, id, { connectorFor: () => connector }),
    ).rejects.toMatchObject({
      code: 'CONNECTOR',
      message: expect.stringMatching(/while this page was being read.*Run the sync again/),
    });
    const [state] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.presenceSources).where(eq(schema.presenceSources.connectionId, id)),
    );
    // Nothing failed at the source, so nothing is recorded against it.
    expect(state?.lastError).toBeNull();
  });
  it('checks a workspace batch in one tenant transaction', async () => {
    const { ws, id } = await source();
    const second = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'discourse');
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: 'https://forum.example.com' } })
        .where(eq(schema.connections.id, id));
      await configurePresence(tx, { connectionId: id, enabled: true });
      await tx.update(schema.presenceSources).set({ nextPollAt: new Date(0) });
      return id;
    });
    let transactions = 0;
    const enqueued: unknown[] = [];
    await presenceJobs({ connectorFor: () => createDiscourseConnector() }).sweep.run(
      {},
      {
        ...context(),
        db: {
          ...t.db,
          tenant: async (workspaceId, fn) => {
            if (workspaceId === ws) transactions++;
            return t.db.tenant(workspaceId, fn);
          },
        },
        enqueue: async (_job, payload) => {
          enqueued.push(payload);
          return null;
        },
      },
    );
    expect(enqueued).toContainEqual({ workspaceId: ws, connectionId: id });
    expect(enqueued).toContainEqual({ workspaceId: ws, connectionId: second });
    expect(transactions).toBe(1);
  });
  it('moves stopped sources out of due sweep batches without enqueueing them', async () => {
    const { ws, id } = await source();
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.connections).set({ status: 'paused' }).where(eq(schema.connections.id, id)),
    );
    // Due by the sweep's own clock. configurePresence stamps the database's
    // `now()`, and a database clock a few milliseconds ahead of this process
    // would leave the row not yet due, skipping the deferral this test checks.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.presenceSources)
        .set({ nextPollAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.presenceSources.connectionId, id)),
    );
    const before = Date.now();
    const enqueued: unknown[] = [];
    await presenceJobs({ connectorFor: () => createDiscourseConnector() }).sweep.run(
      {},
      {
        ...context(),
        enqueue: async (_job, payload) => {
          enqueued.push(payload);
          return null;
        },
      },
    );
    expect(enqueued).not.toContainEqual({ workspaceId: ws, connectionId: id });
    const [state] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.presenceSources).where(eq(schema.presenceSources.connectionId, id)),
    );
    expect(state?.nextPollAt?.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });
  it('retries failed pages, rolls dry runs back and never imports snapshot profile fragments', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'discourse');
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: 'https://forum.example.com', connector: 'discourse' } })
        .where(eq(schema.connections.id, id));
      await seedIdentity(tx, id, { externalId: '42' });
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    let fail = false;
    const seen: unknown[] = [];
    const connector: Connector = {
      ...(createDiscourseConnector() as Connector),
      backfill: async (ctx, cursor) => {
        seen.push(cursor);
        expect(ctx.config).toMatchObject({
          topics: false,
          posts: false,
          profiles: false,
          linkedAccounts: false,
        });
        if (fail) throw new Error('secret-provider-response');
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor:
            cursor === null
              ? { stream: 'users', page: 2, before: null, categoryIndex: 0, categories: [] }
              : null,
          presence: [
            {
              externalId: '42',
              day: '2026-09-01',
              basis: 'last_seen',
              firstAt: '2026-09-01T10:00:00Z',
              lastAt: '2026-09-01T10:00:00Z',
            },
          ],
        };
      },
    };
    const runtime = { connectorFor: () => connector };
    expect((await syncPresence(t.db, ws, id, runtime, true)).counts.changed).toBe(1);
    expect(
      (await t.db.tenant(ws, (tx) => listPresence(tx, { from: '2026-09-01', to: '2026-09-02' })))
        .days,
    ).toEqual([]);
    expect((await syncPresence(t.db, ws, id, runtime)).complete).toBe(false);
    fail = true;
    await expect(syncPresence(t.db, ws, id, runtime)).rejects.toThrow('Presence sync failed');
    const status = await t.db.tenant(ws, (tx) =>
      listPresence(tx, { from: '2026-09-01', to: '2026-09-02' }),
    );
    expect(status.sources[0]?.lastError).toContain('unverified');
    expect(JSON.stringify(status)).not.toContain('secret-provider-response');
    const attempts = seen.length;
    await presenceJobs(runtime).poll.run(
      { workspaceId: ws, connectionId: id },
      {
        jobId: 'retry',
        jobName: 'presence.poll',
        db: t.db,
        now: () => new Date(),
        log: () => {},
        enqueue: async () => null,
      },
    );
    expect(seen).toHaveLength(attempts);
    fail = false;
    expect((await syncPresence(t.db, ws, id, runtime)).complete).toBe(true);
    expect(seen[2]).toEqual(seen[3]);
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.activityEvents)).toEqual([]);
      expect(await tx.select().from(schema.observations)).toEqual([]);
      expect(await tx.select().from(schema.ingestRuns)).toEqual([]);
    });
  });
  it('waits for the vault fence before locking connection or presence rows', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'discourse');
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: 'https://forum.example.com' } })
        .where(eq(schema.connections.id, id));
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    let release!: () => void, acquired!: () => void;
    const releaseLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lockAcquired = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    let holder: Promise<unknown> | undefined;
    const connector: Connector = {
      ...(createDiscourseConnector() as Connector),
      backfill: async () => {
        holder = t.db
          .tenant(ws, async (tx) => {
            await lockWorkspace(tx);
            acquired();
            await releaseLock;
            // Credential refresh and push both hold vault before touching these rows.
            await tx.execute(sql`select id from connections where id=${id} for update nowait`);
            await tx.execute(
              sql`select connection_id from presence_sources where connection_id=${id} for update nowait`,
            );
          })
          .then(
            () => null,
            (error: unknown) => error,
          );
        await lockAcquired;
        return { fragments: [], activities: [], presence: [], nextCursor: null, stats: {} };
      },
    };
    const poll = syncPresence(t.db, ws, id, { connectorFor: () => connector });
    try {
      await lockAcquired;
      await expect
        .poll(
          async () =>
            (
              await t.superuser.query(
                "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
              )
            ).rows[0]?.n,
          { timeout: 2000 },
        )
        .toBe(1);
    } finally {
      release();
      await poll;
    }
    expect(await holder).toBeNull();
  });
  it('does not record a successful empty snapshot when the source cannot expose last_seen', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'discourse');
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: 'https://forum.example.com' } })
        .where(eq(schema.connections.id, id));
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    const connector: Connector = {
      ...(createDiscourseConnector() as Connector),
      backfill: async () => ({
        fragments: [],
        activities: [],
        presence: [],
        nextCursor: null,
        stats: { presenceMissing: 1 },
      }),
    };
    await expect(syncPresence(t.db, ws, id, { connectorFor: () => connector })).rejects.toThrow();
    const report = await t.db.tenant(ws, (tx) => listPresence(tx, {}));
    expect(report.sources[0]).toMatchObject({ lastSuccessAt: null, lastError: expect.any(String) });
  });
});
