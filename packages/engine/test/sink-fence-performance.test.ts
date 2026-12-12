/**
 * How long a sink delivery's claim waits on the workspace graph fence while a
 * backfill is ingesting and matching.
 *
 * `deliverSink` takes `lock_workspace` in its claim transaction (and again to
 * record the outcome) so that erasure and organisation dissolution see every
 * committed attempt before they decide what to clean up downstream. Ingest
 * pages and `match.identity` hold the same fence, so CRM and warehouse
 * deliveries queue behind them. This suite reports, rather than bounds, what
 * the fence costs a delivery, as structured output for comparison.
 *
 * Shape, after the shipped worker: ingest pages one at a time (a backfill
 * walking a source), `match.identity` for every account a page created with
 * two workers (its `localConcurrency`), and sink deliveries with four
 * (`sync.deliver`'s `localConcurrency`) against a stub vendor that answers in
 * `VENDOR_MS`, all on one ten-connection pool (`OCMGR_DB_POOL_SIZE`'s
 * default).
 *
 * Four phases: one delivery worker alone (the fence's own round trip), four
 * alone (deliveries fence each other), four under the backfill, and then
 * `CONTROL_PAGES` more of the backfill with no deliveries at all. Reported
 * per phase: claim latency (asking to deliver until the vendor call starts),
 * the claim's wait on `lock_workspace` and the record's, and the fraction of
 * claims whose fence wait exceeded `WAITED_MS`. Written to
 * `docs/spike/sink-fence-performance.json` (gitignored), which `pnpm ci:local
 * performance` leaves in the checkout so two months' measurements can be
 * diffed, and logged as one `sink-fence-performance` line.
 * Only completion is asserted.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActivityEvent, Connector, IdentityFragment } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { ingest } from '../src/ingest.js';
import { matchIdentities } from '../src/match.js';
import { createSink, deliverSink, type SinkRuntime } from '../src/sinks.js';

/** "A few thousand pages' worth" of a backfill. */
const PAGES = 2000;
/** The backfill again, alone, for what deliveries cost it in turn. */
const CONTROL_PAGES = 200;
const IDENTITIES_PER_PAGE = 5;
const ACTIVITIES_PER_PAGE = 5;
const MATCH_WORKERS = 2;
const DELIVERY_WORKERS = 4;
const POOL_SIZE = 10;
/** A fast CRM answer; the claim is measured before it, so this only paces the queue. */
const VENDOR_MS = 50;
/** A `lock_workspace` slower than this waited on another holder of the fence. */
const WAITED_MS = 5;
const SOLO_DELIVERIES = 50;
const BASELINE_DELIVERIES = 200;
const DELIVERIES = 20_000;
/**
 * Inside the checkout, where `pnpm ci:local performance` leaves it for the
 * next comparison; a `$TMPDIR` copy does not survive.
 */
const REPORT_PATH = fileURLToPath(
  new URL('../../../docs/spike/sink-fence-performance.json', import.meta.url),
);

interface DeliveryTrace {
  started: number;
  invokedAt?: number;
  /** Each `lock_workspace` this delivery ran, in order: claim, then record. */
  locks: number[];
}

interface Sample {
  claimMs: number;
  claimFenceMs: number;
  recordFenceMs: number | null;
  totalMs: number;
  status: string;
}

const trace = new AsyncLocalStorage<DeliveryTrace>();

/** Times every `lock_workspace` a traced delivery runs; everything else passes through. */
function tracedPool(pool: pg.Pool): pg.Pool {
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            const current = trace.getStore();
            const config = args[0] as string | { text?: string };
            const text = typeof config === 'string' ? config : (config?.text ?? '');
            if (current === undefined || !text.includes('lock_workspace('))
              return value.apply(t, args);
            const start = performance.now();
            try {
              return await value.apply(t, args);
            } finally {
              current.locks.push(performance.now() - start);
            }
          };
        }
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return bind(pool);
}

function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Math.round((sorted[at] as number) * 100) / 100;
}

