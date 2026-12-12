/** Opt-in real tenant-role sweep benchmark. All sample transactions roll back. */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { enqueueSinkDeliveries, sweepSinkEvents } from '../src/sinks/selection.js';
import { SINK_SWEEP_LOCK_CLASS } from '../src/sinks/shared.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'selected sink sweep performance',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it('compares actual batching with the sequential sweep for 500 selected upserts', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx.insert(schema.sinks).values({
          name: 'bench',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          topics: ['member.updated'],
          createdAt: new Date('2020-01-01'),
        });
        const members = Array.from({ length: 500 }, () => ({ id: randomUUID() }));
        await tx.insert(schema.members).values(members);
        await tx
          .insert(schema.outboundEvents)
          .values(members.map((m) => ({ topic: 'member.updated', payload: { member_id: m.id } })));
      });
      const measure = measurePool(t.pool),
        db = createDb(measure.pool);
      const results: { mode: string; ms: number; statements: number; deliveryInserts: number }[] =
        [];
      const rollback = new Error('rollback diagnostic');
      for (let n = 0; n < 6; n++) {
        const mode = n % 2 === 0 ? 'production' : 'sequential';
        measure.statements.length = 0;
        const start = performance.now();
        await expect(
          db.tenant(ws, async (tx) => {
            if (mode === 'production') expect(await sweepSinkEvents(tx)).toHaveLength(500);
            else {
              const [sink] = await tx.select().from(schema.sinks).orderBy(schema.sinks.id);
              if (!sink) throw Error('missing sink');
              await tx.execute(
                sql`select pg_catalog.pg_try_advisory_xact_lock(${SINK_SWEEP_LOCK_CLASS},pg_catalog.hashtext(${sink.id}))`,
              );
              const events = await tx.execute<{ id: string; payload: { member_id: string } }>(
                sql`select e.id,e.topic,e.payload from outbound_events e where e.topic in ('member.updated','member.redacted') and (e.created_at>=${sink.createdAt.toISOString()}::timestamptz or e.topic='member.redacted') and not exists (select 1 from sink_event_receipts r where r.sink_id=${sink.id}::uuid and r.event_id=e.id) order by e.created_at,e.id limit 500`,
              );
              let inserted = 0;
              for (const event of events.rows)
                inserted += (
                  await enqueueSinkDeliveries(
                    tx,
                    { eventId: event.id, topic: 'member.updated', payload: event.payload },
                    sink,
                  )
                ).length;
              expect(inserted).toBe(500);
              await tx
                .insert(schema.sinkEventReceipts)
                .values(events.rows.map((e) => ({ sinkId: sink.id, eventId: e.id })))
                .onConflictDoNothing();
            }
            throw rollback;
          }),
        ).rejects.toBe(rollback);
        results.push({
          mode,
          ms: performance.now() - start,
          statements: measure.statements.length,
          deliveryInserts: measure.statements.filter((s) =>
            s.text.startsWith('insert into "sink_deliveries"'),
          ).length,
        });
      }
      writeFileSync(join(tmpdir(), 'ocmgr-sink-sweep-performance.json'), JSON.stringify(results));
      expect(
        results.filter((r) => r.mode === 'production').every((r) => r.deliveryInserts === 1),
      ).toBe(true);
      expect(
        results.filter((r) => r.mode === 'sequential').every((r) => r.deliveryInserts === 500),
      ).toBe(true);
    });
  },
);
