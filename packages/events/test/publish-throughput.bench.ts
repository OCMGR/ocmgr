// Manual publish throughput count: scripts/publish-throughput/README.md. Not in CI.
import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { isNull, sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { eventsJobs } from '../src/jobs.js';
import { recordEvents } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { seedDeliveryWorkspace } from './workspace.js';

it.skipIf(databaseUrl() === null)(
  'publishes a backlog through two drain lanes with database delays',
  async () => {
    const n = Number(process.env.PUB_BENCH_EVENTS ?? 2000);
    const txDelay = Number(process.env.PUB_BENCH_TX_DELAY_MS ?? 100);
    const stmtDelay = Number(process.env.PUB_BENCH_STMT_DELAY_MS ?? 0);
    const httpDelay = Number(process.env.PUB_BENCH_HTTP_MS ?? 25);
    if (!Number.isSafeInteger(n) || n < 1)
      throw new Error('PUB_BENCH_EVENTS must be a positive integer');
    if (
      ![txDelay, stmtDelay, httpDelay].every(
        (ms) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647,
      )
    )
      throw new Error('Benchmark delays must be nonnegative integers within the Node timer range');
    const t = await freshDatabase();
    let statements = 0;
    // A dedicated drain pool keeps fixture writes and the left() assertions out
    // of both the delay and the count. Wrapping each physical client's query
    // also captures BEGIN/COMMIT/ROLLBACK and tenant role/GUC setup statements.
    const pool = new pg.Pool({ connectionString: t.url, max: 4 });
    pool.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        statements++;
        if (stmtDelay === 0) return query(...args);
        if (typeof args.at(-1) === 'function') {
          setTimeout(() => query(...args), stmtDelay);
          return;
        }
        return new Promise((resolve) => setTimeout(resolve, stmtDelay)).then(() => query(...args));
      }) as typeof client.query;
    });
    const drainDb = createDb(pool);
    try {
      const ws = await seedDeliveryWorkspace(t);
      const expected = new Set<string>();
      for (let i = 0; i < n; i += 500) {
        const recorded = await t.db.tenant(ws, (tx) =>
          recordEvents(
            tx,
            Array.from({ length: Math.min(500, n - i) }, () => ({
              topic: 'member.merged',
              data: {
                member_id: randomUUID(),
                merged_member_ids: [randomUUID()],
                method: 'review',
              },
            })),
          ),
        );
        for (const event of recorded) expected.add(event.id);
      }
      const received = new Set<string>();
      let transactions = 0;
      let published = 0;
      const db = {
        ...drainDb,
        tenant: (async (w: string, fn: never) => {
          transactions++;
          await new Promise((r) => setTimeout(r, txDelay));
          return drainDb.tenant(w, fn);
        }) as typeof t.db.tenant,
      };
      const publish: EventsClient['publish'] = async ({ id }) => {
        await new Promise((r) => setTimeout(r, httpDelay));
        published++;
        received.add(id);
        return undefined;
      };
      const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
      const ctx = (): JobContext => ({
        db,
        jobId: randomUUID(),
        jobName: 'events.publish_drain',
        now: () => new Date(),
        log: () => {},
        enqueue: async () => randomUUID(),
      });
      const left = async () =>
        (
          await t.db.tenant(ws, (tx) =>
            tx
              .select({ n: sql<number>`count(*)::int` })
              .from(schema.outboundPublications)
              .where(isNull(schema.outboundPublications.publishedAt)),
          )
        )[0]?.n ?? 0;
      const started = performance.now();
      let passes = 0;
      while ((await left()) > 0 && passes < 200) {
        passes++;
        await Promise.all(
          [0, 1].map((lane) =>
            jobs.publishDrain.run({ workspaceId: ws, lane: lane as 0 | 1 }, ctx()),
          ),
        );
      }
      const elapsed = (performance.now() - started) / 1000;
      expect(await left()).toBe(0);
      expect(published).toBe(n);
      expect(received).toEqual(expected);
      console.log(
        'PUBBENCH',
        JSON.stringify({
          events: n,
          tx_delay_ms: txDelay,
          stmt_delay_ms: stmtDelay,
          http_ms: httpDelay,
          published,
          passes,
          elapsed_seconds: elapsed,
          events_per_second: n / elapsed,
          transactions_per_event: transactions / n,
          statements_per_event: statements / n,
        }),
      );
    } finally {
      await pool.end();
      await t.close();
    }
  },
  900_000,
);
