// Manual held-replay throughput count: scripts/held-replay/README.md. Not in CI.
import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import type { DestinationView } from '../src/destinations.js';
import { destinationWithHeld, HELD_MS, heldTopics, setDestinationHeld } from '../src/held.js';
import { eventsJobs } from '../src/jobs.js';
import { recordEvents } from '../src/log.js';
import type { EventsClient, PublishInput } from '../src/outpost.js';
import {
  analyzeHeld,
  bulkHeldEvents,
  HeldStatements,
  heldCountIndex,
  heldCountPlan,
} from './held-bench-helpers.js';
import { seedDeliveryWorkspace } from './workspace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it.skipIf(databaseUrl() === null)(
  'delivers a held backlog after a destination is re-enabled with deliver',
  async () => {
    const n = Number(process.env.HELD_BENCH_EVENTS ?? 2000);
    const prior = Number(process.env.HELD_BENCH_PRIOR ?? 0);
    const explain = process.env.HELD_BENCH_EXPLAIN === '1';
    const countOnly = process.env.HELD_BENCH_COUNT_ONLY === '1';
    const noise = countOnly ? Number(process.env.HELD_BENCH_NOISE ?? 0) : 0;
    const spreadHours = countOnly ? Number(process.env.HELD_BENCH_SPREAD_HOURS ?? 0) : 0;
    const attempted = countOnly ? Number(process.env.HELD_BENCH_ATTEMPTED ?? 0) : 0;
    const receiptState = countOnly
      ? (process.env.HELD_BENCH_RECEIPT_STATE ?? 'published')
      : 'published';
    const cover = process.env.HELD_BENCH_COVER !== '0';
    const vacuum = process.env.HELD_BENCH_VACUUM === '1';
    if (countOnly) {
      for (const [name, value] of Object.entries({ prior, noise, attempted }))
        if (!Number.isSafeInteger(value) || value < 0)
          throw new Error(`HELD_BENCH_${name.toUpperCase()} must be a nonnegative integer`);
      if (attempted > prior) throw new Error('HELD_BENCH_ATTEMPTED must be <= HELD_BENCH_PRIOR');
      if (prior + noise > 2_147_483_647)
        throw new Error('prior + noise must fit a PostgreSQL integer');
      if (!Number.isFinite(spreadHours) || spreadHours < 0 || spreadHours >= 72)
        throw new Error('HELD_BENCH_SPREAD_HOURS must be >= 0 and < 72');
      for (const name of ['HELD_BENCH_COVER', 'HELD_BENCH_VACUUM'])
        if (process.env[name] !== undefined && !['0', '1'].includes(process.env[name] as string))
          throw new Error(`${name} must be 0 or 1`);
    }
    if (receiptState !== 'published' && receiptState !== 'cancelled')
      throw new Error('HELD_BENCH_RECEIPT_STATE must be published or cancelled');
    const capture = new HeldStatements();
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
        const finish = capture.start(args);
        if (typeof args.at(-1) === 'function') {
          const callback = args.at(-1) as (...values: unknown[]) => unknown;
          args[args.length - 1] = (...values: unknown[]) => {
            finish();
            return callback(...values);
          };
          if (stmtDelay === 0) return query(...args);
          setTimeout(() => query(...args), stmtDelay);
          return;
        }
        const send = async () => {
          try {
            return await query(...args);
          } finally {
            finish();
          }
        };
        return stmtDelay === 0 ? send() : sleep(stmtDelay).then(send);
      }) as typeof client.query;
    });
    const heldDb = createDb(pool);
    const benchmark = async () => {
      const ws = await seedDeliveryWorkspace(t);
      const now = new Date();
      let d: DestinationView = {
        id: 'one',
        type: 'webhook',
        topics: ['member.merged'],
        disabledAt: null,
        createdAt: new Date(now.getTime() - Math.max(24, spreadHours) * 3_600_000).toISOString(),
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
      const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
      if (!hold) throw new Error('No hold');
      if (prior + noise > 0)
        await bulkHeldEvents(t, ws, prior, 200, hold, {
          noise,
          spreadHours,
          receiptState,
          attempted,
        });
      if (countOnly) {
        // The default measures the migrated schema. Explicit 0 also works after
        // migration 0358: swap back to the predecessor in this disposable DB.
        if (process.env.HELD_BENCH_COVER !== undefined) await heldCountIndex(t, cover);
        await analyzeHeld(t, vacuum);
        const [saved] = await run((tx) =>
          tx.select().from(schema.destinationHolds).where(eq(schema.destinationHolds.id, hold.id)),
        );
        if (!saved) throw new Error('No saved count window');
        const dialect = new PgDialect();
        let countQuery: SQL | undefined;
        const countedAt = new Date();
        const ms: number[] = [];
        const counts: number[] = [];
        for (let i = 0; i < 3; i++) {
          const started = performance.now();
          const view = await destinationWithHeld(
            (fn) =>
              run((tx) =>
                fn(
                  new Proxy(tx, {
                    get(target, prop) {
                      if (prop === 'execute')
                        return (query: SQL) => {
                          if (dialect.sqlToQuery(query).sql.includes('attempted as materialized'))
                            countQuery = query;
                          return target.execute(query);
                        };
                      const value = Reflect.get(target, prop, target);
                      return typeof value === 'function' ? value.bind(target) : value;
                    },
                  }),
                ),
              ),
            d,
            countedAt,
          );
          ms.push(Number((performance.now() - started).toFixed(2)));
          counts.push(view.held?.count ?? -1);
        }
        console.log(
          'HELDCOUNT',
          JSON.stringify({
            prior,
            noise,
            attempted,
            receiptState,
            cover,
            vacuum,
            spreadHours,
            counts,
            ms,
          }),
        );
        expect(counts).toEqual(Array(3).fill(prior - attempted));
        if (!countQuery) throw new Error('Held count statement was not captured');
        // The original count, on the same migrated schema and data. Keep its
        // per-event anti-join and volatile bound intact for comparison.
        const oldQuery = sql`
          select count(*)::integer as count, min(e.created_at)::text as "oldestAt"
          from outbound_events e where e.created_at >= ${saved.since}
            and e.created_at >= ${new Date(countedAt.getTime() - HELD_MS)}
            and e.created_at < greatest(${countedAt}::timestamptz, clock_timestamp())
            and ${hold.topics.includes('*') ? sql`true` : sql`e.topic = any(${sql.param(heldTopics(hold.topics))}::text[])`}
            and not exists (select 1 from destination_held_deliveries h
              where h.event_id = e.id and h.destination_id = ${d.id} and h.state = 'attempted')
        `;
        for (const [name, query] of [
          ['new', countQuery],
          ['old', oldQuery],
        ] as const) {
          const plan = await run(async (tx) => {
            // Diagnostics may exceed the app's 30s timeout; the three timed
            // calls above retain that timeout. Print the new plan first.
            await tx.execute(sql`set local statement_timeout = '10min'`);
            return tx.execute<{ 'QUERY PLAN': string }>(sql`explain (analyze, buffers) ${query}`);
          });
          const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
          console.log(
            'HELDCOUNTEXPLAIN',
            JSON.stringify({ name, ...dialect.sqlToQuery(query) }),
            '\n',
            text,
          );
          console.log('HELDCOUNTPLAN', JSON.stringify({ name, ...heldCountPlan(text) }));
        }
        return;
      }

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
      await analyzeHeld(t);
      await setDestinationHeld(run, client, ws, 'one', true, { type: 'system' }, 'deliver');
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
      expect(await published()).toBe(prior + n);
      expect(capture.pages.length).toBeGreaterThan(0);
      expect(received.size).toBe(n);
      expect([...received.values()].every((c) => c === 1)).toBe(true);
      console.log(
        'HELDBENCH',
        JSON.stringify({
          events: n,
          prior,
          pages: capture.pages.length,
          ms_per_page: {
            mean: Number(
              (capture.pages.reduce((a, b) => a + b, 0) / capture.pages.length).toFixed(2),
            ),
            p95: Number(
              [...capture.pages]
                .sort((a, b) => a - b)
                [Math.ceil(capture.pages.length * 0.95) - 1]?.toFixed(2),
            ),
          },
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
      if (explain) {
        await analyzeHeld(t);
        await capture.explain(run);
      }
    };
    let failure: { error: unknown } | undefined;
    try {
      await benchmark();
    } catch (error) {
      failure = { error };
      console.error('HELDBENCH_ERROR', error);
    }
    const cleanupErrors: unknown[] = [];
    for (const close of [() => pool.end(), () => t.close()]) {
      try {
        await close();
      } catch (error) {
        cleanupErrors.push(error);
        console.error('HELDBENCH_CLEANUP_ERROR', error);
      }
    }
    // A close failure must not replace the query/assertion that failed first.
    if (failure) throw failure.error;
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Held bench cleanup failed');
  },
  3_600_000,
);
