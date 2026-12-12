import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { installRegistry } from '@ocmgr/telemetry';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { installPiece } from '../../pieces/host/src/install.js';
import { createConnection } from '../src/connections.js';
import { createSink, type SinkRuntime } from '../src/sinks.js';
import { type SyncDeliverPayload, sinkJobs } from '../src/sinks-jobs.js';

const counts = vi.hoisted(() => ({
  measuring: false,
  starts: 0,
  cpu: [] as number[],
  piecesDir: '',
  outcomes: {} as Record<string, number>,
  beforeInvoke: undefined as (() => Promise<void>) | undefined,
}));
// Preserve production admission deadlines, capacity and cancellation. Only the
// disposable target's TLS and install location differ; no runtime.invoke seam.
vi.mock('../../pieces/host/src/invoke.js', async (original) => {
  const actual = await original<typeof import('../../pieces/host/src/invoke.js')>();
  return {
    ...actual,
    invokePiece: async (options: Parameters<typeof actual.invokePiece>[0]) => {
      await counts.beforeInvoke?.();
      const auth = options.invocation.auth as { props: Record<string, unknown> };
      const result = await actual.invokePiece({
        ...options,
        piecesDir: counts.piecesDir,
        invocation: {
          ...options.invocation,
          auth: { props: { ...auth.props, enable_ssl: false } },
        },
      });
      const outcome = result.ok ? 'ok' : result.error;
      counts.outcomes[outcome] = (counts.outcomes[outcome] ?? 0) + 1;
      return result;
    },
  };
});
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const { measuredPieceSpawn } = await import('../../../scripts/sink-throughput/process-counts.js');
  return {
    ...actual,
    spawn: measuredPieceSpawn(actual.spawn, counts),
  };
});

