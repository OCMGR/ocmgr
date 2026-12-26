import { randomBytes } from 'node:crypto';
import {
  createBillingWriter,
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import type { EnrichmentAdapter } from '@ocmgr/enrichment-core';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrichmentConnector } from '../../connectors/registry/src/enrichment.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionActivated } from '../src/connection-activation.js';
import { HELD_UNTIL_ACTIVE } from '../src/connection-status.js';
import {
  createConnection,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  setCredentials,
  updateConnection,
} from '../src/connections.js';
import {
  enrichMember,
  pendingEnrichment,
  queueEnrichment,
  recordEnrichmentCheck,
} from '../src/enrichment.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import { requestEligibleEnrichment } from '../src/enrichment-state.js';
import { setWorkspaceSettings } from '../src/team.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('durable enrichment holds', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });

  async function setup(billingMode: 'off' | 'polar' = 'off') {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const addProvider = async (provider: 'pdl' | 'apollo') => {
      const input = await prepareConnectionCreate(
        {
          kind: 'enrichment',
          config: { provider },
          credentials: { apiKey: 'test-provider-key' },
        },
        enrichmentConnector,
      );
      return run(async (tx) => {
        const connection = await createConnection(tx, input, enrichmentConnector);
        if (provider === 'apollo')
          await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } });
        return connection;
      });
    };
    const connection = await addProvider('pdl');
    const memberId = await run(async (tx) => {
      const source = await seedConnection(tx);
      const identity = await seedIdentity(tx, source, { activity: 3 });
      const ingestRunId = await seedIngestRun(tx, source);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'email',
        value: 'ada@example.com',
        valueNorm: 'ada@example.com',
        verified: true,
        observedAt: new Date(),
        ingestRunId,
      });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
      await requestEligibleEnrichment(tx, [identity.memberId]);
      return identity.memberId;
    });
    const lookup = vi.fn<EnrichmentAdapter['lookup']>(async () => ({
      fragments: [{ field: 'title', value: 'Provider title' }],
    }));
    const adapter = (id: 'pdl' | 'apollo'): EnrichmentAdapter => ({
      id,
      costRank: id === 'pdl' ? 10 : 20,
      keyKinds: ['email'],
      rateLimit: 100000,
      fieldsReturned: ['title'],
      supports: (kind) => kind === 'email',
      lookup,
      verify: async () => true,
    });
    const jobs = enrichmentJobs([adapter('pdl'), adapter('apollo')], billingMode);
    const ctx = (db = t.db): JobContext => ({
      db,
      jobId: 'enrichment-hold-test',
      jobName: jobs.process.name,
      now: () => new Date(),
      log: vi.fn(),
      enqueue: vi.fn(),
    });
    const process = (db = t.db) => jobs.process.run({ workspaceId: ws, memberId }, ctx(db));
    const status = async (status: 'active' | 'paused') => {
      const input = await prepareConnectionUpdate(run, {
        connectionId: connection.id,
        config: {},
        status,
        connectorFor: () => enrichmentConnector,
      });
      return run((tx) => updateConnection(tx, input));
    };
    const request = async () => (await run((tx) => tx.select().from(schema.enrichmentRequests)))[0];
    return {
      ws,
      run,
      memberId,
      connection,
      addProvider,
      lookup,
      process,
      status,
      request,
      jobs,
      ctx,
    };
  }

  it('keeps enrichment pending without a provider call after plan lapse and resumes on payment', async () => {
    const s = await setup('polar');
    const billing = createBillingWriter(t.pool);
    await billing.writePlan(s.ws, {
      status: 'canceled',
      endsAt: new Date(Date.now() - 31 * 86400000),
    });
    const before = await s.request();
    await s.process();
    expect(s.lookup).not.toHaveBeenCalled();
    expect(await s.request()).toMatchObject({
      pending: true,
      failures: before?.failures,
      checkedAt: before?.checkedAt,
    });
    expect((await s.request())?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    await billing.writePlan(s.ws, { status: 'active', endsAt: new Date(Date.now() + 86400000) });
    await s.run((tx) => tx.update(schema.enrichmentRequests).set({ nextAttemptAt: new Date(0) }));
    await s.process();
    expect(s.lookup).toHaveBeenCalled();
    expect((await s.request())?.pending).toBe(false);
  });

  it.each(['paused', 'disconnected', 'needs_reauth'] as const)(
    'holds a %s provider without hourly sweeps or stale jobs, then releases on activation',
    async (status) => {
      const s = await setup();
      await s.run((tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, s.connection.id)),
      );
      expect(await enrichMember(t.db, s.ws, s.memberId)).toEqual({
        memberId: s.memberId,
        status: 'busy',
        cached: false,
        fragments: 0,
        retryAfterSeconds: 3600,
      });
      await s.process();
      expect(await s.request()).toMatchObject({ pending: true, nextAttemptAt: HELD_UNTIL_ACTIVE });
      const waiting = await s.request();
      await s.process();
      expect(await s.request()).toEqual(waiting);
      const later = new Date(Date.now() + 2 * 86400000);
      expect(
        (await t.db.sweeper((tx) => pendingEnrichment(tx, later))).some(
          (r) => r.workspaceId === s.ws,
        ),
      ).toBe(false);
      expect(s.lookup).not.toHaveBeenCalled();
      // The shared completion hook is also what reconnect/OAuth paths call.
      await s.run(async (tx) => {
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, s.connection.id));
        await connectionActivated(tx, s.connection.id);
      });
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      await s.process();
      expect(s.lookup).toHaveBeenCalledTimes(1);
      expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
    },
  );

  it('resumes held work through a status edit without releasing another tenant', async () => {
    const a = await setup();
    const b = await setup();
    for (const s of [a, b]) {
      await s.status('paused');
      await s.process();
    }
    await a.status('active');
    expect((await a.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await b.request())?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
  });

  /** Change state after the stopped-provider read committed, before finalization. */
  function afterStoppedRead(change: () => Promise<unknown>): TenantDb {
    let changed = false;
    return {
      ...t.db,
      async tenant<T>(ws: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
        const value = await t.db.tenant(ws, fn);
        if (
          !changed &&
          value !== null &&
          typeof value === 'object' &&
          'stoppedConnectionId' in value
        ) {
          changed = true;
          await change();
        }
        return value;
      },
    };
  }

  it.each(['resume', 'new provider', 'manual request'] as const)(
    'cannot overwrite a %s that commits before the hold',
    async (change) => {
      const s = await setup();
      await s.status('paused');
      const db = afterStoppedRead(() =>
        change === 'resume'
          ? s.status('active')
          : change === 'new provider'
            ? s.addProvider('apollo')
            : s.run((tx) => queueEnrichment(tx, s.memberId)),
      );
      await s.process(db);
      const request = await s.request();
      // A new provider may already have answered in the same waterfall.
      expect(request?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(request?.manual).toBe(change === 'manual request');
      await s.process();
      expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
      expect(s.lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a stopped provider pending when the remaining waterfall only misses', async () => {
    const s = await setup();
    await s.addProvider('apollo');
    await s.status('paused');
    s.lookup.mockResolvedValueOnce(null);
    await s.process();
    expect(s.lookup).toHaveBeenCalledTimes(1);
    expect(await s.request()).toMatchObject({ pending: true, nextAttemptAt: HELD_UNTIL_ACTIVE });
    await s.status('active');
    await s.process();
    expect(s.lookup).toHaveBeenCalledTimes(2);
    expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
  });

  it('a newly created active provider releases an existing hold', async () => {
    const s = await setup();
    await s.status('paused');
    await s.process();
    await s.addProvider('apollo');
    expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    await s.process();
    expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
    expect(s.lookup).toHaveBeenCalledTimes(1);
  });

  it('cannot recreate a pending hold after an explicit manual check completed', async () => {
    const s = await setup();
    await s.status('paused');
    await s.process(
      afterStoppedRead(() => s.run((tx) => recordEnrichmentCheck(tx, s.memberId, 'enriched'))),
    );
    expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
    expect(s.lookup).not.toHaveBeenCalled();
  });

  it.each(['first key', 'cap'] as const)(
    'releases a hold when a new fallback gains its %s later',
    async (change) => {
      const s = await setup();
      const fallback = await s.addProvider('apollo');
      if (change === 'first key') await s.run((tx) => setCredentials(tx, fallback.id, {}));
      else
        await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } }));
      await s.status('paused');
      await s.process();
      expect((await s.request())?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
      if (change === 'first key') {
        await s.run((tx) => setCredentials(tx, fallback.id, { apiKey: 'first-provider-key' }));
      } else {
        await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } }));
      }
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      await s.process();
      expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
      expect(s.lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('an explicit key replacement wakes holds, but OAuth refreshes and unchanged keys do not', async () => {
    const s = await setup();
    const fallback = await s.addProvider('apollo');
    await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } }));
    await s.status('paused');
    await s.process();
    await s.run((tx) => setCredentials(tx, fallback.id, { apiKey: 'test-provider-key' }));
    expect((await s.request())?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
    await s.run((tx) =>
      setCredentials(
        tx,
        fallback.id,
        { apiKey: 'refreshed-key' },
        { preserveConnectionVerification: true },
      ),
    );
    expect((await s.request())?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
    await s.run((tx) => setCredentials(tx, fallback.id, { apiKey: 'replacement-key' }));
    expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it.each([false, true])(
    'a provider config edit wakes held or about-to-hold requests (%s)',
    async (inFlight) => {
      const s = await setup();
      await s.status('paused');
      const change = async () => {
        const input = await prepareConnectionUpdate(s.run, {
          connectionId: s.connection.id,
          config: { provider: 'apollo' },
          credentials: { apiKey: 'fake-apollo-key' },
          connectorFor: () => enrichmentConnector,
        });
        await s.run((tx) => updateConnection(tx, input));
      };
      if (inFlight) await s.process(afterStoppedRead(change));
      else {
        await s.process();
        await change();
      }
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(s.lookup).not.toHaveBeenCalled();
    },
  );

  it.each(['first key', 'cap'] as const)(
    'a %s saved before finalization cannot be overwritten by a hold',
    async (change) => {
      const s = await setup();
      const fallback = await s.addProvider('apollo');
      if (change === 'first key') await s.run((tx) => setCredentials(tx, fallback.id, {}));
      else
        await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } }));
      await s.status('paused');
      await s.process(
        afterStoppedRead(() =>
          change === 'first key'
            ? s.run((tx) => setCredentials(tx, fallback.id, { apiKey: 'first-provider-key' }))
            : s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } })),
        ),
      );
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      await s.process();
      expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
      expect(s.lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('unchanged caps leave holds alone and changed caps preserve ordinary retry backoff', async () => {
    const s = await setup();
    await s.status('paused');
    await s.process();
    await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } }));
    expect((await s.request())?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
    const retryAt = new Date(Date.now() + 300000);
    await s.run((tx) =>
      tx.update(schema.enrichmentRequests).set({ nextAttemptAt: retryAt, lastStatus: 'busy' }),
    );
    await s.run((tx) => setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 20, apollo: 0 } }));
    expect((await s.request())?.nextAttemptAt).toEqual(retryAt);
  });

  it('a concurrent cap restore compares against the committed disabled cap before releasing holds', async () => {
    const s = await setup();
    await s.addProvider('apollo');
    await s.status('paused');
    const disabled = deferred();
    const commit = deferred();
    let disablingPid = 0;
    const disabling = s.run(async (tx) => {
      await lockWorkspace(tx);
      const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      disablingPid = pid.rows[0]?.pid ?? 0;
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
      // A durable request waiting for an unavailable provider. Commit it with
      // the disabled cap so the competing save must inspect that state anew.
      await tx.update(schema.enrichmentRequests).set({
        nextAttemptAt: HELD_UNTIL_ACTIVE,
        lastStatus: 'busy',
      });
      disabled.resolve();
      await commit.promise;
    });
    let restoring: Promise<unknown> | undefined;
    try {
      await disabled.promise;
      restoring = s.run((tx) =>
        setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } }),
      );
      // The save must block before reading any caps, so it sees the disabled
      // cap committed by the competing writer.
      await expect
        .poll(async () => {
          const result = await t.superuser.query<{ blocked: boolean }>(
            'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
            [disablingPid],
          );
          return result.rows[0]?.blocked;
        })
        .toBe(true);
      commit.resolve();
      const [, settings] = await Promise.all([disabling, restoring]);
      expect(settings).toMatchObject({ enrichmentCaps: { apollo: 10 } });
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      commit.resolve();
      await Promise.allSettled([disabling, ...(restoring ? [restoring] : [])]);
    }
  });

  it('activation overlapping the hold transaction releases the committed hold', async () => {
    const s = await setup();
    await s.status('paused');
    const held = deferred();
    const commit = deferred();
    let blocked = false;
    const db: TenantDb = {
      ...t.db,
      tenant: (ws, fn) =>
        t.db.tenant(ws, async (tx) => {
          const value = await fn(tx);
          const [request] = await tx.select().from(schema.enrichmentRequests);
          if (!blocked && request?.nextAttemptAt.getTime() === HELD_UNTIL_ACTIVE.getTime()) {
            blocked = true;
            held.resolve();
            await commit.promise;
          }
          return value;
        }),
    };
    const job = s.process(db);
    try {
      await held.promise;
      const started = deferred();
      const input = await prepareConnectionUpdate(s.run, {
        connectionId: s.connection.id,
        config: {},
        status: 'active',
        connectorFor: () => enrichmentConnector,
      });
      const resumed = s.run(async (tx) => {
        started.resolve();
        return updateConnection(tx, input);
      });
      await started.promise;
      commit.resolve();
      await Promise.all([job, resumed]);
      expect((await s.request())?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      commit.resolve();
      await job;
    }
  });

  it.each([false, true])(
    'a pause during lookup holds only if no active fallback answers (%s)',
    async (fallback) => {
      const s = await setup();
      if (fallback) await s.addProvider('apollo');
      const called = deferred();
      const finish = deferred();
      s.lookup.mockImplementationOnce(async () => {
        called.resolve();
        await finish.promise;
        return { fragments: [{ field: 'title', value: 'Discarded response' }] };
      });
      const job = s.process();
      try {
        await called.promise;
        await s.status('paused');
        finish.resolve();
        await job;
        if (fallback) {
          expect(await s.request()).toMatchObject({ pending: false, lastStatus: 'enriched' });
          expect(s.lookup).toHaveBeenCalledTimes(2);
        } else {
          expect(await s.request()).toMatchObject({
            pending: true,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
          });
          expect(s.lookup).toHaveBeenCalledTimes(1);
        }
        const cache = await s.run((tx) => tx.select().from(schema.enrichmentCache));
        expect(cache.find((r) => r.provider === 'pdl')).toMatchObject({
          fetchedAt: null,
          leaseToken: null,
        });
      } finally {
        finish.resolve();
        await job;
      }
    },
  );
});
