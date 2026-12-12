import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { defineJob, type JobDefinition } from '../src/define.js';
import { createWorker, releaseParked } from '../src/runner.js';

describe.skipIf(databaseUrl() === null)('indexed parked match release', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('releases legacy parked keys and coalesces an old/new pending pair', async () => {
    const job = defineJob({
      name: 'test.parked.upgrade',
      schema: z.object({ workspaceId: z.uuid(), identityId: z.uuid(), parked: z.boolean() }),
      queue: { policy: 'short' },
      sendOptions: (p) => ({ singletonKey: `${p.workspaceId}:${p.identityId}` }),
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [job] as unknown as JobDefinition<never>[],
    });
    await worker.start();
    const ws = crypto.randomUUID();
    const other = crypto.randomUUID();
    try {
      const legacy = { workspaceId: ws, identityId: crypto.randomUUID(), parked: true };
      const duplicate = { ...legacy, identityId: crypto.randomUUID() };
      const foreign = { ...legacy, workspaceId: other, identityId: crypto.randomUUID() };
      const opts = { startAfter: new Date(Date.now() + 3600_000) };
      const old = await worker.boss.send(job.name, legacy, {
        ...opts,
        singletonKey: legacy.identityId,
      });
      const oldDuplicate = await worker.boss.send(job.name, duplicate, {
        ...opts,
        singletonKey: duplicate.identityId,
      });
      const foreignId = await worker.boss.send(job.name, foreign, {
        ...opts,
        singletonKey: foreign.identityId,
      });
      const modern = await worker.enqueue<z.infer<typeof job.schema>>(job, duplicate, opts);
      expect(await releaseParked(worker.boss, 'pgboss', job.name, ws, 0)).toBe(2);
      const { rows } = await t.superuser.query(
        `select id, state, completed_on, start_after <= now() as runnable from pgboss.job where name = $1`,
        [job.name],
      );
      expect(rows.find((r) => r.id === old)).toMatchObject({ state: 'created', runnable: true });
      expect(rows.find((r) => r.id === modern)).toMatchObject({ state: 'created', runnable: true });
      expect(rows.find((r) => r.id === oldDuplicate)).toMatchObject({
        state: 'cancelled',
        completed_on: expect.any(Date),
      });
      expect(rows.find((r) => r.id === foreignId)).toMatchObject({
        state: 'created',
        runnable: false,
      });
      expect(await releaseParked(worker.boss, 'pgboss', job.name, ws, 0)).toBe(0);
    } finally {
      await worker.stop();
    }
  });

  it('uses the short-queue singleton index and releases only the requested workspace', async () => {
    const job = defineJob({
      name: 'test.parked',
      schema: z.object({ workspaceId: z.uuid() }),
      queue: { policy: 'short' },
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [job] as unknown as JobDefinition<never>[],
    });
    await worker.start();
    const ws = '10000000-0000-4000-8000-000000000000';
    const other = '20000000-0000-4000-8000-000000000000';
    try {
      // Retained history and another workspace's parked jobs must stay outside
      // the index range even when the target is a small slice of this queue.
      await t.superuser.query(
        `insert into pgboss.job
        (name, policy, state, singleton_key, start_after, data)
        select $1, 'short', case when n <= 20000 then 'completed'::pgboss.job_state else 'created'::pgboss.job_state end,
          $2 || ':' || gen_random_uuid(), now() + interval '1 hour',
          jsonb_build_object('workspaceId', $2::text, 'parked', true)
        from generate_series(1, 22000) n`,
        [job.name, other],
      );
      await t.superuser.query(
        `insert into pgboss.job
        (name, policy, singleton_key, start_after, data)
        select $1, 'short', $2 || ':' || gen_random_uuid(), now() + interval '1 hour',
          jsonb_build_object('workspaceId', $2::text, 'parked', n <= 5001)
        from generate_series(1, 5002) n`,
        [job.name, ws],
      );
      await t.superuser.query('analyze pgboss.job');
      const db = worker.boss.getDb();
      const execute = db.executeSql.bind(db);
      const plans: string[] = [];
      const spy = vi.spyOn(db, 'executeSql').mockImplementation(async (query, values) => {
        if (
          query.includes('count(*)::int as n') ||
          query.includes('with parked as') ||
          query.includes('with legacy as')
        ) {
          const plan = await execute(`explain ${query}`, values);
          plans.push(plan.rows.map((r: { 'QUERY PLAN': string }) => r['QUERY PLAN']).join('\n'));
        }
        return execute(query, values);
      });
      try {
        expect(await releaseParked(worker.boss, 'pgboss', job.name, ws, 1)).toBe(5001);
      } finally {
        spy.mockRestore();
      }
      expect(plans.length).toBeGreaterThanOrEqual(3); // count + two release pages
      for (const plan of plans) {
        expect(plan).toMatch(/Index.*(?:job_i1|_i1)/);
        expect(plan).not.toMatch(/Seq Scan/);
        expect(plan).toContain('COALESCE(singleton_key');
      }
      const { rows } = await t.superuser.query(
        `select data->>'workspaceId' as ws, count(*)::int as n
        from pgboss.job where name = $1 and state = 'created' and start_after > now() + interval '10 seconds'
        group by 1`,
        [job.name],
      );
      expect(rows.sort((a, b) => a.ws.localeCompare(b.ws))).toEqual([
        { ws, n: 1 },
        { ws: other, n: 2000 },
      ]);
      expect(await releaseParked(worker.boss, 'pgboss', job.name, ws, 1)).toBe(0);
    } finally {
      await worker.stop();
    }
  });
});
