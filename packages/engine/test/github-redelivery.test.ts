import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition } from '@ocmgr/jobs';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { setCredentials } from '../src/credentials.js';
import * as recovery from '../src/github-redelivery.js';
import {
  githubRedeliverFailed,
  prepareGitHubRedelivery,
  redeliverGitHubAppFailures,
} from '../src/github-redelivery.js';
import { githubRedeliveryJobs } from '../src/github-redelivery-jobs.js';

// Database-backed: deliberately not run by the laptop-only validation command.
describe.skipIf(databaseUrl() === null)('durable GitHub redelivery claims', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
  const connection = (installationId = 10, tenantRun = run) =>
    tenantRun(async (tx) => {
      const id = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { org: 'example', installation_id: installationId } })
        .where(eq(schema.connections.id, id));
      await setCredentials(tx, id, { app_id: '1', pem });
      return id;
    });
  function provider(guid: string, payload: unknown = { action: 'created' }) {
    const delivery = {
      id: 1,
      guid,
      installation_id: 10,
      delivered_at: new Date().toISOString(),
      status_code: 503,
    };
    return vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return new Response(null, { status: 202 });
      if (String(url).endsWith('/1')) return Response.json({ ...delivery, request: { payload } });
      return Response.json([delivery]);
    });
  }
  const since = () => new Date(Date.now() - 3_600_000).toISOString();
  it('claims a GUID once under concurrent runs and on rerun, including uppercase connection IDs', async () => {
    const id = await connection();
    const fetcher = provider(randomUUID());
    const invoke = (connectionId = id) =>
      githubRedeliverFailed(run, { id: connectionId, since: since() }, undefined, {
        fetch: fetcher,
      });
    const results = await Promise.all([invoke(), invoke(id.toUpperCase())]);
    expect(results.reduce((n, r) => n + r.requested, 0)).toBe(1);
    expect((await invoke()).requested).toBe(0);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
  it('dry-run neither claims nor POSTs; real execution remains eligible', async () => {
    const id = await connection();
    const fetcher = provider(randomUUID());
    expect(
      await githubRedeliverFailed(run, { id, since: since(), dryRun: true }, undefined, {
        fetch: fetcher,
      }),
    ).toMatchObject({ eligible: 1, requested: 0 });
    const claims = await run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'github.redelivery_requested'),
            sql`${schema.auditEvents.subjects}->>'connectionId' = ${id}`,
          ),
        ),
    );
    expect(claims).toHaveLength(0);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(
      (await githubRedeliverFailed(run, { id, since: since() }, undefined, { fetch: fetcher }))
        .requested,
    ).toBe(1);
  });
  it('skips received provider IDs and matching native payloads but not forged GUID headers', async () => {
    const id = await connection();
    for (const [key, payload, requests] of [
      ['provider', {}, 0],
      ['native', { action: 'created' }, 0],
      ['forged', { action: 'unrelated' }, 1],
    ] as const) {
      const guid = randomUUID();
      await run((tx) =>
        tx.insert(schema.inboundEvents).values({
          connectionId: id,
          providerEventId: key === 'provider' ? guid : randomUUID(),
          headers: { 'x-github-delivery': guid },
          payload,
          verified: true,
        }),
      );
      const result = await githubRedeliverFailed(run, { id, since: since() }, undefined, {
        fetch: provider(guid),
      });
      expect(result.requested).toBe(requests);
    }
  });
  it('scans one App across tenant-owned installations and preserves each durable claim', async () => {
    const otherRun = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(other, fn);
    const first = await connection(10);
    const second = await connection(20, otherRun);
    const received = randomUUID();
    await run((tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({ connectionId: first, providerEventId: received, payload: {}, verified: true }),
    );
    const deliveries = [
      { id: 1, guid: received, installation_id: 10 },
      { id: 2, guid: randomUUID(), installation_id: 10 },
      { id: 3, guid: randomUUID(), installation_id: 20 },
      { id: 4, guid: randomUUID(), installation_id: 99 },
      { id: 5, guid: randomUUID(), installation_id: 20, status_code: 413 },
    ].map((row) => ({ delivered_at: new Date().toISOString(), status_code: 503, ...row }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST' ? new Response(null, { status: 202 }) : Response.json(deliveries),
      );
    const targets = await Promise.all([
      prepareGitHubRedelivery(run, first),
      prepareGitHubRedelivery(otherRun, second),
    ]);
    const invoke = () => redeliverGitHubAppFailures(targets, since(), { fetch: fetcher });
    const results = await Promise.all([invoke(), invoke()]);
    expect(results.reduce((sum, result) => sum + (result?.requested ?? 0), 0)).toBe(2);
    expect((await invoke())?.requested).toBe(0);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(3);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
    for (const [tenantRun, id, deliveryId] of [
      [run, first, 2],
      [otherRun, second, 3],
    ] as const) {
      const claims = await tenantRun((tx) =>
        tx
          .select({ subjects: schema.auditEvents.subjects })
          .from(schema.auditEvents)
          .where(sql`${schema.auditEvents.subjects}->>'connectionId' = ${id}`),
      );
      expect(
        claims
          .filter((claim) => claim.subjects.deliveryId !== undefined)
          .map((claim) => claim.subjects.deliveryId),
      ).toEqual([String(deliveryId)]);
    }
  });
  it('drains a 60-delivery installation backlog without repeating durable intents', async () => {
    const id = await connection(777);
    const start = Date.now();
    const originalSince = new Date(start - 3_600_000).toISOString();
    const deliveries = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      guid: randomUUID(),
      installation_id: 777,
      delivered_at: new Date(start - 3_599_000).toISOString(),
      status_code: 503,
    }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST' ? new Response(null, { status: 202 }) : Response.json(deliveries),
      );
    for (let pass = 0; pass < 4; pass++) {
      const targets = [await prepareGitHubRedelivery(run, id, undefined, start + pass * 60_000)];
      expect(
        await redeliverGitHubAppFailures(targets, originalSince, {
          fetch: fetcher,
          now: () => start + pass * 60_000,
        }),
      ).toMatchObject({
        requested: [25, 25, 10, 0][pass],
        truncated: pass < 2,
        truncationReasons: pass < 2 ? ['connection_intents'] : [],
      });
    }
    const claims = await run((tx) =>
      tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'github.redelivery_requested'),
            sql`${schema.auditEvents.subjects}->>'connectionId' = ${id}`,
          ),
        ),
    );
    expect(claims).toHaveLength(60);
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(60);
    expect(new Set(posts.map(([url]) => String(url))).size).toBe(60);
  });
  it('accepts one continuation beside an active scan and promotes racing fresh jobs', async () => {
    const jobs = githubRedeliveryJobs();
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [jobs.recover] as unknown as JobDefinition<never>[],
      work: false,
    });
    await worker.start();
    try {
      for (const freshFirst of [false, true]) {
        const appId = randomUUID();
        const original = { appId, cycle: 123 };
        const active = await worker.enqueue(jobs.recover, original);
        expect(active).not.toBeNull();
        expect(await worker.boss.fetch(jobs.recover.name)).toMatchObject([{ id: active }]);
        const fresh = { appId, cycle: 124 };
        if (freshFirst) expect(await worker.enqueue(jobs.recover, fresh)).not.toBeNull();
        const continuation = { ...original, since: since(), continuation: 1 };
        const sent = await worker.enqueue(jobs.recover, continuation, { startAfter: 60 });
        expect(sent === null).toBe(freshFirst);
        expect(await worker.enqueue(jobs.recover, continuation, { startAfter: 60 })).toBeNull();
        expect(await worker.enqueue(jobs.recover, fresh)).toBeNull();
        const queued = await worker.boss.findJobs(jobs.recover.name, { key: appId, queued: true });
        expect(queued).toHaveLength(1);
        expect(queued[0]?.data).toMatchObject(continuation);
        expect(queued[0]?.startAfter.getTime()).toBeGreaterThan(Date.now() + 50_000);
        // Make it due, then prove stately still refuses to fetch it beside its predecessor.
        await worker.boss.update(jobs.recover.name, undefined, {
          singletonKey: appId,
          startAfter: 0,
        });
        expect(await worker.boss.fetch(jobs.recover.name)).toEqual([]);
        if (!active) throw new Error('Missing active scan');
        await worker.boss.complete(jobs.recover.name, active);
        expect(await worker.boss.fetch(jobs.recover.name)).toMatchObject([{ id: queued[0]?.id }]);
        expect(
          await worker.enqueue(
            jobs.recover,
            {
              ...continuation,
              continuation: 2,
            },
            { startAfter: 60 },
          ),
        ).not.toBeNull();
      }
    } finally {
      await worker.stop();
    }
  });
  it('upgrades an existing exclusive queue and drains its backlog through stately continuations', async () => {
    await connection(778);
    const jobs = githubRedeliveryJobs();
    const queueSchema = 'github_upgrade';
    const oldWorker = createWorker({
      db: t.db,
      connectionString: t.url,
      schema: queueSchema,
      jobs: [jobs.legacyRecover] as unknown as JobDefinition<never>[],
      work: false,
    });
    const start = Date.now();
    const payload = { appId: '1', cycle: 321, failedAt: new Date(start - 1000).toISOString() };
    await oldWorker.start();
    try {
      expect(await oldWorker.boss.getQueue('github.redeliver')).toMatchObject({
        policy: 'exclusive',
      });
      expect(await oldWorker.boss.getQueue('github.redelivery_scan')).toBeNull();
      expect(await oldWorker.enqueue(jobs.legacyRecover, payload)).not.toBeNull();
    } finally {
      await oldWorker.stop();
    }
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      schema: queueSchema,
      jobs: Object.values(jobs) as unknown as JobDefinition<never>[],
      consume: () => false, // Reconcile real queues, but drive fetch/complete without wall-clock waits.
    });
    const deliveries = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      guid: randomUUID(),
      installation_id: 778,
      status_code: 503,
      delivered_at: new Date(start - 3_599_000).toISOString(),
    }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST' ? new Response(null, { status: 202 }) : Response.json(deliveries),
      );
    const original = recovery.redeliverGitHubAppFailures;
    const scan = vi
      .spyOn(recovery, 'redeliverGitHubAppFailures')
      .mockImplementation((targets, since, options) =>
        original(targets, since, { ...options, fetch: fetcher }),
      );
    await worker.start();
    try {
      expect(await worker.boss.getQueue('github.redeliver')).toMatchObject({ policy: 'exclusive' });
      expect(await worker.boss.getQueue('github.redelivery_scan')).toMatchObject({
        policy: 'stately',
      });
      const ctx: JobContext = {
        db: t.db,
        now: () => new Date(start),
        enqueue: worker.enqueue,
        log: vi.fn(),
        jobId: randomUUID(),
        jobName: jobs.legacyRecover.name,
      };
      const [legacy] = await worker.boss.fetch(jobs.legacyRecover.name);
      if (!legacy) throw new Error('Missing queued legacy job');
      await jobs.legacyRecover.run(jobs.legacyRecover.schema.parse(legacy.data), ctx);
      await jobs.legacyRecover.run(jobs.legacyRecover.schema.parse(legacy.data), ctx);
      expect(scan).not.toHaveBeenCalled();
      expect(await worker.boss.findJobs(jobs.recover.name, { queued: true })).toHaveLength(1);
      await worker.boss.complete(jobs.legacyRecover.name, legacy.id);
      const originalSince = new Date(start - 3_600_000).toISOString();
      for (let pass = 0; pass < 3; pass++) {
        const [job] = await worker.boss.fetch(jobs.recover.name);
        if (!job) throw new Error('Missing recovery scan');
        ctx.now = () => new Date(start + pass * 60_000);
        await jobs.recover.run(jobs.recover.schema.parse(job.data), ctx);
        expect(ctx.log).toHaveBeenLastCalledWith(
          'github: App hook recovery completed',
          expect.objectContaining({
            since: originalSince,
            continuation: pass,
            requested: pass < 2 ? 25 : 10,
            truncated: pass < 2,
          }),
        );
        const pending = await worker.boss.findJobs(jobs.recover.name, { queued: true });
        expect(pending).toHaveLength(pass < 2 ? 1 : 0);
        if (pass < 2) {
          expect(pending[0]?.data).toMatchObject({ since: originalSince, continuation: pass + 1 });
          expect(pending[0]?.startAfter.getTime()).toBeGreaterThan(Date.now() + 50_000);
          await worker.boss.update(jobs.recover.name, undefined, {
            singletonKey: '1',
            startAfter: 0,
          });
          expect(await worker.boss.fetch(jobs.recover.name)).toEqual([]);
        }
        await worker.boss.complete(jobs.recover.name, job.id);
      }
      const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(posts).toHaveLength(60);
      expect(new Set(posts.map(([url]) => String(url))).size).toBe(60);
    } finally {
      scan.mockRestore();
      await worker.stop();
    }
  });
  it('discovers GitHub Apps with the real column-restricted sweeper role', async () => {
    await connection();
    const enqueue = vi.fn<JobContext['enqueue']>(async () => randomUUID());
    const ctx = {
      db: t.db,
      now: () => new Date(),
      enqueue,
      log: vi.fn(),
      jobId: randomUUID(),
      jobName: 'github.redelivery_sweep',
    } satisfies JobContext;
    const jobs = githubRedeliveryJobs();
    await jobs.sweep.run({}, ctx);
    const appJobs = enqueue.mock.calls.filter(([job]) => job.name === 'github.redelivery_scan');
    expect(appJobs).toHaveLength(1);
    expect(appJobs[0]?.[1]).toMatchObject({ appId: '1' });
  });
  it('never uses another workspace connection or credentials', async () => {
    const id = await connection();
    const fetcher = provider(randomUUID());
    await expect(
      githubRedeliverFailed((fn) => t.db.tenant(other, fn), { id, since: since() }, undefined, {
        fetch: fetcher,
      }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps the intent after an ambiguous POST failure', async () => {
    const id = await connection();
    const fetcher = provider(randomUUID());
    const original = fetcher.getMockImplementation();
    if (!original) throw new Error('Missing fetch mock');
    fetcher.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') throw new Error('socket closed after sending');
      return original(url, init);
    });
    const invoke = () =>
      githubRedeliverFailed(run, { id, since: since() }, undefined, { fetch: fetcher });
    expect(await invoke()).toMatchObject({ requested: 0, failed: 1 });
    expect(await invoke()).toMatchObject({ requested: 0, eligible: 0, skipped: 1 });
  });
});
