import type { TenantDb } from '@ocmgr/db';
import type { OpsDb } from '@ocmgr/jobs';
import { installRegistry, type MetricName, type ObservableGauge } from '@ocmgr/telemetry';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import {
  createTelemetrySampler,
  QUEUE_SAMPLE_INTERVAL_MS,
  RUNNABLE_MAX_AGE_MS,
  RUNNABLE_SAMPLE_INTERVAL_MS,
  RUNNABLE_TIMEOUT,
  STORAGE_SAMPLE_INTERVAL_MS,
  telemetrySamplerOps,
} from '../../../packages/cli/src/telemetry-sampler.js';

const transactional = (ops: OpsDb) => ({
  ...ops,
  transaction: <T>(run: (tx: OpsDb) => Promise<T>) => run(ops),
});

it('stops scheduling queries when shutdown interrupts a tick', async () => {
  const reset = installRegistry({ record() {}, observe: () => () => {} });
  const query = vi.fn().mockRejectedValue(new Error('pool closed'));
  const sweeper = vi.fn();
  const log = vi.fn();
  const sampler = createTelemetrySampler(
    { sweeper } as unknown as TenantDb,
    transactional({ query } as OpsDb),
    [],
    log,
  );
  try {
    const tick = sampler.tick();
    sampler.stop();
    await tick;
    expect(query).toHaveBeenCalledTimes(1);
    expect(sweeper).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  } finally {
    sampler.stop();
    reset();
  }
});

it('keeps bounded labels, zeroes drained queues and preserves successful values on query failure', async () => {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => {
        gauges.delete(name);
      };
    },
  });
  let failing = false;
  let drained = false;
  const ops = {
    async query<R>(text: string): Promise<{ rows: R[] }> {
      if (failing) throw new Error('PRIVATE_CANARY');
      let rows: unknown[] = [];
      if (text.includes('pg_has_role')) rows = [{ readable: false, role: 'PRIVATE_CANARY' }];
      else if (text.includes('to_regclass')) rows = [{ present: true }];
      else if (text.includes('ready_count'))
        rows = drained
          ? [{ name: 'route.evaluate', ready: 0, deferred: 0, active: 0, age: 10 }]
          : [
              { name: 'route.evaluate', ready: 4, deferred: 3, active: 1, age: 10 },
              { name: 'PRIVATE_CANARY', ready: 9, deferred: 0, active: 0, age: 10 },
            ];
      else if (text.includes('greatest(j.created_on'))
        rows = drained ? [] : [{ name: 'route.evaluate', oldest: 900 }];
      else if (text.includes('application_name'))
        rows = [
          { app: 'PRIVATE_CANARY', state: 'active', n: 2 },
          { app: 'another private name', state: 'active', n: 3 },
        ];
      else if (text.includes("wait_event_type = 'Lock'")) rows = [{ waiting: 2 }];
      else rows = [{ longest: 42 }];
      return { rows: rows as R[] };
    },
  };
  const db = {
    sweeper: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (q: SQL) => ({
          rows: new PgDialect().sqlToQuery(q).sql.includes('select workspace_id as id from sinks')
            ? []
            : [{ pending: 1, oldest: 100 }],
        }),
      }),
  } as unknown as TenantDb;
  const log = vi.fn();
  let clock = 0;
  const sampler = createTelemetrySampler(
    db,
    transactional(ops),
    ['route.evaluate'],
    log,
    () => clock,
  );
  const snapshot = () => Object.fromEntries([...gauges].map(([name, read]) => [name, read()]));
  try {
    await sampler.tick();
    const first = snapshot();
    expect(JSON.stringify(first)).not.toContain('PRIVATE_CANARY');
    expect(first['datum.db.connections']).toEqual([
      { value: 5, attributes: { application_name: 'other', state: 'active' } },
    ]);
    expect(first['datum.telemetry.sampler.partial']).toEqual([{ value: 1 }]);
    expect(first['datum.queue.jobs']).toEqual([
      { value: 4, attributes: { queue: 'route.evaluate', state: 'ready' } },
      { value: 3, attributes: { queue: 'route.evaluate', state: 'deferred' } },
      { value: 1, attributes: { queue: 'route.evaluate', state: 'active' } },
    ]);
    failing = true;
    clock += QUEUE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    clock += QUEUE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(snapshot()).toEqual(first);
    expect(log).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_CANARY');
    failing = false;
    drained = true;
    clock += QUEUE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(snapshot()['datum.queue.jobs']?.every((row) => row.value === 0)).toBe(true);
    expect(snapshot()['datum.queue.oldest_runnable']?.[0]?.value).toBe(0);
  } finally {
    sampler.stop();
    reset();
  }
});

it('exports pg-boss cached queue counts and marks counts older than five minutes partial', async () => {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe: (name, callback) => {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let age: number | null = 30;
  const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
    if (text.includes('to_regclass')) return { rows: [{ present: true }] as never[] };
    if (text.includes('pg_has_role')) return { rows: [{ readable: true }] as never[] };
    if (text.includes('ready_count'))
      return {
        rows: [{ name: 'route.evaluate', ready: 2, deferred: 5, active: 1, age }] as never[],
      };
    return { rows: [] };
  });
  const db = {
    sweeper: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ execute: async () => ({ rows: [{ pending: 0, oldest: 0 }] }) }),
  } as unknown as TenantDb;
  let clock = 0;
  const sampler = createTelemetrySampler(
    db,
    transactional({ query } as OpsDb),
    ['route.evaluate'],
    vi.fn(),
    () => clock,
    { OCMGR_METRICS_DB_GAUGES: 'off' },
  );
  const partial = () => gauges.get('datum.telemetry.sampler.partial')?.()[0]?.value;
  try {
    await sampler.tick();
    expect(gauges.get('datum.queue.jobs')?.()).toEqual([
      { value: 2, attributes: { queue: 'route.evaluate', state: 'ready' } },
      { value: 5, attributes: { queue: 'route.evaluate', state: 'deferred' } },
      { value: 1, attributes: { queue: 'route.evaluate', state: 'active' } },
    ]);
    expect(partial()).toBe(0);
    // Never scans the job table for counts: only the per-queue runnable probe reads it.
    expect(
      query.mock.calls.filter(([text]) => /from pgboss\.job\b(?! j)/.test(String(text))),
    ).toEqual([]);
    for (const stale of [301, null]) {
      age = stale;
      clock += QUEUE_SAMPLE_INTERVAL_MS;
      await sampler.tick();
      expect(gauges.get('datum.queue.jobs')?.()[1]?.value).toBe(5);
      expect(partial()).toBe(1);
    }
  } finally {
    sampler.stop();
    reset();
  }
});

