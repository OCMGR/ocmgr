/** Opt-in tenant-role comparison: bounded current-graph filtering versus per-event reads.
 * Every sample rolls back. Writes $TMPDIR/ocmgr-sink-filter-{tag,segment}.json. */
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
import * as configuration from '../src/sinks/configuration.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';
import { SINK_SWEEP_LOCK_CLASS, type SinkFilter } from '../src/sinks/shared.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'filtered sink sweep performance',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it.each(['tag', 'segment'] as const)(
      'measures %s filter for500 selected upserts',
      async (kind) => {
        const ws = await seedWorkspace(t.system);
        const people = Array.from({ length: 500 }, () => ({ id: randomUUID() }));
        let filter: SinkFilter = {};
        await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx);
          await tx.insert(schema.members).values(people);
          if (kind === 'tag') {
            const [tag] = await tx.insert(schema.tags).values({ name: 'Champion' }).returning();
            if (!tag) throw Error('missing tag');
            await tx
              .insert(schema.memberTags)
              .values(people.map((p) => ({ memberId: p.id, tagId: tag.id })));
            filter = { filter: { field: 'contact.tags', op: 'any_of', value: ['Champion'] } };
          } else {
            const [segment] = await tx
              .insert(schema.segments)
              .values({ name: 'Selected' })
              .returning();
            if (!segment) throw Error('missing segment');
            await tx
              .insert(schema.segmentMemberships)
              .values(
                people.map((p) => ({ memberId: p.id, segmentId: segment.id, kind: 'explicit' })),
              );
            filter = { segmentId: segment.id };
          }
          await tx.insert(schema.sinks).values({
            name: 'bench',
            kind: 'crm',
            mapping: 'hubspot',
            connectionId,
            enabled: true,
            topics: ['member.updated'],
            createdAt: new Date('2020-01-01'),
            filter,
          });
          await tx
            .insert(schema.outboundEvents)
            .values(people.map((p) => ({ topic: 'member.updated', payload: { member_id: p.id } })));
        });
        await t.superuser.query(
          'analyze members; analyze member_tags; analyze segment_memberships; analyze outbound_events',
        );
        const measure = measurePool(t.pool),
          db = createDb(measure.pool);
        const results: { mode: string; ms: number; statements: number; filterReads: number }[] = [];
        const rollback = new Error('rollback diagnostic');
        for (let n = 0; n < 6; n++) {
          const mode = n % 2 === 0 ? 'production' : 'per-event-filter';
          measure.statements.length = 0;
          const start = performance.now();
          await expect(
            db.tenant(ws, async (tx) => {
              if (mode === 'production') {
                expect((await sweepSinkEvents(tx)).map((p) => p.memberId).sort()).toEqual(
                  people.map((p) => p.id).sort(),
                );
              } else {
                const [sink] = await tx.select().from(schema.sinks).orderBy(schema.sinks.id);
                if (!sink) throw Error('missing sink');
                await tx.execute(
                  sql`select pg_catalog.pg_try_advisory_xact_lock(${SINK_SWEEP_LOCK_CLASS},pg_catalog.hashtext(${sink.id}))`,
                );
                const events = await tx.execute<{ id: string; payload: { member_id: string } }>(sql`
                select e.id,e.payload from outbound_events e where e.topic in ('member.updated','member.redacted')
                  and (e.created_at>=${sink.createdAt.toISOString()}::timestamptz or e.topic='member.redacted')
                  and not exists(select 1 from sink_event_receipts r where r.sink_id=${sink.id}::uuid and r.event_id=e.id)
                order by e.created_at,e.id limit 500
              `);
                const selected: (typeof schema.sinkDeliveries.$inferInsert)[] = [];
                for (const event of events.rows) {
                  if (await configuration.sinkSelects(tx, filter, event.payload.member_id))
                    selected.push({
                      sinkId: sink.id,
                      eventId: event.id,
                      memberId: event.payload.member_id,
                      action: 'upsert',
                    });
                }
                expect(selected.map((p) => p.memberId).sort()).toEqual(
                  people.map((p) => p.id).sort(),
                );
                await tx
                  .insert(schema.sinkDeliveries)
                  .values(selected)
                  .onConflictDoNothing({
                    target: [schema.sinkDeliveries.sinkId, schema.sinkDeliveries.eventId],
                  })
                  .returning({
                    id: schema.sinkDeliveries.id,
                    sinkId: schema.sinkDeliveries.sinkId,
                    eventId: schema.sinkDeliveries.eventId,
                  });
                await tx
                  .insert(schema.sinkEventReceipts)
                  .values(events.rows.map((event) => ({ sinkId: sink.id, eventId: event.id })))
                  .onConflictDoNothing();
              }
              throw rollback;
            }),
          ).rejects.toBe(rollback);
          results.push({
            mode,
            ms: performance.now() - start,
            statements: measure.statements.length,
            filterReads: measure.statements.filter((s) => s.text.includes('select 1 as ok')).length,
          });
        }
        writeFileSync(join(tmpdir(), `ocmgr-sink-filter-${kind}.json`), JSON.stringify(results));
      },
    );
  },
);
