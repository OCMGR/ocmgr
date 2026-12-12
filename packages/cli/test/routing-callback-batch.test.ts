import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as engine from '@ocmgr/engine';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { buildWorker, createRelabelRouter } from '../src/worker.js';

it.skipIf(databaseUrl() === null)(
  'batches actual CLI routing callbacks and preserves selection, acknowledgement and failures',
  async () => {
    const t = await freshDatabase();
    let pipeline: Parameters<typeof engine.pipelineJobs>[0];
    let backfill: Parameters<typeof engine.backfillPageJob>[0];
    const realPipeline = engine.pipelineJobs;
    const realBackfill = engine.backfillPageJob;
    vi.spyOn(engine, 'pipelineJobs').mockImplementation((runtime) => {
      pipeline = runtime;
      return realPipeline(runtime);
    });
    vi.spyOn(engine, 'backfillPageJob').mockImplementation((runtime) => {
      backfill = runtime;
      return realBackfill(runtime);
    });
    const h = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
    const reports: unknown[] = [];
    try {
      await h.worker.start();
      for (const mode of ['worker-tone', 'worker-relabel', 'router-tone', 'router-relabel']) {
        const ws = await seedWorkspace(t.system);
        const ids = await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          const slack = await seedConnection(tx, 'slack');
          await tx.execute(sql`with m as(insert into members(id) select gen_random_uuid() from generate_series(1,502) returning id)
          insert into identities(connection_id,source_kind,external_id,member_id) select ${conn}::uuid,'github',id::text,id from m`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select ${conn}::uuid,id::text,id,'comment',now() from identities`);
          await tx.execute(sql`insert into routing_rules(name,source_kind,filter,destination_connection_id,destination_channel_id)
          values('tone','github','{"tone":{"sentiment":["negative"]}}'::jsonb,${slack}::uuid,'C123')`);
          await tx.execute(sql`insert into deliveries(posted_connection_id,rule_id,activity_id,status,channel_id,slack_ts,posted_at)
          select ${slack}::uuid,r.id,a.id,'sent','C123',a.id::text,now() from routing_rules r cross join activity_events a`);
          const rows = (
            await tx.execute<{ member_id: string; activity_id: string }>(
              sql`select i.member_id,a.id activity_id from identities i join activity_events a on a.identity_id=i.id order by i.member_id`,
            )
          ).rows;
          await tx.execute(
            sql`update deliveries set posted_at=now()-interval '60 days' where activity_id=${rows[500]?.activity_id}::uuid`,
          );
          await tx.execute(
            sql`update deliveries set status='pending' where activity_id=${rows[501]?.activity_id}::uuid`,
          );
          return rows;
        });
        const ctx: JobContext = {
          db: t.db,
          jobId: randomUUID(),
          jobName: 'test',
          now: () => new Date(),
          log: () => {},
          enqueue: h.worker.enqueue,
          ...(h.worker.enqueueBatch ? { enqueueBatch: h.worker.enqueueBatch } : {}),
        };
        let clock = Date.now();
        const warnings: string[] = [];
        let opens = 0;
        const router = createRelabelRouter({
          now: () => clock,
          warn: (message) => warnings.push(message),
          db: t.db,
          connectionString: t.url,
          buildWorker: () => {
            opens++;
            return h;
          },
          env: {},
        });
        const activity = ids.slice(0, 500).map((r) => r.activity_id);
        const members = ids.map((r) => r.member_id);
        const run = async (warm = false) => {
          const events = warm ? activity.slice(0, 1) : activity;
          const targets = warm
            ? members.slice(0, 1)
            : [...members, members[0] as string, 'not-a-uuid'];
          if (mode === 'worker-tone') await backfill?.onToneEvents?.(ctx, ws, events);
          if (mode === 'worker-relabel')
            await t.db.tenant(
              ws,
              (tx) => pipeline?.relabel?.(tx, ctx, ws, targets) ?? Promise.resolve(),
            );
          if (mode === 'router-tone') await router.toneWritten(ws, events);
          if (mode === 'router-relabel') await router.membersChanged(ws, targets);
        };
        await router.membersChanged(
          ws,
          ids.slice(500).map((r) => r.member_id),
        );
        await router.toneWritten(ws, []);
        expect(opens).toBe(0);
        await run(true);
        expect(opens).toBe(mode.startsWith('router') ? 1 : 0);
        const native = vi.spyOn(h.worker.boss.getDb(), 'executeSql');
        for (const phase of ['initial', 'replay']) {
          native.mockClear();
          const start = performance.now();
          await run();
          const ms = performance.now() - start;
          const writes = native.mock.calls.filter(
            ([q]) => q.includes('INSERT INTO') && q.includes('.job'),
          ).length;
          expect(writes).toBe(1);
          const rows = await t.pool.query<{ n: number }>(
            `select count(*)::int n from pgboss.job where data->>'workspaceId'=$1`,
            [ws],
          );
          expect(rows.rows[0]?.n).toBe(500);
          if (mode.startsWith('router'))
            expect(router.enqueued).toBe(phase === 'initial' ? 501 : 1001);
          reports.push({ mode, phase, ms, writes, enqueued: router.enqueued });
        }
        if (mode === 'worker-relabel') {
          // Ordinary matcher clusters are capped at eight account units; retain
          // a representative small callback beside the larger supplied-array case.
          const { enqueueBatch: _batch, ...serialContext } = ctx;
          for (const [kind, context] of [
            ['serial', serialContext],
            ['batch', ctx],
          ] as const) {
            native.mockClear();
            const start = performance.now();
            await t.db.tenant(
              ws,
              (tx) =>
                pipeline?.relabel?.(tx, context, ws, members.slice(0, 8)) ?? Promise.resolve(),
            );
            const writes = native.mock.calls.filter(
              ([q]) => q.includes('INSERT INTO') && q.includes('.job'),
            ).length;
            expect(writes).toBe(kind === 'serial' ? 8 : 1);
            reports.push({
              mode: 'worker-relabel-small',
              kind,
              count: 8,
              ms: performance.now() - start,
              writes,
            });
          }
        }
        const queue = mode.endsWith('tone') ? 'route.evaluate' : 'route.relabel';
        const active = async () =>
          (
            await t.pool.query<{
              id: string;
              data: Record<string, unknown>;
              singleton_key: string;
            }>(
              `select id,data,singleton_key from pgboss.job where data->>'workspaceId'=$1 and state='created'`,
              [ws],
            )
          ).rows;
        for (const row of await active()) {
          expect(row.singleton_key).toBe(
            mode.endsWith('tone') ? `tone:${row.data.activityId}` : row.data.memberId,
          );
          if (mode.endsWith('tone')) expect(row.data.toneWritten).toBe(true);
        }
        for (const committed of [false, true]) {
          await h.worker.boss.cancel(
            queue,
            (await active()).map((r) => r.id),
          );
          const before = router.enqueued;
          const realInsert = h.worker.boss.insert.bind(h.worker.boss);
          const error = new Error('routing batch response unavailable');
          const failure = vi
            .spyOn(h.worker.boss, 'insert')
            .mockImplementationOnce(async (...args) => {
              if (committed) await realInsert(...args);
              throw error;
            });
          if (mode.startsWith('router')) {
            await run();
            expect(router.enqueued).toBe(before);
            expect(warnings.at(-1)).toContain(error.message);
            await run(); // Router pause neither retries nor acknowledges uncertain work.
          } else await expect(run()).rejects.toBe(error);
          expect(failure).toHaveBeenCalledTimes(1);
          expect(await active()).toHaveLength(committed ? 500 : 0);
          failure.mockRestore();
          clock += 5000;
          await run();
          expect(await active()).toHaveLength(500);
          if (mode.startsWith('router')) expect(router.enqueued).toBe(before + 500);
        }
        if (mode === 'router-tone') {
          const more = Array.from({ length: 501 }, () => randomUUID());
          const before = router.enqueued;
          const failure = vi
            .spyOn(h.worker.boss, 'send')
            .mockRejectedValueOnce(new Error('tail unavailable'));
          await router.toneWritten(ws, more);
          expect(router.enqueued).toBe(before + 500); // First chunk was acknowledged.
          expect(await active()).toHaveLength(1000);
          failure.mockRestore();
          clock += 5000;
          await router.toneWritten(ws, more);
          expect(router.enqueued).toBe(before + 1001); // Retry counts coalesced attempts too.
          expect(await active()).toHaveLength(1001);
          const duplicateBefore = router.enqueued;
          const sends = vi.spyOn(h.worker.boss, 'send');
          await router.toneWritten(ws, [activity[0] as string, activity[0] as string]);
          expect(sends).toHaveBeenCalledTimes(2);
          expect(router.enqueued).toBe(duplicateBefore + 2);
          sends.mockRestore();
          await t.db.tenant(ws, (tx) => tx.execute(sql`update routing_rules set enabled=false`));
          await router.toneWritten(ws, [randomUUID()]);
          expect(router.enqueued).toBe(duplicateBefore + 2);
        }
        native.mockRestore();
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-cli-callback-final.json'),
        JSON.stringify(reports, null, 2),
      );
      vi.restoreAllMocks();
      await h.worker.stop();
      await t.close();
    }
  },
  120000,
);