it('reads the job table at most once per runnable interval, whatever the tick rate', async () => {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe: (name, callback) => {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let fail = true;
  const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
    if (fail && text.includes('from pgboss.job')) throw new Error('queue read failed');
    if (text.includes('to_regclass')) return { rows: [{ present: true }] as never[] };
    if (text.includes('pg_has_role')) return { rows: [{ readable: true }] as never[] };
    return { rows: [] };
  });
  const db = {
    sweeper: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (q: SQL) => ({
          rows: new PgDialect().sqlToQuery(q).sql.includes('select workspace_id as id from sinks')
            ? []
            : [{ pending: 0, oldest: 0 }],
        }),
      }),
  } as unknown as TenantDb;
  let clock = 0;
  const sampler = createTelemetrySampler(
    db,
    transactional({ query } as OpsDb),
    ['route.evaluate'],
    vi.fn(),
    () => clock,
    { OCMGR_METRICS_DB_GAUGES: 'off' },
  );
  const queueScans = () =>
    query.mock.calls.filter(([text]) => String(text).includes('from pgboss.job')).length;
  try {
    await sampler.tick();
    const perSample = queueScans();
    expect(perSample).toBeGreaterThan(0);
    expect(gauges.has('datum.queue.oldest_runnable')).toBe(false);
    const partial = () => gauges.get('datum.telemetry.sampler.partial')?.()[0]?.value;
    expect(partial()).toBe(1);
    fail = false;
    clock += 15_000;
    await sampler.tick();
    clock += 15_000;
    await sampler.tick();
    expect(queueScans()).toBe(perSample);
    expect(partial()).toBe(1);
    // The counts refresh every minute; the job-table read waits its own,
    // longer interval, so the failed ages stay marked partial until then.
    clock += QUEUE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(queueScans()).toBe(perSample);
    expect(partial()).toBe(1);
    // At two minutes the next age read is due, although the counts last ran
    // at 90 seconds and are not due again yet.
    clock = RUNNABLE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(queueScans()).toBe(perSample + 1);
    expect(partial()).toBe(0);
  } finally {
    sampler.stop();
    reset();
  }
});

it('reads runnable ages under a statement timeout and keeps the previous ages when it fires', async () => {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe: (name, callback) => {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let timeout = false;
  const statements: string[] = [];
  const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
    statements.push(text);
    if (text.includes('greatest(j.created_on')) {
      if (timeout) throw new Error('canceling statement due to statement timeout');
      return { rows: [{ name: 'route.evaluate', oldest: 900 }] as never[] };
    }
    if (text.includes('to_regclass')) return { rows: [{ present: true }] as never[] };
    if (text.includes('pg_has_role')) return { rows: [{ readable: true }] as never[] };
    return { rows: [] };
  });
  const db = {
    sweeper: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ execute: async () => ({ rows: [{ pending: 0, oldest: 0 }] }) }),
  } as unknown as TenantDb;
  let clock = 0;
  const sampler = createTelemetrySampler(
    db,
    transactional({ query } as OpsDb),
    ['route.evaluate'],
    vi.fn(),
    () => clock,
    { OCMGR_METRICS_DB_GAUGES: 'off' },
  );
  const ages = () => gauges.get('datum.queue.oldest_runnable')?.();
  const partial = () => gauges.get('datum.telemetry.sampler.partial')?.()[0]?.value;
  try {
    await sampler.tick();
    const read = statements.findIndex((text) => text.includes('greatest(j.created_on'));
    expect(statements[read - 1]).toBe(`set local statement_timeout = '${RUNNABLE_TIMEOUT}'`);
    expect(ages()).toEqual([{ value: 900, attributes: { queue: 'route.evaluate' } }]);
    expect(partial()).toBe(0);
    timeout = true;
    clock += RUNNABLE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(ages()).toEqual([{ value: 900, attributes: { queue: 'route.evaluate' } }]);
    expect(partial()).toBe(1);
  } finally {
    sampler.stop();
    reset();
  }
});

