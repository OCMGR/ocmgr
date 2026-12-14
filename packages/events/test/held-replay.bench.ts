// Manual held-replay throughput count: scripts/held-replay/README.md. Not in CI.
import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { and, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import type { DestinationView } from '../src/destinations.js';
import { setDestinationHeld } from '../src/held.js';
import { eventsJobs } from '../src/jobs.js';
import { recordEvents } from '../src/log.js';
import type { EventsClient, PublishInput } from '../src/outpost.js';
import { seedDeliveryWorkspace } from './workspace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it.skipIf(databaseUrl() === null)(
  'delivers a held backlog after a destination is re-enabled with deliver',
  async () => {
    const n = Number(process.env.HELD_BENCH_EVENTS ?? 2000);
    const stmtDelay = Number(process.env.HELD_BENCH_STMT_DELAY_MS ?? 1);
    const httpDelay = Number(process.env.HELD_BENCH_HTTP_MS ?? 25);
    const historyDelay = Number(process.env.HELD_BENCH_HISTORY_MS ?? 60);
    const t = await freshDatabase();
    let statements = 0;
    // The held job's own pool: every query (including BEGIN/COMMIT and tenant
    // setup) waits stmtDelay first, modelling the app-to-database round trip.
    const pool = new pg.Pool({ connectionString: t.url, max: 10 });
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
    const heldDb = createDb(pool);
    try {
      const ws = await seedDeliveryWorkspace(t);
      const now = new Date();
      let d: DestinationView = {
        id: 'one',
        type: 'webhook',
        topics: ['member.merged'],
        disabledAt: null,
        createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
        target: 'https://example.test',
        config: {},
        recentFailures: 0,
        lastAttemptStatus: null,
      };
      const received = new Map<string, number>();
      let http = 0;
      const call = async (ms: number) => {
        http++;
        await sleep(ms);
      };
      // Models the Outpost client: destination() is a get plus a recent-attempt
      // read; a publish refreshes the destination list when asked to.
      const client = {
        destination: async () => {
          await call(httpDelay);
          await call(historyDelay);
          return d;
        },
        setDestinationFence: async () => call(httpDelay),
        setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
          await call(httpDelay);
          d = { ...d, disabledAt: enabled ? null : new Date().toISOString() };
          return d;
        },
        attempts: async () => {
          await call(historyDelay);
          return { attempts: [] };
        },
        publishCurrent: async (
          _ws: string,
          read: () => Promise<PublishInput | null>,
          options?: { freshDestinations?: boolean },
        ) => {
          if (options?.freshDestinations) await call(httpDelay);
          const input = await read();
          if (!input) return null;
          await call(httpDelay);
          const duplicate = received.has(input.id);
          received.set(input.id, (received.get(input.id) ?? 0) + 1);
          return { duplicate, destinationIds: ['one'] };
        },
        publish: async () => {
          throw new Error('unexpected');
        },
      } as unknown as EventsClient;
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      await setDestinationHeld(run, client, ws, 'one', false, { type: 'system' });
      for (let i = 0; i < n; i += 500)
        await t.db.tenant(ws, (tx) =>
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
      await setDestinationHeld(run, client, ws, 'one', true, { type: 'system' }, 'deliver');
      const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
      if (!hold) throw new Error('No hold');
      http = 0;
      statements = 0;

      const jobs = eventsJobs({ client: () => client });
      let next: { startAfter: number } | null = null;
      let jobsRun = 0;
      const ctx = (): JobContext => ({
        db: heldDb,
        jobId: randomUUID(),
        jobName: 'events.held',
        now: () => new Date(),
        log: () => {},
        enqueue: async (_job, _payload, options?: { startAfter?: number }) => {
          next = { startAfter: options?.startAfter ?? 0 };
          return randomUUID();
        },
      });
      const published = async () =>
        (
          await run((tx) =>
            tx
              .select({ n: sql<number>`count(*)::int` })
              .from(schema.destinationHeldDeliveries)
              .where(
                and(
                  eq(schema.destinationHeldDeliveries.holdId, hold.id),
                  eq(schema.destinationHeldDeliveries.state, 'published'),
                ),
              ),
          )
        )[0]?.n ?? 0;
      const started = performance.now();
      for (;;) {
        next = null;
        jobsRun++;
        await jobs.held.run({ workspaceId: ws, holdId: hold.id }, ctx());
        if (!next || jobsRun > 10_000) break;
        // pg-boss starts the follow-up no earlier than startAfter seconds.
        await sleep((next as { startAfter: number }).startAfter * 1000);
      }
      const elapsed = (performance.now() - started) / 1000;
      expect(await published()).toBe(n);
      expect(received.size).toBe(n);
      expect([...received.values()].every((c) => c === 1)).toBe(true);
      console.log(
        'HELDBENCH',
        JSON.stringify({
          events: n,
          stmt_delay_ms: stmtDelay,
          http_ms: httpDelay,
          history_ms: historyDelay,
          jobs: jobsRun,
          elapsed_seconds: Number(elapsed.toFixed(2)),
          events_per_second: Number((n / elapsed).toFixed(1)),
          http_calls_per_event: Number((http / n).toFixed(2)),
          statements_per_event: Number((statements / n).toFixed(2)),
        }),
      );
    } finally {
      await pool.end();
      await t.close();
    }
  },
  3_600_000,
);
