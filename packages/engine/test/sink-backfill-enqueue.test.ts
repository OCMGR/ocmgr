import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { createWorker, enqueueBatch, type JobContext, type JobDefinition } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import type { SinkRuntime } from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';

it.skipIf(databaseUrl() === null)(
  'enqueues a real 500-member backfill page before its continuation with native delivery groups',
  async () => {
    const t = await freshDatabase();
    const jobs = sinkJobs({ connectorFor: () => undefined } as unknown as SinkRuntime);
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [jobs.deliver, jobs.backfillPage] as JobDefinition<never>[],
    });
    try {
      const ws = await seedWorkspace(t.system);
      const sinkId = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1,501)`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs) select id,'{"name":"Member"}'::jsonb from members`,
        );
        const [sink] = await tx
          .insert(schema.sinks)
          .values({
            name: 'page enqueue',
            kind: 'crm',
            mapping: 'hubspot',
            connectionId,
            enabled: true,
            verifiedAt: new Date(),
            topics: ['member.updated'],
            createdAt: new Date('2020-01-01'),
          })
          .returning();
        if (!sink) throw new Error('missing sink');
        return sink.id;
      });
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      const enqueue = vi.fn(worker.enqueue);
      const ctx: JobContext = {
        db: t.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'test',
        jobName: jobs.backfillPage.name,
        enqueue,
        ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
      };
      await jobs.backfillPage.run({ workspaceId: ws, sinkId, pageSize: 500 }, ctx);
      expect(insertion).toHaveBeenCalledTimes(1);
      expect(insertion.mock.calls[0]?.[1]).toHaveLength(500);
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue.mock.calls[0]?.[0].name).toBe('sync.backfill_page');
      const queued = (
        await t.pool.query(`select data,singleton_key,group_id,retry_limit,retry_delay,
      retry_delay_max,expire_seconds from pgboss.job where name='sync.deliver'`)
      ).rows;
      expect(queued).toHaveLength(500);
      for (const row of queued) {
        expect(row.singleton_key).toBe(row.data.deliveryId);
        expect(row.group_id).toBe(`${sinkId}:${row.data.subjectId}`);
        expect(row).toMatchObject({
          retry_limit: 6,
          retry_delay: 60,
          retry_delay_max: 3600,
          expire_seconds: 180,
        });
      }
      expect(
        (
          await t.pool.query(`select count(*)::int n from pgboss.job
      where name='sync.backfill_page' and created_on >=
        (select max(created_on) from pgboss.job where name='sync.deliver')`)
        ).rows[0]?.n,
      ).toBe(1);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'batches a 500-event sink sweep and 200 due retries while retaining leases and backoff',
  async () => {
    const t = await freshDatabase();
    const jobs = sinkJobs({ connectorFor: () => undefined } as unknown as SinkRuntime);
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [jobs.deliver, jobs.backfillPage, jobs.sweep, jobs.retry] as JobDefinition<never>[],
    });
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1,500)`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs) select id,'{"name":"Member"}'::jsonb from members`,
        );
        await tx.insert(schema.sinks).values({
          name: 'sweep enqueue',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          verifiedAt: new Date(),
          topics: ['member.updated'],
          createdAt: new Date('2020-01-01'),
        });
        await tx.execute(
          sql`insert into outbound_events(topic,payload) select 'member.updated',jsonb_build_object('member_id',id) from members`,
        );
      });
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      const ctx: JobContext = {
        db: t.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'test',
        jobName: jobs.sweep.name,
        enqueue: worker.enqueue,
        ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
      };
      await jobs.sweep.run({ workspaceId: ws }, ctx);
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
      ]);
      const queued = (await t.pool.query("select id from pgboss.job where name='sync.deliver'"))
        .rows;
      expect(queued).toHaveLength(500);
      await worker.boss.deleteJob(
        jobs.deliver.name,
        queued.map((row) => row.id),
      );
      const held = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`update sink_deliveries set created_at=now()-interval '1 minute'`);
        const ids = (
          await tx.execute<{ id: string }>(sql`select id from sink_deliveries order by id limit 10`)
        ).rows.map((row) => row.id);
        await tx.execute(
          sql`update sink_deliveries set leased_until=now()+interval '1 hour' where id=${ids[0]}::uuid`,
        );
        await tx.execute(
          sql`update sink_deliveries set next_attempt_at=now()+interval '1 hour' where id=${ids[1]}::uuid`,
        );
        return ids.slice(0, 2);
      });
      insertion.mockClear();
      await jobs.retry.run({ workspaceId: ws }, ctx);
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 200],
      ]);
      const retries = (await t.pool.query("select data from pgboss.job where name='sync.deliver'"))
        .rows;
      expect(retries).toHaveLength(200);
      expect(retries.every((row) => !held.includes(row.data.deliveryId))).toBe(true);
      insertion.mockClear();
      // A repeat selects the same due rows but coalesces every queued singleton.
      await jobs.retry.run({ workspaceId: ws }, ctx);
      expect(insertion.mock.calls[0]?.[1]).toHaveLength(200);
      expect(
        (await t.pool.query("select count(*)::int n from pgboss.job where name='sync.deliver'"))
          .rows[0]?.n,
      ).toBe(200);
      insertion.mockRestore();
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'fetches batched sink deliveries in caller order despite reversed singleton lock order',
  async () => {
    const t = await freshDatabase();
    const jobs = sinkJobs({ connectorFor: () => undefined } as unknown as SinkRuntime);
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [jobs.deliver] as JobDefinition<never>[],
    });
    try {
      await worker.start();
      const shared = { workspaceId: randomUUID(), sinkId: randomUUID(), memberId: randomUUID() };
      const values = Array.from({ length: 32 }, (_, index) => ({
        ...shared,
        deliveryId: `00000000-0000-4000-8000-${(32 - index).toString(16).padStart(12, '0')}`,
      }));
      const ids = await enqueueBatch(worker, jobs.deliver, values);
      const fetched = [];
      for (let index = 0; index < values.length; index++) {
        const batch = await worker.boss.fetch(jobs.deliver.name, {
          batchSize: 1,
          groupConcurrency: jobs.deliver.work?.groupConcurrency ?? 1,
        });
        expect(batch).toHaveLength(1);
        const next = batch[0];
        if (!next) throw new Error('missing delivery');
        fetched.push(next.data);
        await worker.boss.complete(jobs.deliver.name, next.id);
      }
      expect(fetched).toEqual(values);
      expect(ids).toEqual([...ids].sort());
      expect(await worker.boss.fetch(jobs.deliver.name)).toEqual([]);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);
