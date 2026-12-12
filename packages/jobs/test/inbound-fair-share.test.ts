import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { defineSystemJob, type JobDefinition } from '../src/define.js';
import {
  createInboundFairShare,
  inboundWorkspaceHeads,
  inboundWorkspaceHeadsSql,
} from '../src/inbound-fair-share.js';
import { createWorker } from '../src/runner.js';

describe.skipIf(databaseUrl() === null)('inbound fair share through the worker', () => {
  it('finds eligible workspace heads across subject groups, excluding future, blocked and other-queue work', async () => {
    const t = await freshDatabase();
    const job = defineSystemJob({
      name: 'ingest.inbound',
      schema: z.object({ workspaceId: z.uuid(), id: z.uuid() }),
      queue: { policy: 'short' },
      sendOptions: (p) => ({ singletonKey: p.id }),
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      schema: 'fair_boss',
      jobs: [job] as unknown as JobDefinition<never>[],
      work: false,
    });
    const a = randomUUID(),
      b = randomUUID(),
      future = randomUUID(),
      blocked = randomUUID();
    try {
      await worker.start();
      const send = (workspaceId: string, group?: string, startAfter = 0) =>
        worker.enqueue(
          job,
          { workspaceId, id: randomUUID() },
          { startAfter, ...(group ? { group: { id: group } } : {}) },
        );
      await send(a, 'held');
      await send(a, 'held');
      await send(b);
      await send(future, undefined, 3600);
      const blockedId = await send(blocked);
      await t.pool.query('update fair_boss.job set blocked = true where id = $1', [blockedId]);
      await worker.boss.createQueue('piece.inbound', { policy: 'short' });
      await worker.boss.send('piece.inbound', { workspaceId: randomUUID(), id: randomUUID() });
      const [running] = await worker.boss.fetch(job.name, { groupConcurrency: 1 });
      if (!running) throw new Error('missing held group');
      expect(running.groupId).toBe('held');
      expect(
        (await inboundWorkspaceHeads(worker.boss, 'fair_boss')).map((h) => h.workspace),
      ).toEqual([b]);
      await send(a, 'independent');
      expect(
        (await inboundWorkspaceHeads(worker.boss, 'fair_boss')).map((h) => h.workspace).sort(),
      ).toEqual([a, b].sort());
      const indexes = await t.pool.query(
        "select indexname from pg_indexes where schemaname = 'fair_boss' and indexname like 'ocmgr_inbound_subject_heads_idx_%'",
      );
      expect(indexes.rows.length).toBeGreaterThan(0);
      await worker.boss.complete(job.name, running.id);
    } finally {
      await worker.stop();
      await t.close();
    }
  });
  it('admits four slots per contender within eight fetches with zero fairness requeues, then gives a lone workspace all eight', async () => {
    const t = await freshDatabase();
    const big = randomUUID(),
      small = randomUUID();
    let release!: () => void;
    let gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = new Map<string, number>();
    const groups = new Set<string>();
    const started: string[] = [];
    const done = new Set<string>();
    const failures: string[] = [];
    let fetches = 0;
    let smallFetches = 0;
    let inserts = 0;
    const job = defineSystemJob({
      name: 'ingest.inbound',
      schema: z.object({ workspaceId: z.uuid(), id: z.uuid() }),
      queue: { policy: 'short', notify: true },
      work: {
        localConcurrency: 8,
        groupConcurrency: 1,
        inboundMaxShare: 0,
        notifyPollingIntervalSeconds: 0.5,
      },
      sendOptions: (p) => ({ singletonKey: p.id }),
      run: async (p, ctx) => {
        const group = ctx.groupId;
        if (!group || groups.has(group)) failures.push('subject ran concurrently');
        if (done.has(p.id)) failures.push('receipt processed twice');
        if (group) groups.add(group);
        active.set(p.workspaceId, (active.get(p.workspaceId) ?? 0) + 1);
        started.push(p.id);
        if (p.workspaceId === small) smallFetches = fetches;
        try {
          await gate;
          done.add(p.id);
        } finally {
          active.set(p.workspaceId, (active.get(p.workspaceId) ?? 0) - 1);
          if (group) groups.delete(group);
        }
      },
    });
    const options = {
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 0.5,
    };
    const producer = createWorker({ ...options, work: false });
    const worker = createWorker(options);
    const db = worker.boss.getDb();
    const execute = db.executeSql.bind(db);
    const spy = vi.spyOn(db, 'executeSql').mockImplementation(async (text, values) => {
      if (
        /INSERT INTO \S+\.job\s*\(/i.test(text) &&
        (values?.includes('ingest.inbound') || text.includes("'ingest.inbound'"))
      )
        inserts++;
      const result = await execute(text, values);
      if (text.includes("state = 'active'") && text.includes('started_on = now()'))
        fetches += result.rows.length;
      return result;
    });
    try {
      await producer.start();
      for (const [workspaceId, count] of [
        [big, 200],
        [small, 4],
      ] as const) {
        for (let n = 0; n < count; n++) {
          await producer.enqueue(
            job,
            { workspaceId, id: randomUUID() },
            { group: { id: `${workspaceId}:subject-${n % 16}` } },
          );
        }
      }
      const startedAt = performance.now();
      await worker.start();
      await expect.poll(() => active.get(small), { timeout: 10_000 }).toBe(4);
      expect(active.get(big)).toBe(4);
      expect(done.size).toBe(0);
      expect(smallFetches).toBeGreaterThan(0);
      expect(smallFetches).toBeLessThanOrEqual(8);
      release();
      await expect.poll(() => done.size, { timeout: 30_000 }).toBe(204);
      expect(failures).toEqual([]);
      expect(started).toHaveLength(204);
      const seconds = (performance.now() - startedAt) / 1000;
      expect(inserts).toBe(0);
      expect(
        Number(
          (await t.pool.query("select count(*) from pgboss.job where name = 'ingest.inbound'"))
            .rows[0].count,
        ),
      ).toBe(204);
      console.info(
        `inbound 200/4: ${inserts} fairness inserts in ${seconds.toFixed(3)}s = ${inserts / seconds}/s`,
      );

      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      for (let n = 0; n < 8; n++) {
        await producer.enqueue(
          job,
          { workspaceId: big, id: randomUUID() },
          { group: { id: `${big}:alone-${n}` } },
        );
      }
      await expect.poll(() => active.get(big), { timeout: 10_000 }).toBe(8);
      release();
      await expect.poll(() => done.size).toBe(212);
    } finally {
      release();
      await worker.stop();
      spy.mockRestore();
      await producer.stop();
      await t.close();
    }
  });
  it('rotates two old imports and a newer workspace through one free slot with seven held', async () => {
    const t = await freshDatabase();
    const job = defineSystemJob({
      name: 'ingest.inbound',
      schema: z.object({ workspaceId: z.uuid(), id: z.uuid() }),
      queue: { policy: 'short' },
      sendOptions: (p) => ({ singletonKey: p.id }),
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      work: false,
    });
    let clock = 0;
    const scheduler = createInboundFairShare(worker.boss, 'pgboss', 8, 0, () => clock);
    const held = randomUUID(),
      older = [randomUUID(), randomUUID()],
      newer = randomUUID();
    try {
      await worker.start();
      for (let n = 0; n < 7; n++)
        await worker.enqueue(
          job,
          { workspaceId: held, id: randomUUID() },
          { group: { id: `held-${n}` } },
        );
      for (let n = 0; n < 7; n++)
        expect(await scheduler.fetch({ groupConcurrency: 1 })).toHaveLength(1);
      for (const workspaceId of older)
        for (let n = 0; n < 200; n++)
          await worker.enqueue(
            job,
            { workspaceId, id: randomUUID() },
            { group: { id: `${workspaceId}-${n}` } },
          );
      await worker.enqueue(
        job,
        { workspaceId: newer, id: randomUUID() },
        { group: { id: 'new-subject' } },
      );
      clock += 500;
      const served: string[] = [];
      for (let n = 0; n < 3; n++) {
        const [row] = await scheduler.fetch({ groupConcurrency: 1 });
        if (!row) throw new Error('free slot was not filled');
        served.push((row.data as { workspaceId: string }).workspaceId);
        await worker.boss.complete(job.name, row.id);
        scheduler.release(row.id);
      }
      expect(new Set(served)).toEqual(new Set([...older, newer]));
      expect(served.indexOf(newer) + 1).toBeLessThanOrEqual(3);
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  it('skips a deep active-subject backlog with bounded buffers and latency, borrowing every free slot without inserts', async () => {
    const t = await freshDatabase();
    const a = randomUUID(),
      b = randomUUID();
    const job = defineSystemJob({
      name: 'ingest.inbound',
      schema: z.object({ workspaceId: z.uuid(), id: z.uuid() }),
      queue: { policy: 'short' },
      sendOptions: (p) => ({ singletonKey: p.id }),
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      work: false,
    });
    let clock = 0;
    const scheduler = createInboundFairShare(worker.boss, 'pgboss', 8, 0, () => clock);
    const count = async () =>
      Number(
        (await t.pool.query("select count(*) from pgboss.job where name = 'ingest.inbound'"))
          .rows[0].count,
      );
    try {
      await worker.start();
      await worker.enqueue(
        job,
        { workspaceId: b, id: randomUUID() },
        { group: { id: 'busy-subject' } },
      );
      expect(await scheduler.fetch({ groupConcurrency: 1 })).toHaveLength(1);
      for (let n = 0; n < 200; n++)
        await worker.enqueue(
          job,
          { workspaceId: a, id: randomUUID() },
          { group: { id: `runnable-${n % 16}` } },
        );
      // B has one active job and no waiting rows: A must get every other slot.
      clock += 500;
      const before = await count();
      const rows = (
        await Promise.all(Array.from({ length: 7 }, () => scheduler.fetch({ groupConcurrency: 1 })))
      ).flat();
      expect(rows).toHaveLength(7);
      expect(rows.every((row) => (row.data as { workspaceId: string }).workspaceId === a)).toBe(
        true,
      );
      expect(await count()).toBe(before);
      for (const row of rows) {
        await worker.boss.complete(job.name, row.id);
        scheduler.release(row.id);
      }

      // Now add 20,000 otherwise-eligible receipts behind B's active subject.
      // Explain the exact production head query before/after, on real indexes.
      const explain = async () => {
        const result = await t.pool.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${inboundWorkspaceHeadsSql('pgboss')}`,
        );
        return result.rows[0]['QUERY PLAN'][0];
      };
      await t.pool.query('ANALYZE pgboss.job');
      const shallow = await explain();
      await t.pool.query(
        `INSERT INTO pgboss.job (id, name, data, group_id, policy, singleton_key)
        SELECT gen_random_uuid(), 'ingest.inbound', jsonb_build_object('workspaceId', $1::text, 'id', receipt),
          'busy-subject', 'short', receipt FROM (
            SELECT gen_random_uuid()::text AS receipt FROM generate_series(1, 20000)
          ) receipts`,
        [b],
      );
      await t.pool.query('ANALYZE pgboss.job');
      const deep = await explain();
      type Plan = {
        'Node Type': string;
        Alias?: string;
        'Index Name'?: string;
        'Index Cond'?: string;
        'Actual Rows': number;
        'Actual Loops': number;
        'Rows Removed by Filter'?: number;
        'Rows Removed by Join Filter'?: number;
        Plans?: Plan[];
      };
      const examined = (plan: Plan): number =>
        (plan['Actual Rows'] +
          (plan['Rows Removed by Filter'] ?? 0) +
          (plan['Rows Removed by Join Filter'] ?? 0)) *
          plan['Actual Loops'] +
        (plan.Plans ?? []).reduce((n, child) => n + examined(child), 0);
      const buffers = (plan: Record<string, number>) =>
        (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
      const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
      // Check the candidate specifically: the other loose scans already used
      // this index while j still scanned all 20,000 competing receipts.
      const candidates = nodes(deep.Plan).filter((node) => /^j(?:_\d+)?$/.test(node.Alias ?? ''));
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(candidate['Node Type']).toMatch(/^Index (Only )?Scan$/);
        expect(candidate['Index Name']).toMatch(/^ocmgr_inbound_subject_heads_idx_/);
        expect(candidate['Index Cond']).toContain('w.workspace');
        expect(candidate['Index Cond']).toContain('s.subject');
      }
      expect(examined(deep.Plan)).toBeLessThan(2000);
      expect(buffers(deep.Plan)).toBeLessThan(buffers(shallow.Plan) * 4 + 500);
      expect(deep['Execution Time']).toBeLessThan(shallow['Execution Time'] * 10 + 250);
      const startedAt = performance.now();
      const [next] = await scheduler.fetch({ groupConcurrency: 1 });
      const admissionMilliseconds = performance.now() - startedAt;
      expect(admissionMilliseconds).toBeLessThan(1000);
      if (!next) throw new Error('runnable workspace was not admitted');
      expect((next.data as { workspaceId: string }).workspaceId).toBe(a);
      expect(await count()).toBe(before + 20000);
      console.info('inbound blocked-subject plan', {
        buffers: buffers(deep.Plan),
        rows: examined(deep.Plan),
        milliseconds: deep['Execution Time'],
        admissionMilliseconds,
      });
    } finally {
      await worker.stop();
      await t.close();
    }
  });
});