function summarise(samples: readonly Sample[], wallMs: number) {
  const claims = samples.map((s) => s.claimMs);
  const fence = samples.map((s) => s.claimFenceMs);
  const record = samples.flatMap((s) => (s.recordFenceMs === null ? [] : [s.recordFenceMs]));
  const waited = fence.filter((ms) => ms > WAITED_MS).length;
  return {
    deliveries: samples.length,
    sent: samples.filter((s) => s.status === 'sent').length,
    wallMs: Math.round(wallMs),
    perSecond: wallMs > 0 ? Math.round((samples.length / wallMs) * 1000 * 10) / 10 : null,
    claimMs: { p50: quantile(claims, 0.5), p95: quantile(claims, 0.95), max: quantile(claims, 1) },
    claimFenceWaitMs: {
      p50: quantile(fence, 0.5),
      p95: quantile(fence, 0.95),
      max: quantile(fence, 1),
    },
    recordFenceWaitMs: {
      p50: quantile(record, 0.5),
      p95: quantile(record, 0.95),
      max: quantile(record, 1),
    },
    claimsThatWaited: waited,
    waitedFraction:
      samples.length === 0 ? null : Math.round((waited / samples.length) * 1000) / 1000,
  };
}

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'sink delivery claims under a running backfill',
  () => {
    let t: TestDatabase;
    let pool: pg.Pool;
    beforeAll(async () => {
      vi.stubEnv('OCMGR_MASTER_KEYS', `fence:${randomBytes(32).toString('base64')}`);
      t = await freshDatabase();
      pool = new pg.Pool({ connectionString: t.url, max: POOL_SIZE });
    });
    afterAll(async () => {
      await pool?.end();
      await t?.close();
      vi.unstubAllEnvs();
    });

    it('reports claim latency and fence waits with and without the backfill', async () => {
      const ws = await seedWorkspace(t.system);
      const db = createDb(tracedPool(pool));

      // A verified, enabled warehouse sink with one pending upsert per member.
      const connector = createPieceConnector(pieceMapping('snowflake'), {}) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:snowflake',
            config: { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH' },
          },
          connector,
        ),
      );
      const sink = await t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'Fence bench', mapping: 'snowflake', connectionId: connection.id }),
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id)),
      );
      const queue: string[] = [];
      for (let made = 0; made < DELIVERIES; made += 1000) {
        const ids = await t.db.tenant(ws, async (tx) => {
          const members = await tx
            .insert(schema.members)
            .values(Array.from({ length: 1000 }, () => ({})))
            .returning({ id: schema.members.id });
          const rows = await tx
            .insert(schema.sinkDeliveries)
            .values(
              members.map((m) => ({
                sinkId: sink.id,
                eventId: randomUUID(),
                memberId: m.id,
                action: 'upsert' as const,
              })),
            )
            .returning({ id: schema.sinkDeliveries.id });
          return rows.map((r) => r.id);
        });
        queue.push(...ids);
      }

      const runtime: SinkRuntime = {
        connectorFor: () => connector,
        invoke: async () => {
          const current = trace.getStore();
          if (current !== undefined && current.invokedAt === undefined)
            current.invokedAt = performance.now();
          await new Promise((resolve) => setTimeout(resolve, VENDOR_MS));
          return { ok: true as const, result: { status: 200, body: {} }, store: {} };
        },
      };
      const deliverOne = async (id: string): Promise<Sample> => {
        const current: DeliveryTrace = { started: performance.now(), locks: [] };
        const outcome = await trace.run(current, () => deliverSink(db, ws, id, runtime));
        const ended = performance.now();
        return {
          claimMs: (current.invokedAt ?? ended) - current.started,
          claimFenceMs: current.locks[0] ?? 0,
          recordFenceMs: current.locks[1] ?? null,
          totalMs: ended - current.started,
          status: outcome.status,
        };
      };
      /** `workers` workers draining `queue` until it is empty, `limit` or `stop()`. */
      const deliver = async (limit: number, stop: () => boolean, workers = DELIVERY_WORKERS) => {
        const samples: Sample[] = [];
        let taken = 0;
        const started = performance.now();
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (!stop() && taken < limit) {
              const id = queue.shift();
              if (id === undefined) return;
              taken += 1;
              samples.push(await deliverOne(id));
            }
          }),
        );
        return { samples, wallMs: performance.now() - started };
      };

      // 1. One delivery at a time, nothing else running: the fence's own cost.
      const solo = await deliver(SOLO_DELIVERIES, () => false, 1);
      // 2. Four workers and nothing else: deliveries fence each other.
      const baseline = await deliver(BASELINE_DELIVERIES, () => false);

      const source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      const runId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, source));
      const observedAt = new Date().toISOString();
      /** Ingest `pages` pages from `first`, serially, and match what they create. */
      const backfill = async (first: number, pages: number) => {
        const toMatch: string[] = [];
        let ingesting = true;
        let matched = 0;
        const started = performance.now();
        let ingestMs = 0;
        const ingesting$ = (async () => {
          try {
            for (let page = first; page < first + pages; page += 1) {
              const fragments: IdentityFragment[] = [];
              const activities: ActivityEvent[] = [];
              for (let n = 0; n < IDENTITIES_PER_PAGE; n += 1) {
                const i = page * IDENTITIES_PER_PAGE + n;
                const base = {
                  source: 'slack' as const,
                  connectionId: source,
                  externalId: `U${i}`,
                  observedAt,
                  ingestRunId: runId,
                  verified: false,
                };
                fragments.push(
                  // A name shared every 400 accounts gives `match` a neighbourhood to score.
                  { ...base, field: 'name', value: `Person ${i % 400}` },
                  { ...base, field: 'handle', value: `person${i}` },
                  { ...base, field: 'email', value: `person${i}@example.org`, verified: true },
                );
              }
              for (let n = 0; n < ACTIVITIES_PER_PAGE; n += 1) {
                activities.push({
                  source: 'slack',
                  connectionId: source,
                  externalId: `msg:C1:${page * ACTIVITIES_PER_PAGE + n}.0`,
                  identityExternalId: `U${page * IDENTITIES_PER_PAGE + (n % IDENTITIES_PER_PAGE)}`,
                  type: 'message',
                  occurredAt: observedAt,
                  payload: { channel: 'C1' },
                });
              }
              const result = await db.tenant(ws, (tx) =>
                ingest(tx, { connectionId: source, ingestRunId: runId, fragments, activities }),
              );
              toMatch.push(...result.createdIdentityIds);
            }
          } finally {
            ingesting = false;
            ingestMs = performance.now() - started;
          }
        })();
        const matching = Promise.all(
          Array.from({ length: MATCH_WORKERS }, async () => {
            while (ingesting || toMatch.length > 0) {
              const id = toMatch.shift();
              if (id === undefined) {
                await new Promise((resolve) => setTimeout(resolve, 5));
                continue;
              }
              await db.tenant(ws, (tx) => matchIdentities(tx, [id]));
              matched += 1;
            }
          }),
        );
        await Promise.all([ingesting$, matching]);
        const wallMs = performance.now() - started;
        return {
          pages,
          identitiesMatched: matched,
          ingestMs: Math.round(ingestMs),
          wallMs: Math.round(wallMs),
          ingestMsPerPage: Math.round((ingestMs / pages) * 10) / 10,
          wallMsPerMatchedIdentity: matched === 0 ? null : Math.round((wallMs / matched) * 10) / 10,
        };
      };

      // 3. Four workers while a backfill ingests and matches.
      let loadRunning = true;
      const loaded = deliver(Number.POSITIVE_INFINITY, () => !loadRunning);
      const load = await backfill(0, PAGES);
      loadRunning = false;
      const underBackfill = await loaded;
      // 4. The control: the same backfill shape with no deliveries, on the
      //    graph the loaded phase left behind, so the reverse cost is visible.
      const control = await backfill(PAGES, CONTROL_PAGES);

      const version = (await pool.query<{ server_version: string }>('show server_version')).rows[0]
        ?.server_version;
      const report = {
        issue: 'sink-fence-performance',
        measuredAt: new Date().toISOString(),
        postgres: version ?? null,
        shape: {
          pages: PAGES,
          identitiesPerPage: IDENTITIES_PER_PAGE,
          activitiesPerPage: ACTIVITIES_PER_PAGE,
          matchWorkers: MATCH_WORKERS,
          deliveryWorkers: DELIVERY_WORKERS,
          poolSize: POOL_SIZE,
          vendorMs: VENDOR_MS,
          waitedMs: WAITED_MS,
        },
        load,
        backfillWithoutDeliveries: control,
        solo: summarise(solo.samples, solo.wallMs),
        baseline: summarise(baseline.samples, baseline.wallMs),
        underBackfill: summarise(underBackfill.samples, underBackfill.wallMs),
        deliveriesLeftUnqueued: queue.length,
      };
      mkdirSync(dirname(REPORT_PATH), { recursive: true });
      writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`sink-fence-performance ${JSON.stringify(report)}`);

      // A measurement, not a bound: the run completed and every number exists.
      expect(load.identitiesMatched).toBe(PAGES * IDENTITIES_PER_PAGE);
      expect(control.identitiesMatched).toBe(CONTROL_PAGES * IDENTITIES_PER_PAGE);
      for (const phase of [report.solo, report.baseline, report.underBackfill]) {
        expect(phase.deliveries).toBeGreaterThan(0);
        expect(phase.sent).toBe(phase.deliveries);
        expect(phase.claimMs.p50).not.toBeNull();
        expect(phase.claimMs.p95).not.toBeNull();
        expect(phase.waitedFraction).not.toBeNull();
      }
    }, 3_600_000);
  },
);