it('counts real piece starts and child CPU for identical member upserts', async () => {
  const count = Number(process.env.SINK_BENCH_ROWS ?? 100);
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000)
    throw new Error('SINK_BENCH_ROWS must be 1..10000');
  const fault = process.env.SINK_BENCH_FAILURE;
  if (fault && !['constraint', 'timeout-once'].includes(fault))
    throw new Error('SINK_BENCH_FAILURE must be constraint or timeout-once');
  const failure = !!fault;
  // Simulated cost of a busy database: added to every tenant transaction the
  // delivery opens, as checkout and lock waits were on the large-tier cell.
  const txDelay = Number(process.env.SINK_BENCH_TX_DELAY_MS ?? 0);
  if (!Number.isSafeInteger(txDelay) || txDelay < 0 || txDelay > 5_000)
    throw new Error('SINK_BENCH_TX_DELAY_MS must be 0..5000');
  const piecesOnly = process.env.SINK_BENCH_PIECES_ONLY === '1';
  const delay = Number(process.env.SINK_BENCH_DELAY_MS ?? 0);
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 20_000)
    throw new Error('SINK_BENCH_DELAY_MS must be 0..20000');
  let clockOffset = 0;
  const now = () => new Date(Date.now() + clockOffset);
  vi.stubEnv('OCMGR_MASTER_KEYS', `bench:${randomBytes(32).toString('base64')}`);
  vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'allow');
  const fences = { shared: 0, exclusive: 0 };
  const stopMetrics = installRegistry({
    record: (name, _value, labels) => {
      // Hold is emitted once on transaction completion, only on successful
      // acquisition. Wait also includes failed attempts and would overcount.
      if (
        counts.measuring &&
        name === 'datum.db.fence.hold.duration' &&
        labels?.fence === 'graph'
      ) {
        if (labels.mode === 'shared' || labels.mode === 'exclusive') fences[labels.mode]++;
      }
    },
    observe: () => () => {},
  });
  const t = await freshDatabase();
  try {
    const target = new URL(t.url);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
      throw new Error('Benchmark requires disposable local Postgres');
    const mapping = pieceMapping('postgres');
    const sinkMapping = sinkMappingById('postgres');
    const piecesDir = resolve(process.env.SINK_BENCH_PIECES_DIR ?? 'local/sink-bench-pieces');
    await installPiece(piecesDir, mapping);
    counts.piecesDir = piecesDir;
    const columns = [...new Set([...sinkMapping.fields.map((f) => f.to), 'version', 'redacted'])];
    for (const column of columns)
      if (!/^[a-z][a-z0-9_]*$/.test(column)) throw new Error('Unexpected column');
    await t.pool.query(
      `CREATE TABLE bench_members (${columns
        .map(
          (column) =>
            `"${column}" ${column === 'redacted' ? 'boolean' : 'text'}${column === 'member_id' ? ' PRIMARY KEY' : ''}`,
        )
        .join(',')})`,
    );
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(mapping, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: {
            host: target.hostname,
            port: target.port,
            database: target.pathname.slice(1),
            table: 'bench_members',
          },
          credentials: {
            user: decodeURIComponent(target.username),
            password: decodeURIComponent(target.password),
          },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'bench', mapping: 'postgres', connectionId: connection.id }),
    );
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const rows = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await tx
        .insert(schema.members)
        .values(Array.from({ length: count }, (_, i) => ({ id: id(i + 1) })));
      return tx
        .insert(schema.sinkDeliveries)
        .values(
          Array.from({ length: count }, (_, i) => ({
            sinkId: sink.id,
            memberId: id(i + 1),
            eventId: id(count + i + 1),
            action: 'upsert' as const,
          })),
        )
        .returning();
    });
    const badIds =
      fault === 'constraint'
        ? new Set(rows.filter((_, i) => i % 100 === 0).map((r) => r.memberId))
        : new Set<string>();
    if (fault === 'constraint')
      await t.pool.query(
        `ALTER TABLE bench_members ADD CHECK (mod(right(member_id, 12)::bigint - 1, 100) <> 0)`,
      );
    if (delay || fault === 'timeout-once') {
      if (fault === 'timeout-once') await t.pool.query('CREATE SEQUENCE bench_calls');
      // Statement-level delay consumes the actual piece slot, once per call.
      await t.pool.query(
        `CREATE FUNCTION bench_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${fault === 'timeout-once' ? "IF nextval('bench_calls') = 1 THEN PERFORM pg_sleep(35); END IF;" : ''} PERFORM pg_sleep(${delay / 1000}); RETURN NULL; END $$`,
      );
      await t.pool.query(
        'CREATE TRIGGER bench_delay BEFORE INSERT ON bench_members FOR EACH STATEMENT EXECUTE FUNCTION bench_delay()',
      );
    }
    let peakLeases = 0;
    if (failure || delay)
      counts.beforeInvoke = async () => {
        const result = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
        peakLeases = Math.max(
          peakLeases,
          result.filter((r) => r.status === 'pending' && r.leasedUntil !== null).length,
        );
      };
    const runtime: SinkRuntime = { connectorFor: () => connector, now };
    const job = sinkJobs(runtime, { piecesOnly }).deliver;
    type Run = (payload: SyncDeliverPayload, ctx: JobContext) => Promise<void>;
    const prepare = (
      job as unknown as { prepareBatch?: (p: SyncDeliverPayload[], deadline: number) => Run }
    ).prepareBatch;
    const payloads = rows.map((r) => ({
      workspaceId: ws,
      sinkId: sink.id,
      deliveryId: r.id,
      memberId: r.memberId ?? undefined,
    }));
    const classes: Record<string, number> = {};
    const failurePaths = new Set([
      'sink: invocation failed',
      'sink: invocation outcome',
      'sink: delivery handler failed',
      'sink: settlement failed',
    ]);
    const classesByPath: Record<string, Record<string, number>> = {};
    let unclassifiedFailures = 0;
    // Closed classes only. Defer assertions until after the run: throwing from
    // a logger would change the delivery outcome we are trying to measure.
    const knownClass =
      /^(?:sqlstate:[0-9A-Z]{5}|piece:(?:invalid|failed|rate_limit|capacity|http|timeout|too_large|sandbox|unavailable|cancelled)|http:[1-5][0-9]{2})$/;
    let deferred = 0;
    let transactions = 0;
    const db = {
      ...t.db,
      // The large-tier cell's pieces worker: a pool of 16, so a quarter is 4.
      sidePathSlots: () => 4,
      tenant: (async (workspaceId: string, fn: never) => {
        if (counts.measuring) {
          transactions++;
          if (txDelay) await new Promise((resolve) => setTimeout(resolve, txDelay));
        }
        return t.db.tenant(workspaceId, fn);
      }) as typeof t.db.tenant,
    };
    const ctx = {
      db,
      now,
      log: (message: string, fields?: Record<string, unknown>) => {
        if (failurePaths.has(message)) {
          const value = fields?.failure_class;
          if (typeof value !== 'string' || !knownClass.test(value)) unclassifiedFailures++;
          classesByPath[message] ??= {};
          const path = classesByPath[message];
          const key = typeof value === 'string' && knownClass.test(value) ? value : 'unclassified';
          path[key] = (path[key] ?? 0) + 1;
        }
        if (typeof fields?.failure_class === 'string') {
          const value = fields.failure_class;
          classes[value] = (classes[value] ?? 0) + 1;
        }
      },
      enqueue: async () => {
        deferred++;
        if (!failure && !delay)
          throw new Error('Benchmark delivery deferred; no valid throughput result');
        return null;
      },
    } as unknown as JobContext;
    counts.measuring = true;
    const started = performance.now();
    // Exactly four fetch slots; all input is already pending, so there is no
    // wait to fill a batch.
    let pending = payloads;
    let rounds = 0;
    let retryPeakLeases = 0;
    let delivered: typeof rows = [];
    while (pending.length && rounds < (failure || delay ? 30 : 1)) {
      rounds++;
      peakLeases = 0;
      let cursor = 0;
      const workers = await Promise.allSettled(
        Array.from({ length: 4 }, async () => {
          while (cursor < pending.length) {
            const end = cursor + (prepare ? 100 : 1);
            const page = pending.slice(cursor, end);
            cursor = end;
            const run = prepare?.(page, Date.now() + 180_000) ?? job.run;
            const results = await Promise.allSettled(page.map((p) => run(p, ctx)));
            if (!failure)
              for (const result of results) if (result.status === 'rejected') throw result.reason;
          }
        }),
      );
      for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
      delivered = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
      );
      if (rounds > 1) retryPeakLeases = Math.max(retryPeakLeases, peakLeases);
      const next = delivered.filter((r) => r.status === 'pending');
      const ids = new Set(next.map((r) => r.id));
      pending = payloads.filter((p) => ids.has(p.deliveryId));
      // Advance persisted backoff only between fully drained fetch rounds;
      // intra-round leases/admission still see real elapsed time.
      if (next.length)
        clockOffset = Math.max(
          clockOffset,
          Math.max(...next.map((r) => r.nextAttemptAt?.getTime() ?? 0)) - Date.now() + 1,
        );
    }
    counts.measuring = false;
    const sent = delivered.filter((r) => r.status === 'sent').length;
    const statuses = Object.fromEntries(
      ['sent', 'failed', 'pending', 'skipped'].map((status) => [
        status,
        delivered.filter((r) => r.status === status).length,
      ]),
    );
    const attempts = Object.fromEntries(
      Array.from({ length: 7 }, (_, attempt) => [
        attempt,
        delivered.filter((r) => r.attempts === attempt).length,
      ]),
    );
    expect(counts.starts).toBeGreaterThan(0);
    const cpuValid = counts.cpu.length === counts.starts && counts.cpu.every(Number.isFinite);
    const cpu = counts.cpu.reduce((sum, seconds) => sum + seconds, 0);
    console.log(
      JSON.stringify(
        {
          rows: count,
          experiment: fault ?? (delay ? 'slow-target' : 'throughput'),
          server_statement_delay_ms: delay,
          rounds,
          statuses,
          attempts,
          deferred,
          peak_retry_leases: retryPeakLeases,
          piece_outcomes: counts.outcomes,
          logged_failure_classes: classes,
          logged_failure_classes_by_path: classesByPath,
          unclassified_failures: unclassifiedFailures,
          valid_throughput: !failure && !delay && cpuValid && sent === count,
          mode: prepare ? 'batch-fetch' : 'single-fetch',
          pieces_only: piecesOnly,
          simulated_transaction_delay_ms: txDelay,
          delivery_transactions: transactions,
          delivery_transactions_per_delivered_row: sent ? transactions / sent : null,
          graph_fence_acquisitions: fences,
          graph_fence_acquisitions_per_delivered_row: {
            shared: sent ? fences.shared / sent : null,
            exclusive: sent ? fences.exclusive / sent : null,
          },
          piece_process_starts: counts.starts,
          piece_process_starts_per_delivered_row: sent ? counts.starts / sent : null,
          pieces_cpu_seconds: cpuValid ? cpu : null,
          pieces_cpu_seconds_per_delivered_row: cpuValid && sent ? cpu / sent : null,
          elapsed_seconds: (performance.now() - started) / 1000,
        },
        null,
        2,
      ),
    );
    // Every observed failure path must retain its safe class.
    if (prepare) {
      expect(unclassifiedFailures, 'every failure log must carry a known class').toBe(0);
      expect(Object.keys(classes).every((value) => knownClass.test(value))).toBe(true);
      if (fault === 'constraint') {
        expect(classesByPath['sink: delivery handler failed']).toEqual({
          'piece:failed': badIds.size,
        });
        for (const kind of ['failed', 'capacity'] as const)
          if (counts.outcomes[kind])
            expect(classes[`piece:${kind}`] ?? 0).toBeGreaterThanOrEqual(
              counts.outcomes[kind] ?? 0,
            );
      }
    }
    if (!failure && !delay) expect(cpuValid).toBe(true);
    expect(pending).toHaveLength(0);
    expect(delivered.filter((r) => !badIds.has(r.memberId)).every((r) => r.status === 'sent')).toBe(
      true,
    );
    expect(
      delivered
        .filter((r) => badIds.has(r.memberId))
        .every((r) => r.status === 'failed' && r.attempts === 6),
    ).toBe(true);
    expect(Number((await t.pool.query('SELECT count(*) FROM bench_members')).rows[0].count)).toBe(
      count - badIds.size,
    );
    if (!failure && !delay) expect(delivered.every((r) => r.attempts === 1)).toBe(true);
  } finally {
    counts.beforeInvoke = undefined;
    counts.measuring = false;
    stopMetrics();
    await t.close();
    vi.unstubAllEnvs();
  }
});