it.each(['runnable', 'install', 'missing'] as const)(
  'omits unobserved runnable ages after startup and restart with %s failure',
  async (failure) => {
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => gauges.delete(name);
      },
    });
    let failing = true;
    let clock = 0;
    const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
      if (text.includes('pg_has_role')) return { rows: [{ readable: true }] as never[] };
      if (text.includes('to_regclass')) {
        if (failing && failure === 'install') throw new Error('install read failed');
        return { rows: [{ present: !(failing && failure === 'missing') }] as never[] };
      }
      if (text.includes('greatest(j.created_on') && failing)
        throw new Error('canceling statement due to statement timeout');
      return { rows: [] };
    });
    const db = {
      sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
        run({ execute: async () => ({ rows: [] }) }),
    } as TenantDb;
    const create = () =>
      createTelemetrySampler(
        db,
        transactional({ query }),
        ['route.evaluate', 'dead'],
        vi.fn(),
        () => clock,
        { OCMGR_METRICS_DB_GAUGES: 'off' },
      );
    let sampler = create();
    try {
      // A fresh process must not reuse the previous process's successful zero.
      for (let start = 0; start < 2; start++) {
        await sampler.tick();
        expect(gauges.get('datum.queue.oldest_runnable')?.() ?? []).toEqual([]);
        expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([
          { value: failure === 'missing' ? 0 : 1 },
        ]);
        clock += QUEUE_SAMPLE_INTERVAL_MS;
        await sampler.tick();
        expect(gauges.get('datum.queue.oldest_runnable')?.() ?? []).toEqual([]);
        expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([
          { value: failure === 'missing' ? 0 : 1 },
        ]);
        failing = false;
        clock += RUNNABLE_SAMPLE_INTERVAL_MS;
        await sampler.tick();
        expect(gauges.get('datum.queue.oldest_runnable')?.()).toEqual([
          { value: 0, attributes: { queue: 'route.evaluate' } },
        ]);
        expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 0 }]);
        sampler.stop();
        failing = true;
        sampler = create();
      }
    } finally {
      sampler.stop();
      reset();
    }
  },
);

it.each(['runnable', 'install'] as const)(
  'expires runnable ages after ten minutes of %s failures and restores them on success',
  async (failure) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => gauges.delete(name);
      },
    });
    let failing = false;
    let permission = true;
    let oldest = 90;
    const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
      if (text.includes('pg_has_role')) return { rows: [{ readable: permission }] as never[] };
      if (text.includes('to_regclass')) {
        if (failing && failure === 'install') throw new Error('PRIVATE_CANARY');
        return { rows: [{ present: true }] as never[] };
      }
      if (text.includes('greatest(j.created_on')) {
        if (failing) throw new Error('PRIVATE_CANARY');
        return { rows: [{ name: 'route.evaluate', oldest }] as never[] };
      }
      return { rows: [] };
    });
    const db = {
      sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
        run({ execute: async () => ({ rows: [] }) }),
    } as TenantDb;
    const log = vi.fn();
    const sampler = createTelemetrySampler(
      db,
      transactional({ query }),
      ['route.evaluate', 'route.deliver', 'dead'],
      log,
      undefined,
      { OCMGR_METRICS_DB_GAUGES: 'off' },
    );
    const ages = () => gauges.get('datum.queue.oldest_runnable')?.();
    const partial = () => gauges.get('datum.telemetry.sampler.partial')?.()[0]?.value;
    const kind = failure === 'install' ? 'queues' : 'runnable';
    const next = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await sampler.tick();
    };
    try {
      await sampler.tick();
      const initial = ages();
      expect(initial).toEqual([
        { value: 90, attributes: { queue: 'route.evaluate' } },
        { value: 0, attributes: { queue: 'route.deliver' } },
      ]);
      expect(partial()).toBe(0);
      failing = true;
      // Include count-only ticks: they must not clear a failed runnable read.
      for (let minute = 1; minute < 10; minute++) {
        await next(QUEUE_SAMPLE_INTERVAL_MS);
        expect(ages()).toEqual(initial);
        if (minute >= 2) expect(partial()).toBe(1);
      }
      await vi.advanceTimersByTimeAsync(QUEUE_SAMPLE_INTERVAL_MS - 1);
      expect(ages()).toEqual(initial);
      // Collection must expire the values at the boundary, without another tick.
      await vi.advanceTimersByTimeAsync(1);
      expect(performance.now()).toBe(RUNNABLE_MAX_AGE_MS);
      expect(ages()).toEqual([]);
      expect(partial()).toBe(1);
      await sampler.tick();
      await next(RUNNABLE_SAMPLE_INTERVAL_MS);
      expect(ages()).toEqual([]);
      expect(partial()).toBe(1);
      expect(log.mock.calls).toEqual([[`telemetry: ${kind} sampler failed; sample incomplete`]]);
      failing = false;
      oldest = 30;
      permission = false;
      await next(RUNNABLE_SAMPLE_INTERVAL_MS);
      expect(ages()?.[0]?.value).toBe(30);
      // Runnable recovery must not clear an unrelated partial reading.
      expect(partial()).toBe(1);
      expect(log).toHaveBeenLastCalledWith(`telemetry: ${kind} sampler recovered`);
      permission = true;
      await next(15_000);
      expect(partial()).toBe(0);
      failing = true;
      await next(RUNNABLE_SAMPLE_INTERVAL_MS);
      expect(ages()?.[0]?.value).toBe(30);
      expect(partial()).toBe(1);
      expect(log.mock.calls).toEqual([
        [`telemetry: ${kind} sampler failed; sample incomplete`],
        [`telemetry: ${kind} sampler recovered`],
        [`telemetry: ${kind} sampler failed; sample incomplete`],
      ]);
    } finally {
      sampler.stop();
      reset();
      vi.useRealTimers();
    }
  },
);

