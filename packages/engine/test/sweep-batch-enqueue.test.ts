import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorker, type JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import { migrationJobs } from '../src/migration/jobs.js';
import { segmentJobs, segmentRuntime } from '../src/segment-jobs.js';

it.skipIf(databaseUrl() === null)(
  'batches actual segment, enrichment and migration sweep pages without changing eligibility or failure acknowledgement',
  async () => {
    const t = await freshDatabase();
    const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    const reports: unknown[] = [];
    const now = new Date(Date.now() + 3_600_000);
    now.setUTCMinutes(35);
    const excluded = new Set<string>();
    const workspaces: string[] = [];
    try {
      for (let n = 0; n < 2; n++) {
        const ws = await seedWorkspace(t.system);
        workspaces.push(ws);
        await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const r = await seedIngestRun(tx, c);
          await tx.execute(
            sql`insert into segments(name,definition) select 'Segment '||g,'{"filter":{"field":"contact.last_seen","op":"within_last","value":{"days":7}}}'::jsonb from generate_series(1,120)g`,
          );
          const hiddenSegments = await tx.execute<{
            id: string;
          }>(sql`insert into segments(name,definition,evaluated_at,deleted_at)
            values ('fresh','{"filter":{"field":"contact.last_seen","op":"within_last","value":{"days":7}}}'::jsonb,now(),null),
            ('deleted','{"filter":{"field":"contact.last_seen","op":"within_last","value":{"days":7}}}'::jsonb,null,now()) returning id`);
          for (const row of hiddenSegments.rows) excluded.add(row.id);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,300)`,
          );
          await tx.execute(sql`insert into enrichment_requests(member_id) select id from members`);
          const hiddenMembers = await tx.execute<{ id: string }>(
            sql`insert into members(id) values(gen_random_uuid()),(gen_random_uuid()) returning id`,
          );
          for (const [index, row] of hiddenMembers.rows.entries()) {
            excluded.add(row.id);
            await tx.execute(
              sql`insert into enrichment_requests(member_id,pending,next_attempt_at) values(${row.id}::uuid,${index === 0},${new Date(now.getTime() + 86400000).toISOString()}::timestamptz)`,
            );
          }
          await tx.execute(
            sql`insert into migration_runs(connection_id,ingest_run_id,source_workspace) select ${c}::uuid,${r}::uuid,'fixture' from generate_series(1,60)`,
          );
          const hiddenRuns = await tx.execute<{
            id: string;
          }>(sql`insert into migration_runs(connection_id,ingest_run_id,source_workspace,status,next_attempt_at,lease_until)
            values (${c}::uuid,${r}::uuid,'fixture','cancelled',now(),null),
            (${c}::uuid,${r}::uuid,'fixture','pending',${new Date(now.getTime() + 86400000).toISOString()}::timestamptz,null),
            (${c}::uuid,${r}::uuid,'fixture','running',now(),${new Date(now.getTime() + 86400000).toISOString()}::timestamptz) returning id`);
          for (const row of hiddenRuns.rows) excluded.add(row.id);
        });
      }
      const segments = segmentJobs(segmentRuntime(t.db));
      const enrichment = enrichmentJobs();
      const migration = migrationJobs('https://fixture.example');
      await worker.start();
      for (const [sweep, child, size] of [
        [segments.sweep, segments.refresh, 200],
        [enrichment.sweep, enrichment.process, 500],
        [migration.sweep, migration.process, 100],
      ] as const) {
        await worker.boss.createQueue(child.name, child.queue);
        await worker.boss.getQueue(child.name);
        const ctx: JobContext = {
          db: t.db,
          jobId: randomUUID(),
          jobName: sweep.name,
          now: () => now,
          log: () => {},
          enqueue: worker.enqueue,
          ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
        };
        const insertion = vi.spyOn(worker.boss, 'insert');
        const spy = vi.spyOn(worker.boss.getDb(), 'executeSql');
        for (const phase of ['new', 'replay']) {
          spy.mockClear();
          insertion.mockClear();
          const start = performance.now();
          await sweep.run({}, ctx);
          reports.push({
            sweep: sweep.name,
            phase,
            ms: performance.now() - start,
            statements: spy.mock.calls.length,
          });
          expect(insertion).toHaveBeenCalledTimes(1);
          expect(insertion.mock.calls[0]?.[1]).toHaveLength(size);
          if (phase === 'replay') expect(spy.mock.calls).toHaveLength(1);
          const queued = (
            await t.pool.query(
              'select data,singleton_key,group_id,retry_limit,retry_delay,retry_backoff,expire_seconds from pgboss.job where name=$1',
              [child.name],
            )
          ).rows;
          expect(queued).toHaveLength(size);
          expect(new Set(queued.map((row) => row.data.workspaceId)).size).toBe(2);
          for (const row of queued) {
            const id = row.data.segmentId ?? row.data.memberId ?? row.data.id;
            expect(excluded.has(id)).toBe(false);
            expect(row.singleton_key).toBe(id);
            expect(row.group_id).toBe(
              child.name === 'enrich.member'
                ? 'enrichment'
                : child.name === 'migration.page'
                  ? 'migration'
                  : null,
            );
            expect(row.retry_limit).toBe(3);
            expect(row.retry_delay).toBe(child.name === 'segment.refresh' ? 30 : 5);
            expect(row.retry_backoff).toBe(true);
            if (child.name !== 'segment.refresh')
              expect(row.expire_seconds).toBe(child.name === 'enrich.member' ? 120 : 180);
          }
        }
        spy.mockRestore();
        insertion.mockRestore();
        const queuedIds = async () =>
          (
            await t.pool.query<{ id: string }>(
              "select id from pgboss.job where name=$1 and state='created'",
              [child.name],
            )
          ).rows.map((row) => row.id);
        for (const committed of [false, true]) {
          await worker.boss.cancel(child.name, await queuedIds());
          const insert = worker.boss.insert.bind(worker.boss);
          const failure = vi
            .spyOn(worker.boss, 'insert')
            .mockImplementationOnce(async (...args) => {
              if (committed) await insert(...args);
              throw new Error('sweep enqueue response unavailable');
            });
          const log = vi.fn();
          const enqueue = vi.fn(worker.enqueue);
          await expect(sweep.run({}, { ...ctx, log, enqueue })).rejects.toThrow(
            'sweep enqueue response unavailable',
          );
          expect(failure).toHaveBeenCalledTimes(1);
          expect(enqueue).not.toHaveBeenCalled();
          expect(log).not.toHaveBeenCalled();
          expect(await queuedIds()).toHaveLength(committed ? size : 0);
          failure.mockRestore();
          await sweep.run({}, ctx);
          expect(await queuedIds()).toHaveLength(size);
        }
      }
      for (const workspaceId of workspaces) {
        const state = await t.db.tenant(
          workspaceId,
          async (tx) =>
            (
              await tx.execute(sql`select
          (select count(*)::int from enrichment_requests where pending and last_status is null) enrichment,
          (select count(*)::int from migration_runs where status='pending' and lease_token is null) migrations,
          (select count(*)::int from segments where evaluated_at is null and deleted_at is null) segments`)
            ).rows[0],
        );
        expect(state).toEqual({ enrichment: 301, migrations: 61, segments: 120 });
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-sweep-enqueue-final.json'),
        JSON.stringify(reports, null, 2),
      );
      vi.restoreAllMocks();
      await worker.stop();
      await t.close();
    }
  },
  60000,
);
