import { writeFileSync } from 'node:fs';
import type { CommunityEvent } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

it.skipIf(databaseUrl() === null)(
  'batches community event metadata writes and replays',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    try {
      for (const state of ['healthy', 'unseen'] as const) {
        const ws = await seedWorkspace(t.system);
        const { connection, run } = await db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx, 'generic');
          const run = await seedIngestRun(tx, connection);
          return { connection, run };
        });
        const events: CommunityEvent[] = Array.from({ length: 501 }, (_, n) => ({
          externalId: `event-${n}`,
          threadRef: `event:${n}`,
          title: `Event ${n}`,
          startsAt: '2026-10-14T12:00:00Z',
          endsAt: null,
          timezone: 'UTC',
          venue: 'online',
          platform: 'fixture',
          url: null,
          status: 'scheduled',
        }));
        if (state === 'healthy') {
          await db.tenant(ws, (tx) =>
            ingest(tx, {
              connectionId: connection,
              ingestRunId: run,
              fragments: [],
              activities: [],
              events: events.map((e) => ({
                ...e,
                externalId: `baseline:${e.externalId}`,
                threadRef: `baseline:${e.threadRef}`,
              })),
            }),
          );
          await t.superuser.query('analyze');
        }
        for (const mode of ['insert', 'replay'] as const) {
          measured.statements.length = 0;
          const start = performance.now();
          await db.tenant(ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            await ingest(tx, {
              connectionId: connection,
              ingestRunId: run,
              fragments: [],
              activities: [],
              events: [
                ...events,
                {
                  ...(events[0] as CommunityEvent),
                  title: 'Last page reading',
                  cancellationKnown: false,
                },
              ],
            });
          });
          const elapsed = performance.now() - start;
          const writes = measured.statements.filter((s) =>
            s.text.startsWith('insert into "community_events"'),
          );
          report.push({
            state,
            mode,
            elapsed,
            writes: writes.length,
            statements: measured.statements.length,
          });
          expect(writes).toHaveLength(2);
        }
        expect(await db.tenant(ws, (tx) => tx.select().from(schema.communityEvents))).toHaveLength(
          state === 'healthy' ? 1002 : 501,
        );
        if (state === 'healthy') await t.superuser.query('analyze');
      }
    } finally {
      writeFileSync(
        '/tmp/commonfolk-community-events-write-final.json',
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  60_000,
);

it.skipIf(databaseUrl() === null)(
  'folds repeated cancellation readings like sequential upserts',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const base: CommunityEvent = {
          externalId: 'event',
          threadRef: 'thread',
          title: 'Initial',
          startsAt: '2026-10-14T12:00:00Z',
          endsAt: null,
          timezone: 'UTC',
          venue: 'online',
          platform: null,
          url: null,
          status: 'scheduled',
        };
        const variants = [
          { status: 'scheduled' },
          { status: 'cancelled' },
          { status: 'scheduled', cancellationKnown: false },
          { status: 'cancelled', cancellationKnown: false },
        ] as const;
        const sequences = [1, 2, 3].flatMap((length) => {
          let rows: (typeof variants)[number][][] = [[]];
          for (let n = 0; n < length; n++)
            rows = rows.flatMap((row) => variants.map((v) => [...row, v]));
          return rows;
        });
        const seed: CommunityEvent[] = [];
        const page: CommunityEvent[] = [];
        const expected = new Map<string, { status: string; title: string; threadRef: string }>();
        for (const initial of [null, 'scheduled', 'cancelled'] as const) {
          for (const [n, sequence] of sequences.entries()) {
            const id = `${initial}:${n}`;
            if (initial !== null) seed.push({ ...base, externalId: id, status: initial });
            let status: CommunityEvent['status'] = initial ?? 'scheduled';
            for (const [step, reading] of sequence.entries()) {
              const event = {
                ...base,
                ...reading,
                externalId: id,
                title: `Reading ${step}`,
                threadRef: `thread:${id}:${step}`,
              };
              page.push(event);
              if (
                !(
                  event.cancellationKnown === false &&
                  event.status === 'scheduled' &&
                  status === 'cancelled'
                )
              )
                status = event.status;
              expected.set(id, { status, title: event.title, threadRef: event.threadRef });
            }
          }
        }
        const input = { connectionId, ingestRunId, fragments: [], activities: [] };
        await ingest(tx, { ...input, events: seed });
        await ingest(tx, { ...input, events: page });
        const rows = await tx.select().from(schema.communityEvents);
        expect(rows).toHaveLength(expected.size);
        for (const row of rows)
          expect({ status: row.status, title: row.title, threadRef: row.threadRef }).toEqual(
            expected.get(row.externalId),
          );
        // A later page whose listing cannot report cancellation keeps all prior
        // decisions, including an explicit restoration to scheduled above.
        await ingest(tx, {
          ...input,
          events: rows.map((row) => ({
            ...base,
            externalId: row.externalId,
            cancellationKnown: false,
          })),
        });
        const replayed = await tx.select().from(schema.communityEvents);
        for (const row of replayed) expect(row.status).toBe(expected.get(row.externalId)?.status);
      });
    } finally {
      await t.close();
    }
  },
);