it('samples backlog and replication once a minute and retains storage values for five minutes', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let clock = 0;
  let drained = false;
  const sqlText = (q: SQL) => new PgDialect().sqlToQuery(q).sql;
  const sweeper = vi.fn(async (fn) =>
    fn({
      execute: async (q: SQL) => {
        if (sqlText(q).includes('select workspace_id as id from sinks'))
          return { rows: [{ id: 'PRIVATE_CANARY' }] };
        if (sqlText(q).includes('with recursive'))
          return {
            rows: [
              {
                pending: drained ? 0 : 50_000,
                oldest: drained ? 0 : 900,
                workspaces: drained ? 0 : 2,
                capped: !drained,
              },
            ],
          };
        return { rows: [] };
      },
    }),
  );
  const tenant = vi.fn(async (_id, fn) =>
    fn({
      execute: async () => ({
        rows: drained ? [] : [{ kind: 'warehouse', pending: 50_000, oldest: 100 }],
      }),
    }),
  );
  const query = vi.fn(async (text: string) => {
    if (text === STATISTICS_SQL.recovery) return { rows: [{ recovery: false }] };
    if (text === STATISTICS_SQL.permission) return { rows: [{ readable: true }] };
    if (text === STATISTICS_SQL.tables)
      return {
        rows: [
          { table: 'outbound_events', bytes: 4096, dead: 42, vacuum_age: 120 },
          { table: 'pgboss.job', bytes: 8192, dead: 3, vacuum_age: null },
          { table: 'PRIVATE_CANARY', bytes: 999, dead: 999, vacuum_age: 999 },
        ],
      };
    if (text === STATISTICS_SQL.database) return { rows: [{ bytes: 16384 }] };
    if (text === STATISTICS_SQL.replication)
      return {
        rows: [
          { recovery: false, standbys: drained ? 0 : 2, lag: drained ? null : 5, start_time: 1234 },
        ],
      };
    if (text === STATISTICS_SQL.connections)
      return { rows: [{ app: 'ocmgr-jobs:PRIVATE_CANARY', state: 'active', n: 1 }] };
    return { rows: [] };
  });
  const sampler = createTelemetrySampler(
    { sweeper, tenant } as unknown as TenantDb,
    transactional({ query } as OpsDb),
    [],
    vi.fn(),
    () => clock,
  );
  const read = (name: MetricName) => gauges.get(name)?.();
  try {
    await sampler.tick();
    expect(read('datum.outbound.pending')).toEqual([{ value: 50_000 }]);
    expect(read('datum.outbound.oldest_pending')).toEqual([{ value: 900 }]);
    expect(read('datum.outbound.pending_workspaces')).toEqual([{ value: 2 }]);
    expect(read('datum.sink.pending')).toContainEqual({
      value: 50_000,
      attributes: { sink_kind: 'warehouse' },
    });
    expect(read('datum.sink.oldest_pending')).toContainEqual({
      value: 100,
      attributes: { sink_kind: 'warehouse' },
    });
    expect(read('datum.db.table.size')).toHaveLength(2);
    expect(read('datum.db.table.dead_tuples')).toContainEqual({
      value: 42,
      attributes: { table: 'outbound_events' },
    });
    expect(read('datum.db.table.vacuum.age')).toEqual([
      { value: 120, attributes: { table: 'outbound_events' } },
    ]);
    expect(read('datum.db.size')).toEqual([{ value: 16384 }]);
    expect(read('datum.db.replication.lag')).toEqual([{ value: 5 }]);
    expect(read('datum.db.replication.standbys')).toEqual([{ value: 2 }]);
    expect(read('datum.db.recovery')).toEqual([{ value: 0 }]);
    expect(read('datum.db.primary.start_time')).toEqual([{ value: 1234 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    expect(JSON.stringify([...gauges.values()].flatMap((fn) => fn()))).not.toContain(
      'PRIVATE_CANARY',
    );
    clock += 15000;
    await sampler.tick();
    expect(tenant).toHaveBeenCalledOnce();
    expect(query.mock.calls.filter(([q]) => q === STATISTICS_SQL.tables)).toHaveLength(1);
    drained = true;
    clock += 60000;
    await sampler.tick();
    expect(read('datum.outbound.pending')).toEqual([{ value: 0 }]);
    expect(read('datum.sink.pending')?.every((row) => row.value === 0)).toBe(true);
    expect(read('datum.db.replication.lag')).toEqual([]);
    expect(read('datum.db.replication.standbys')).toEqual([{ value: 0 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    expect(query.mock.calls.filter(([q]) => q === STATISTICS_SQL.tables)).toHaveLength(1);
    expect(read('datum.db.size')).toEqual([{ value: 16384 }]);
    clock = STORAGE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
    expect(query.mock.calls.filter(([q]) => q === STATISTICS_SQL.tables)).toHaveLength(2);
  } finally {
    sampler.stop();
    reset();
  }
});

it('does no work without metrics and treats optional statistics refusal as partial without logging errors', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  const query = vi.fn(async (text: string) => {
    if (
      [STATISTICS_SQL.tables, STATISTICS_SQL.database, STATISTICS_SQL.replication].includes(
        text as never,
      )
    )
      throw Error('PRIVATE_CANARY');
    if (text === STATISTICS_SQL.recovery) return { rows: [{ recovery: false }] };
    if (text === STATISTICS_SQL.permission) return { rows: [{ readable: true }] };
    return { rows: [] };
  });
  const db = {
    sweeper: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ execute: async () => ({ rows: [] }) }),
  } as TenantDb;
  const log = vi.fn();
  const sampler = createTelemetrySampler(db, transactional({ query } as OpsDb), [], log);
  await sampler.tick();
  expect(query).not.toHaveBeenCalled();
  const values = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, fn) {
      values.set(name, fn);
      return () => {};
    },
  });
  try {
    await sampler.tick();
    expect(values.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 1 }]);
    expect(log).not.toHaveBeenCalled();
  } finally {
    sampler.stop();
    reset();
  }
});

