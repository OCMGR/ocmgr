import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import {
  backfillHeads,
  backfillHeadsSql,
  createBackfillFairShare,
} from '../src/backfill-fair-share.js';
import { defineSystemJob, type JobContext, type JobDefinition } from '../src/define.js';
import { createWorker } from '../src/runner.js';

const Page = z.object({
  workspaceId: z.uuid(),
  connectionId: z.uuid(),
  page: z.number().int().default(1),
});
type Page = z.infer<typeof Page>;

/** The production shape: singleton per connection, four slots across the instance. */
function pageJob(run: (p: Page, ctx: JobContext) => Promise<void>) {
  return defineSystemJob<Page>({
    name: 'ingest.backfill_page',
    schema: Page,
    queue: { policy: 'singleton', retryLimit: 0 },
    work: { localConcurrency: 4, groupConcurrency: 4, backfillMaxShare: 0 },
    sendOptions: (p) => ({
      singletonKey: `${p.workspaceId.toLowerCase()}:${p.connectionId.toLowerCase()}`,
      group: { id: 'backfill' },
    }),
    run: (p, ctx) => run(p, ctx),
  });
}

describe.skipIf(databaseUrl() === null)('backfill fair share through the worker', () => {
  it('reports one due head per idle connection and every running page, live', async () => {
    const t = await freshDatabase();
    const job = pageJob(async () => {});
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      work: false,
    });
    const a = randomUUID(),
      b = randomUUID();
    const [busy, idle, future, blocked] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    try {
      await worker.start();
      await worker.enqueue(job, { workspaceId: a.toUpperCase(), connectionId: busy, page: 1 });
      await worker.enqueue(job, { workspaceId: a, connectionId: busy, page: 2 });
      const idleId = await worker.enqueue(job, {
        workspaceId: a.toUpperCase(),
        connectionId: idle,
        page: 1,
      });
      await worker.enqueue(
        job,
        { workspaceId: b, connectionId: future, page: 1 },
        { startAfter: 3600 },
      );
      const blockedId = await worker.enqueue(job, {
        workspaceId: b,
        connectionId: blocked,
        page: 1,
      });
      await t.pool.query('update pgboss.job set blocked = true where id = $1', [blockedId]);
      await worker.boss.createQueue('piece.backfill', { policy: 'singleton' });
      await worker.boss.send('piece.backfill', { workspaceId: b }, { singletonKey: `${b}:other` });
      const [running] = await worker.boss.fetch(job.name, { groupConcurrency: 4 });
      expect((running?.data as Page | undefined)?.connectionId).toBe(busy);

      const state = await backfillHeads(worker.boss, 'pgboss', job.name);
      // The busy connection's second page waits for its first; nothing else is due.
      expect(state.heads).toEqual([{ id: idleId, workspace: a, connection: `${a}:${idle}` }]);
      expect(state.running).toEqual([{ workspace: a, connection: `${a}:${busy}` }]);
      // Gated on the slot count: no heads while every slot is taken, the same heads otherwise.
      const full = await backfillHeads(worker.boss, 'pgboss', job.name, 1);
      expect(full).toEqual({ heads: [], running: state.running });
      expect(await backfillHeads(worker.boss, 'pgboss', job.name, 2)).toEqual(state);
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  it('interleaves workspaces in the head window, so many old connections cannot hide a new one', async () => {
    const t = await freshDatabase();
    const job = pageJob(async () => {});
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      work: false,
    });
    const crowded = randomUUID(),
      lone = randomUUID();
    try {
      await worker.start();
      const old: string[] = [];
      for (let n = 0; n < 3; n++)
        old.push(
          (await worker.enqueue(job, {
            workspaceId: crowded,
            connectionId: randomUUID(),
            page: 1,
          })) ?? '',
        );
      const newest = await worker.enqueue(job, {
        workspaceId: lone,
        connectionId: randomUUID(),
        page: 1,
      });
      const { rows } = await t.pool.query(backfillHeadsSql('pgboss', 2), [job.name]);
      const heads = rows[0].heads as { id: string; workspace: string }[];
      // Oldest-first, a window of two would hold only the crowded workspace.
      expect(heads.map((head) => head.id)).toEqual([old[0], newest]);
      const all = await t.pool.query(backfillHeadsSql('pgboss', 8), [job.name]);
      expect((all.rows[0].heads as { id: string }[]).map((head) => head.id)).toEqual([
        old[0],
        newest,
        old[1],
        old[2],
      ]);
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  it('claims the successor as soon as the live key clears despite a stale monitor sample', async () => {
    const t = await freshDatabase();
    const job = pageJob(async () => {});
    const options = {
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    };
    const sender = createWorker(options);
    const reader = createWorker(options);
    const page = { workspaceId: randomUUID(), connectionId: randomUUID(), page: 1 };
    try {
      await sender.start();
      const first = await sender.enqueue(job, page);
      const second = await sender.enqueue(job, { ...page, page: 2 });
      if (!first || !second) throw new Error('missing pages');
      expect((await sender.boss.fetch(job.name))[0]?.id).toBe(first);
      await t.pool.query('update pgboss.queue set singletons_active=$2 where name=$1', [
        job.name,
        [`${page.workspaceId}:${page.connectionId}`],
      ]);
      await reader.start();
      const fair = createBackfillFairShare(reader.boss, 'pgboss', job.name, {
        slots: 4,
        maximum: 0,
      });
      const take = () => fair.fetch({ groupConcurrency: 4 });
      expect(await take()).toEqual([]);
      await sender.boss.complete(job.name, first);
      expect((await take())[0]?.id).toBe(second);
    } finally {
      await reader.stop();
      await sender.stop();
      await t.close();
    }
  });

  it('serializes the slot decision across workers but releases it before handling the page', async () => {
    const t = await freshDatabase();
    const job = pageJob(async () => {});
    const options = {
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    };
    const a = createWorker(options);
    const b = createWorker(options);
    const take = (worker: typeof a) =>
      createBackfillFairShare(worker.boss, 'pgboss', job.name, { slots: 4, maximum: 1 }).fetch({
        groupConcurrency: 4,
      });
    try {
      await a.start();
      await b.start();
      const big = randomUUID();
      const first = await a.enqueue(job, { workspaceId: big, connectionId: randomUUID(), page: 1 });
      await a.enqueue(job, { workspaceId: big, connectionId: randomUUID(), page: 1 });
      const other = await a.enqueue(job, {
        workspaceId: randomUUID(),
        connectionId: randomUUID(),
        page: 1,
      });
      // Another process polls between selection and the native UPDATE.
      const fetch = a.boss.fetch.bind(a.boss);
      let competing: unknown;
      vi.spyOn(a.boss, 'fetch').mockImplementationOnce(async (name, options) => {
        competing = await take(b);
        return fetch(name, options);
      });
      const claimed = await take(a);
      expect(competing).toEqual([]);
      expect(claimed[0]?.id).toBe(first);
      expect((await take(b))[0]?.id).toBe(other);
    } finally {
      await b.stop();
      await a.stop();
      await t.close();
    }
  });

  it('keeps a short walk moving while an older backlog of long pages holds the other slots', async () => {
    const t = await freshDatabase();
    const big = randomUUID(),
      small = randomUUID();
    const smallConnection = randomUUID();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = new Map<string, number>();
    const bigWhileSmallRan: number[] = [];
    const smallPages: number[] = [];
    let bigDone = 0;
    const job = pageJob(async (p, ctx) => {
      active.set(p.workspaceId, (active.get(p.workspaceId) ?? 0) + 1);
      try {
        if (p.workspaceId === big) {
          await gate;
          bigDone++;
          return;
        }
        bigWhileSmallRan.push(active.get(big) ?? 0);
        smallPages.push(p.page);
        // A resumable walk: each page queues the next, as backfill pages do.
        if (p.page < 5) await ctx.enqueue(job, { ...p, page: p.page + 1 });
      } finally {
        active.set(p.workspaceId, (active.get(p.workspaceId) ?? 0) - 1);
      }
    });
    const options = {
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 0.5,
    };
    const producer = createWorker({ ...options, work: false });
    const worker = createWorker(options);
    try {
      await producer.start();
      // Six long walks are queued first; oldest-first would give them all four slots.
      for (let n = 0; n < 6; n++)
        await producer.enqueue(job, { workspaceId: big, connectionId: randomUUID(), page: 1 });
      await producer.enqueue(job, { workspaceId: small, connectionId: smallConnection, page: 1 });
      await worker.start();

      await expect.poll(() => smallPages.length, { timeout: 30_000 }).toBe(5);
      expect(smallPages).toEqual([1, 2, 3, 4, 5]);
      expect(bigDone).toBe(0);
      // The big workspace never held the small one's slot, but it did borrow the spare.
      expect(Math.max(...bigWhileSmallRan)).toBeLessThanOrEqual(3);
      // With nobody else waiting, a lone workspace gets every slot back.
      await expect.poll(() => active.get(big), { timeout: 30_000 }).toBe(4);
      release();
      await expect.poll(() => bigDone, { timeout: 30_000 }).toBe(6);
    } finally {
      release();
      await worker.stop();
      await producer.stop();
      await t.close();
    }
  });
});