it('pins sampler SQL to bounded ordered reads and existing partial-index predicates', async () => {
  const { OUTBOUND_BACKLOG_SQL, sinkBacklogSql } = await import(
    '../../../packages/cli/src/telemetry-backlog.js'
  );
  const dialect = new PgDialect();
  const outbound = dialect.sqlToQuery(OUTBOUND_BACKLOG_SQL);
  expect(outbound.sql).toContain('published_at is null and unpublished_at is null');
  expect(outbound.sql).toContain('workspace_id > previous.workspace_id');
  expect(outbound.sql).toContain('order by created_at limit');
  expect(outbound.params).toContain(50_000);
  expect(outbound.params).toContain(1001);
  const sink = dialect.sqlToQuery(sinkBacklogSql('PRIVATE_CANARY'));
  expect(sink.sql).toContain("sink_id = s.id and status = 'pending'");
  expect(sink.sql).toContain('order by created_at limit');
  expect(sink.sql).not.toContain('PRIVATE_CANARY');
  expect(sink.params).toContain(50_000);
  expect(sink.params).toContain(1001);
});

it.each([
  'outbound',
  'workspaces',
  'sinks',
  'tables',
  'database',
  'replication',
  'wal',
  'walSettings',
  'recovery',
  'archivePending',
  'archiver',
])(
  'guards %s reads on their transaction and retains partial values after a slow query times out',
  async (slowKind) => {
    const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => {};
      },
    });
    let slow = false;
    let clock = 0;
    let timeouts = 0;
    const queryRows = (text: string) => {
      // This kind runs after every guarded read, so a changed value proves progress.
      if (text === STATISTICS_SQL.locks) return [{ waiting: slow ? 7 : 0 }];
      if (text === STATISTICS_SQL.recovery) return [{ recovery: false }];
      if (text === STATISTICS_SQL.archivePending) return [{ pending: 70 }];
      if (text === STATISTICS_SQL.permission) return [{ readable: true }];
      if (text.includes('select workspace_id as id from sinks')) return [{ id: 'PRIVATE_CANARY' }];
      if (text.includes('with recursive'))
        return [{ pending: 4, oldest: 120, workspaces: 1, capped: false }];
      if (text.includes('from sinks')) return [{ kind: 'warehouse', pending: 3, oldest: 100 }];
      if (text === STATISTICS_SQL.database) return [{ bytes: 8192 }];
      if (text === STATISTICS_SQL.wal) return [{ bytes: 22000, capped: false }];
      if (text === STATISTICS_SQL.walSettings) return [{ bytes: 4000 }];
      if (text === STATISTICS_SQL.archiver) return [{ enabled: false }];
      if (text === STATISTICS_SQL.tables)
        return [{ table: 'outbound_events', bytes: 4096, dead: 2, vacuum_age: 10 }];
      if (text === STATISTICS_SQL.replication)
        return [{ recovery: false, start_time: 1234, standbys: 1, lag: 5 }];
      return [];
    };
    const kindOf = (text: string) => {
      if (text.includes('with recursive')) return 'outbound';
      if (text.includes('select workspace_id as id from sinks')) return 'workspaces';
      if (text.includes('from sinks')) return 'sinks';
      if (text === STATISTICS_SQL.tables) return 'tables';
      if (text === STATISTICS_SQL.database) return 'database';
      if (text === STATISTICS_SQL.wal) return 'wal';
      if (text === STATISTICS_SQL.walSettings) return 'walSettings';
      if (text === STATISTICS_SQL.archiver) return 'archiver';
      if (text === STATISTICS_SQL.archivePending) return 'archivePending';
      if (text === STATISTICS_SQL.recovery) return 'recovery';
      if (text === STATISTICS_SQL.replication) return 'replication';
      return undefined;
    };
    // Emulate PostgreSQL's per-transaction timeout, including its SQLSTATE.
    // A new callback starts without a guard: setting it on another connection fails this test.
    const transaction = async <T>(
      run: (query: (text: string) => Promise<{ rows: never[] }>) => Promise<T>,
    ) => {
      let guarded = false;
      const query = async (text: string) => {
        if (text === "set local statement_timeout = '2s'") {
          guarded = true;
          return { rows: [] };
        }
        const kind = kindOf(text);
        if (kind) expect(guarded).toBe(true);
        // Inject one failure, including when recovery is read by multiple transactions.
        if (slow && kind === slowKind && timeouts === 0) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          timeouts++;
          throw Object.assign(new Error('PRIVATE_CANARY statement timeout'), { code: '57014' });
        }
        return { rows: queryRows(text) as never[] };
      };
      return run(query);
    };
    const drizzleTransaction = (run: (tx: unknown) => Promise<unknown>) =>
      transaction((query) =>
        run({ execute: (q: SQL) => query(new PgDialect().sqlToQuery(q).sql) }),
      );
    const ops = {
      query: vi.fn(async (text: string) => ({ rows: queryRows(text) as never[] })),
      transaction: <T>(run: (tx: OpsDb) => Promise<T>) => transaction((query) => run({ query })),
    };
    const log = vi.fn();
    const sampler = createTelemetrySampler(
      {
        sweeper: drizzleTransaction,
        tenant: (_id: string, run: (tx: unknown) => Promise<unknown>) => drizzleTransaction(run),
      } as unknown as TenantDb,
      ops,
      [],
      log,
      () => clock,
      {},
    );
    const snapshot = () => Object.fromEntries([...gauges].map(([name, read]) => [name, read()]));
    vi.useFakeTimers();
    try {
      await sampler.tick();
      const first = snapshot();
      expect(first['datum.telemetry.sampler.partial']).toEqual([{ value: 0 }]);
      slow = true;
      clock = STORAGE_SAMPLE_INTERVAL_MS;
      const tick = sampler.tick();
      const settled = expect(tick).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1999);
      expect(timeouts).toBe(0);
      expect(gauges.get('datum.db.locks.waiting')?.()).toEqual([{ value: 0 }]);
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(timeouts).toBe(1);
      expect(snapshot()).toEqual({
        ...first,
        'datum.db.locks.waiting': [{ value: 7 }],
        'datum.telemetry.sampler.partial': [{ value: 1 }],
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_CANARY');
      clock += 15000;
      await sampler.tick();
      expect(timeouts).toBe(1);
      expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 1 }]);
      slow = false;
      clock += STORAGE_SAMPLE_INTERVAL_MS;
      await sampler.tick();
      expect(snapshot()).toEqual(first);
    } finally {
      sampler.stop();
      reset();
      vi.useRealTimers();
    }
  },
);

it.each([undefined, 'on', 'off'])(
  'preserves existing gauges and limits the DB gauge switch %s to new reads',
  async (setting) => {
    const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => {};
      },
    });
    const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
      let rows: unknown[] = [];
      if (text === STATISTICS_SQL.recovery) rows = [{ recovery: false }];
      if (text === STATISTICS_SQL.permission) rows = [{ readable: true }];
      else if (text.includes('to_regclass')) rows = [{ present: true }];
      else if (text.includes('ready_count'))
        rows = [{ name: 'route.evaluate', ready: 4, deferred: 0, active: 0, age: 10 }];
      else if (text.includes('greatest(j.created_on'))
        rows = [{ name: 'route.evaluate', oldest: 90 }];
      else if (text === STATISTICS_SQL.locks) rows = [{ waiting: 2 }];
      else if (text === STATISTICS_SQL.transaction) rows = [{ longest: 42 }];
      else if (text === STATISTICS_SQL.connections)
        rows = [{ app: 'ocmgr-jobs:route.evaluate', state: 'active', n: 3 }];
      return { rows: rows as never[] };
    });
    const execute = vi.fn(async (q: SQL) => ({
      rows: new PgDialect().sqlToQuery(q).sql.includes('from inbound_events')
        ? [{ pending: 7, oldest: 100 }]
        : [],
    }));
    const sweeper = vi.fn(async (run) => run({ execute }));
    let clock = 0;
    const sampler = createTelemetrySampler(
      { sweeper } as unknown as TenantDb,
      transactional({ query }),
      ['route.evaluate'],
      vi.fn(),
      () => clock,
      { OCMGR_METRICS_DB_GAUGES: setting },
    );
    const read = (name: MetricName) => gauges.get(name)?.();
    try {
      for (let tick = 0; tick < 2; tick++) {
        await sampler.tick();
        expect(read('datum.queue.jobs')).toContainEqual({
          value: 4,
          attributes: { queue: 'route.evaluate', state: 'ready' },
        });
        expect(read('datum.queue.oldest_runnable')).toEqual([
          { value: 90, attributes: { queue: 'route.evaluate' } },
        ]);
        expect(read('datum.inbound.pending')).toEqual([{ value: 7 }]);
        expect(read('datum.inbound.oldest_pending')).toEqual([{ value: 100 }]);
        expect(read('datum.db.locks.waiting')).toEqual([{ value: 2 }]);
        expect(read('datum.db.transaction.longest')).toEqual([{ value: 42 }]);
        expect(read('datum.db.connections')).toEqual([
          { value: 3, attributes: { application_name: 'ocmgr-jobs', state: 'active' } },
        ]);
        expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
        clock += QUEUE_SAMPLE_INTERVAL_MS;
      }
      for (const sql of [
        STATISTICS_SQL.replication,
        STATISTICS_SQL.database,
        STATISTICS_SQL.tables,
        STATISTICS_SQL.wal,
        STATISTICS_SQL.walSettings,
        STATISTICS_SQL.recovery,
        STATISTICS_SQL.archivePending,
        STATISTICS_SQL.archiver,
      ])
        expect(query.mock.calls.some(([text]) => text === sql)).toBe(setting !== 'off');
      const statements = execute.mock.calls.map(([q]) => new PgDialect().sqlToQuery(q).sql);
      for (const table of ['outbound_publications', 'sinks'])
        expect(statements.some((text) => text.includes(`from ${table}`))).toBe(setting !== 'off');
      if (setting === 'off') {
        expect([...gauges.keys()].sort()).toEqual([
          'datum.db.connections',
          'datum.db.locks.waiting',
          'datum.db.transaction.longest',
          'datum.inbound.oldest_pending',
          'datum.inbound.pending',
          'datum.queue.jobs',
          'datum.queue.oldest_runnable',
          'datum.telemetry.sampler.partial',
        ]);
        expect(statements).toHaveLength(2);
        expect(statements.every((text) => text.includes('from inbound_events'))).toBe(true);
      }
      expect(query.mock.calls.filter(([text]) => text === STATISTICS_SQL.connections)).toHaveLength(
        2,
      );
      expect(statements.filter((text) => text.includes('from inbound_events'))).toHaveLength(2);
    } finally {
      sampler.stop();
      reset();
    }
  },
);

it('documents and validates the optional DB gauge switch in doctor', async () => {
  const { EnvSchema } = await import('../../../packages/cli/src/doctor/env.js');
  for (const value of [undefined, 'on', 'off'])
    expect(EnvSchema.shape.OCMGR_METRICS_DB_GAUGES.safeParse(value).success).toBe(true);
  expect(EnvSchema.shape.OCMGR_METRICS_DB_GAUGES.safeParse('false').success).toBe(false);
});

it('samples WAL and archive progress every five minutes, isolates permissions and rebases failure deltas', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let clock = 0;
  let walDenied = true;
  let archiveDenied = false;
  const archive = {
    enabled: true,
    lag: 3000 as number | null,
    failed: 12,
    reset_time: 1,
    start_time: 2,
  };
  const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
    let rows: unknown[] = [];
    if (text === STATISTICS_SQL.recovery) rows = [{ recovery: false }];
    if (text === STATISTICS_SQL.permission) rows = [{ readable: true }];
    if (text === STATISTICS_SQL.wal) {
      if (walDenied) throw Object.assign(new Error('PRIVATE_CANARY'), { code: '42501' });
      rows = [{ bytes: String(22 * 1024 ** 3), capped: false, name: 'PRIVATE_CANARY' }];
    }
    if (text === STATISTICS_SQL.walSettings) rows = [{ bytes: String(4 * 1024 ** 3) }];
    if (text === STATISTICS_SQL.archiver) {
      if (archiveDenied) throw Object.assign(new Error('PRIVATE_CANARY'), { code: '42501' });
      rows = [
        { ...archive, last_archived_wal: 'PRIVATE_CANARY', archive_command: 'PRIVATE_CANARY' },
      ];
    }
    return { rows: rows as never[] };
  });
  const db = {
    sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ execute: async () => ({ rows: [] }) }),
  } as TenantDb;
  const log = vi.fn();
  const sampler = createTelemetrySampler(db, transactional({ query }), [], log, () => clock, {});
  const read = (name: MetricName) => gauges.get(name)?.();
  const nextStorage = async () => {
    clock += STORAGE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
  };
  try {
    await sampler.tick();
    expect(read('datum.db.wal_bytes')).toBeUndefined();
    expect(read('datum.db.max_wal_bytes')).toEqual([{ value: 4 * 1024 ** 3 }]);
    expect(read('datum.db.archive_lag')).toEqual([{ value: 3000 }]);
    expect(read('datum.db.archive_failed')).toEqual([{ value: 12 }]);
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    walDenied = false;
    archive.failed = 15;
    clock = STORAGE_SAMPLE_INTERVAL_MS - 1;
    await sampler.tick();
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    for (const sql of [STATISTICS_SQL.wal, STATISTICS_SQL.walSettings, STATISTICS_SQL.archiver])
      expect(query.mock.calls.filter(([text]) => text === sql)).toHaveLength(1);
    clock++;
    await sampler.tick();
    expect(read('datum.db.wal_bytes')).toEqual([{ value: 22 * 1024 ** 3 }]);
    expect(read('datum.db.archive_failed')).toEqual([{ value: 15 }]);
    expect(read('datum.db.archive_failures_delta')).toEqual([{ value: 3 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);

    walDenied = true;
    archiveDenied = true;
    archive.failed = 17;
    await nextStorage();
    expect(read('datum.db.wal_bytes')).toEqual([{ value: 22 * 1024 ** 3 }]);
    expect(read('datum.db.archive_lag')).toEqual([{ value: 3000 }]);
    expect(read('datum.db.archive_failed')).toEqual([{ value: 15 }]);
    expect(read('datum.db.archive_failures_delta')).toEqual([{ value: 3 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    walDenied = false;
    archiveDenied = false;
    await nextStorage();
    expect(read('datum.db.archive_failed')).toEqual([{ value: 17 }]);
    expect(read('datum.db.archive_failures_delta')).toEqual([{ value: 2 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    await nextStorage();
    expect(read('datum.db.archive_failures_delta')).toEqual([{ value: 0 }]);

    // Reset counts, stats reset timestamps and primary restarts each rebase.
    archive.failed = 1;
    await nextStorage();
    expect(read('datum.db.archive_failed')).toEqual([{ value: 1 }]);
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    archive.failed = 100;
    archive.reset_time++;
    await nextStorage();
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    archive.failed++;
    archive.start_time++;
    await nextStorage();
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    archive.failed++;
    await nextStorage();
    expect(read('datum.db.archive_failures_delta')).toEqual([{ value: 1 }]);

    // Disabling archiving clears stale values even if PG retains its last timestamp.
    archive.enabled = false;
    await nextStorage();
    expect(read('datum.db.archive_failed')).toEqual([]);
    expect(read('datum.db.archive_lag')).toEqual([]);
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    archive.enabled = true;
    archive.lag = null;
    await nextStorage();
    expect(read('datum.db.archive_lag')).toEqual([]);
    expect(read('datum.db.archive_failures_delta')).toEqual([]);
    archive.lag = -1;
    await nextStorage();
    expect(read('datum.db.archive_lag')).toEqual([{ value: 0 }]);
    expect(log).not.toHaveBeenCalled();
    expect(JSON.stringify([...gauges.values()].flatMap((fn) => fn()))).not.toContain(
      'PRIVATE_CANARY',
    );
  } finally {
    sampler.stop();
    reset();
  }
});

it('counts pending segments on primaries only, retains denied reads and clears stale values in recovery', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => {};
    },
  });
  let clock = 0;
  let recovery = true;
  let denied = true;
  let pending = 65;
  const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
    if (text === STATISTICS_SQL.permission) return { rows: [{ readable: true }] as never[] };
    if (text === STATISTICS_SQL.recovery) return { rows: [{ recovery }] as never[] };
    if (text === STATISTICS_SQL.archivePending) {
      if (denied) throw Object.assign(new Error('PRIVATE_CANARY'), { code: '42501' });
      return { rows: [{ pending: String(pending), name: 'PRIVATE_CANARY' }] as never[] };
    }
    return { rows: [] };
  });
  const db = {
    sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ execute: async () => ({ rows: [] }) }),
  } as TenantDb;
  const log = vi.fn();
  const sampler = createTelemetrySampler(db, transactional({ query }), [], log, () => clock, {});
  const read = (name: MetricName) => gauges.get(name)?.();
  const next = async () => {
    clock += STORAGE_SAMPLE_INTERVAL_MS;
    await sampler.tick();
  };
  try {
    await sampler.tick();
    expect(query.mock.calls.some(([text]) => text === STATISTICS_SQL.archivePending)).toBe(false);
    expect(read('datum.db.archive_pending_segments')).toEqual([]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    recovery = false;
    await next();
    expect(read('datum.db.archive_pending_segments')).toEqual([]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    denied = false;
    clock += STORAGE_SAMPLE_INTERVAL_MS - 1;
    await sampler.tick();
    expect(
      query.mock.calls.filter(([text]) => text === STATISTICS_SQL.archivePending),
    ).toHaveLength(1);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    clock++;
    await sampler.tick();
    expect(read('datum.db.archive_pending_segments')).toEqual([{ value: 65 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    denied = true;
    await next();
    expect(read('datum.db.archive_pending_segments')).toEqual([{ value: 65 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    recovery = true;
    query.mockClear();
    await next();
    expect(query.mock.calls.some(([text]) => text === STATISTICS_SQL.archivePending)).toBe(false);
    expect(read('datum.db.archive_pending_segments')).toEqual([]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    recovery = false;
    denied = false;
    pending = 0;
    await next();
    expect(read('datum.db.archive_pending_segments')).toEqual([{ value: 0 }]);
    expect(read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    expect(log).not.toHaveBeenCalled();
    expect(JSON.stringify([...gauges.values()].flatMap((fn) => fn()))).not.toContain(
      'PRIVATE_CANARY',
    );
  } finally {
    sampler.stop();
    reset();
  }
});

it('limits the longest transaction to the application database', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  expect(STATISTICS_SQL.transaction).toContain('datname = current_database()');
});

it('keeps WAL SQL bounded, byte-normalized and free of filenames or archive configuration', async () => {
  const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
  expect(STATISTICS_SQL.wal).toContain('sum(size)');
  expect(STATISTICS_SQL.wal).toContain('pg_ls_waldir() limit 10001');
  expect(STATISTICS_SQL.wal).toContain('limit 10000');
  expect(STATISTICS_SQL.wal).toContain('as capped');
  expect(STATISTICS_SQL.walSettings).toContain("pg_size_bytes(current_setting('max_wal_size'))");
  expect(STATISTICS_SQL.archiver).toContain("current_setting('archive_mode') <> 'off'");
  expect(STATISTICS_SQL.archiver).toContain('now() - last_archived_time');
  expect(STATISTICS_SQL.archiver).toContain('failed_count');
  expect(STATISTICS_SQL.archiver).toContain('stats_reset');
  expect(STATISTICS_SQL.recovery).toBe('select pg_is_in_recovery() as recovery');
  expect(STATISTICS_SQL.archivePending).toMatch(
    /^select count\(\*\)::float8 as pending\s+from pg_ls_archive_statusdir\(\) where name like '%\.ready'$/,
  );
  // The predicate can inspect names, but the only returned field is a count.
  expect(STATISTICS_SQL.archivePending.split('from')[0]).not.toMatch(/\bname\b|select \*/);
  expect(STATISTICS_SQL).not.toHaveProperty('baseBackup');
  expect(
    [STATISTICS_SQL.wal, STATISTICS_SQL.walSettings, STATISTICS_SQL.archiver].join('\n'),
  ).not.toMatch(
    /select \*|\bname\b|last_archived_wal|last_failed_wal|archive_command|archive_library/,
  );
});

it('runs guards and statistics on the pg-boss transaction client, never the pool', async () => {
  const executeSql = vi.fn(async () => ({ rows: [] }));
  const clientQuery = vi.fn(async () => ({ rows: [{ bytes: 123 }] }));
  const withTransaction = vi.fn(async (run) => run({ executeSql: clientQuery }));
  const ops = telemetrySamplerOps({ executeSql, withTransaction } as Parameters<
    typeof telemetrySamplerOps
  >[0]);
  await ops.transaction(async (tx) => {
    await tx.query("set local statement_timeout = '2s'");
    await tx.query('select 1');
  });
  expect(executeSql).not.toHaveBeenCalled();
  expect(withTransaction).toHaveBeenCalledOnce();
  expect(clientQuery.mock.calls).toEqual([
    ["set local statement_timeout = '2s'", undefined],
    ['select 1', undefined],
  ]);
});

it.each(['tables', 'database', 'replication', 'wal'] as const)(
  'keeps a capped %s snapshot partial until that series is sampled successfully',
  async (kind) => {
    const { STATISTICS_SQL } = await import('@ocmgr/telemetry');
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => {};
      },
    });
    let clock = 0;
    let capped = true;
    const query = vi.fn(async (text: string): Promise<{ rows: never[] }> => {
      if (text === STATISTICS_SQL.recovery) return { rows: [{ recovery: false }] as never[] };
      if (text === STATISTICS_SQL.permission) return { rows: [{ readable: true }] as never[] };
      if (text === STATISTICS_SQL[kind])
        return {
          rows: [
            {
              table: 'outbound_events',
              bytes: 10,
              dead: 1,
              vacuum_age: 5,
              recovery: false,
              start_time: 1,
              standbys: 1000,
              lag: 3,
              capped,
            },
          ] as never[],
        };
      return { rows: [] };
    });
    const db = {
      sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
        run({ execute: async () => ({ rows: [] }) }),
    } as unknown as TenantDb;
    const sampler = createTelemetrySampler(
      db,
      transactional({ query }),
      [],
      vi.fn(),
      () => clock,
      {},
    );
    try {
      await sampler.tick();
      expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 1 }]);
      capped = false;
      clock = 15000;
      await sampler.tick();
      expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 1 }]);
      clock = kind === 'replication' ? QUEUE_SAMPLE_INTERVAL_MS : STORAGE_SAMPLE_INTERVAL_MS;
      await sampler.tick();
      expect(gauges.get('datum.telemetry.sampler.partial')?.()).toEqual([{ value: 0 }]);
    } finally {
      sampler.stop();
      reset();
    }
  },
);
