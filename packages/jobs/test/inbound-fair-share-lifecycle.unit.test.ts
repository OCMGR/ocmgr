import type { TenantDb } from '@ocmgr/db';
import { installRegistry, withSpan } from '@ocmgr/telemetry';
import type { FetchOptions, Job, JobResult, PgBoss } from 'pg-boss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { withSpan as realWithSpan } from '../../telemetry/src/index.js';
import { defineJob, defineSystemJob, type JobDefinition } from '../src/define.js';
import {
  createInboundFairShare,
  inboundWorkspaceHeadsSql,
  inboundWorkspaceProbeSql,
} from '../src/inbound-fair-share.js';
import { createWorker, type Worker } from '../src/runner.js';

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  executeSql: vi.fn(),
  work: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('pg-boss', () => ({
  PgBoss: class {
    on() {}
    async start() {}
    async createQueue() {}
    async updateQueue() {}
    async getSchedules() {
      return [];
    }
    getDb() {
      return { executeSql: native.executeSql };
    }
    fetch = native.fetch;
    work = native.work;
    stop = native.stop;
  },
}));
vi.mock('@ocmgr/telemetry', async () => {
  const actual = await import('../../telemetry/src/index.js');
  return { ...actual, withSpan: vi.fn(actual.withSpan) };
});

const workers: Worker[] = [];
const payload = z.object({ workspaceId: z.string(), id: z.string() });
const base = {
  name: 'ingest.inbound',
  schema: payload,
  queue: { expireInSeconds: 300 },
  work: { localConcurrency: 8, groupConcurrency: 1, inboundMaxShare: 0 },
  run: async () => {},
};
let sequence = 0;
let owners = new Map<string, string>();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(withSpan).mockImplementation(realWithSpan);
  sequence = 0;
  owners = new Map();
  native.stop.mockResolvedValue(undefined);
  native.executeSql.mockImplementation(async (sql: string) => {
    if (sql === inboundWorkspaceProbeSql('pgboss'))
      return { rows: [{ workspace: 'a' }, { workspace: 'b' }] };
    // Simulate indexed discovery: one head per idle subject, bounded per workspace.
    const limit = sql.match(/LIMIT (\d+)\s+\) head$/)?.[1];
    const rows = ['a', 'b'].flatMap((workspace) =>
      Array.from({ length: Number(limit) }, () => {
        const id = `${workspace}-${++sequence}`;
        owners.set(id, workspace);
        return { workspace, id };
      }),
    );
    return { rows };
  });
  native.fetch.mockImplementation(async (_name: string, options: FetchOptions) =>
    (options.jobIds ?? [`a-${++sequence}`]).slice(0, options.batchSize ?? 1).map((id) => ({
      id,
      name: base.name,
      data: { workspaceId: owners.get(id) ?? 'a', id },
      groupId: `subject-${id}`,
      expireInSeconds: 300,
      heartbeatSeconds: null,
      signal: new AbortController().signal,
    })),
  );
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  vi.unstubAllEnvs();
});

async function start(job: JobDefinition<z.infer<typeof payload>>) {
  const db = { tenant: async (_workspace: string, run: (tx: unknown) => unknown) => run({}) };
  const worker = createWorker({
    connectionString: 'unused',
    db: db as TenantDb,
    jobs: [job as JobDefinition<never>],
  });
  workers.push(worker);
  await worker.start();
  const [, options, callback] = native.work.mock.lastCall as unknown as [
    string,
    {
      fetch(options: FetchOptions): Promise<Job<unknown>[]>;
      batchSize: number;
      groupConcurrency: number;
    },
    (rows: Job<unknown>[]) => Promise<JobResult[]>,
  ];
  const take = () =>
    options.fetch({ batchSize: options.batchSize, groupConcurrency: options.groupConcurrency });
  return { worker, take, callback };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('inbound fetch ownership and batch lifecycle', () => {
  it.each(['prepareBatch', 'withSpan', 'handleBatch'])(
    'releases every claim when %s throws before runRow handling',
    async (where) => {
      const fail = () => {
        throw new Error('setup failed');
      };
      const job =
        where === 'handleBatch'
          ? defineJob({ ...base, work: { ...base.work, batchSize: 16 }, runBatch: async () => {} })
          : defineSystemJob({
              ...base,
              ...(where === 'prepareBatch' ? { prepareBatch: fail } : {}),
            });
      const f = await start(job);
      if (where !== 'prepareBatch') vi.mocked(withSpan).mockImplementation(fail);
      // More than the eight slots: no setup failure may consume a slot forever.
      for (let n = 0; n < 12; n++) {
        const rows = await f.take();
        expect(rows.length).toBeGreaterThan(0);
        await expect(f.callback(rows)).rejects.toThrow('setup failed');
      }
      expect((await f.take()).length).toBeGreaterThan(0);
    },
  );

  it('simulates P12 merge-on: eight contended fetches of 16 subjects, one slot per fetch until every row settles', async () => {
    vi.stubEnv('OCMGR_INBOUND_MERGE', 'on');
    const last = gate();
    const started = gate();
    const prepareBatch = vi.fn((rows: z.infer<typeof payload>[]) => {
      expect(new Set(rows.map((row) => row.workspaceId)).size).toBe(1);
      expect(rows).toHaveLength(16);
      // Merge-style work plus a per-job remainder: the final row holds the fetch.
      return async (row: z.infer<typeof payload>) => {
        if (row.id === rows.at(-1)?.id) {
          started.open();
          await last.promise;
        }
      };
    });
    const f = await start(
      defineSystemJob({
        ...base,
        work: {
          ...base.work,
          ...(process.env.OCMGR_INBOUND_MERGE === 'on'
            ? { batchSize: 16, burstWhenBatchFull: true }
            : {}),
        },
        prepareBatch,
      }),
    );
    const batches = await Promise.all(Array.from({ length: 8 }, f.take));
    expect(batches.map((rows) => rows.length)).toEqual(Array(8).fill(16));
    expect(
      batches.map((rows) => (rows[0]?.data as { workspaceId: string } | undefined)?.workspaceId),
    ).toEqual(['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b']);
    for (const rows of batches) expect(new Set(rows.map((row) => row.groupId)).size).toBe(16);
    expect(await f.take()).toEqual([]);
    const first = batches[0];
    if (!first) throw new Error('missing batch');
    const completion = f.callback(first);
    await started.promise;
    expect(await f.take()).toEqual([]);
    last.open();
    expect(await completion).toHaveLength(16);
    const replacement = await f.take();
    expect(replacement).toHaveLength(16);
    expect((replacement[0]?.data as { workspaceId: string } | undefined)?.workspaceId).toBe('a');
    expect(prepareBatch).toHaveBeenCalledTimes(1);
    for (const [, options] of native.fetch.mock.calls) {
      expect(options).toMatchObject({ batchSize: 16, groupConcurrency: 1 });
      expect(options.jobIds).toHaveLength(16);
    }
  });

  it('releases runBatch rows even though runRow skips them', async () => {
    const run = vi.fn();
    const runBatch = vi.fn(async () => {});
    const f = await start(
      defineJob({ ...base, work: { ...base.work, batchSize: 16 }, run, runBatch }),
    );
    for (let n = 0; n < 12; n++) {
      const rows = await f.take();
      expect(rows).toHaveLength(16);
      expect(await f.callback(rows)).toHaveLength(16);
    }
    expect(runBatch).toHaveBeenCalledTimes(12);
    expect(run).not.toHaveBeenCalled();
  });

  it('waits for other row handlers when one span setup rejects', async () => {
    const last = gate();
    const started = gate();
    const f = await start(
      defineSystemJob({
        ...base,
        work: { ...base.work, batchSize: 16 },
        prepareBatch: () => async () => {
          started.open();
          await last.promise;
        },
      }),
    );
    const batches = await Promise.all(Array.from({ length: 8 }, f.take));
    vi.mocked(withSpan).mockImplementationOnce(() => {
      throw new Error('span setup');
    });
    const first = batches[0];
    if (!first) throw new Error('missing batch');
    const completion = f.callback(first);
    const rejected = expect(completion).rejects.toThrow('span setup');
    await started.promise;
    expect(await f.take()).toEqual([]);
    last.open();
    await rejected;
    expect(await f.take()).toHaveLength(16);
  });

  it.each(['beginStop', 'stop'] as const)(
    'clears claims at %s and prevents later fetches, including an in-flight fetch',
    async (method) => {
      const f = await start(defineSystemJob(base));
      const rows = await f.take();
      const delayed = gate();
      const started = gate();
      const fetch = native.fetch.getMockImplementation();
      if (!fetch) throw new Error('missing fetch');
      native.fetch.mockImplementationOnce(async (...args) => {
        started.open();
        await delayed.promise;
        return fetch(...args);
      });
      const pending = f.take();
      await started.promise;
      await f.worker[method]();
      delayed.open();
      await pending;
      await f.callback(rows);
      const calls = native.fetch.mock.calls.length;
      expect(await f.take()).toEqual([]);
      expect(native.fetch).toHaveBeenCalledTimes(calls);
    },
  );

  it('expires a fetch never handed to the callback, using the batch maximum expiry', async () => {
    let time = 0;
    const boss = {
      fetch: native.fetch,
      getDb: () => ({ executeSql: native.executeSql }),
    } as unknown as PgBoss;
    const fair = createInboundFairShare(boss, 'pgboss', 8, 0, () => time);
    const batches = await Promise.all(
      Array.from({ length: 8 }, () => fair.fetch({ batchSize: 16 })),
    );
    expect(batches.flat()).toHaveLength(128);
    time = 300_000;
    expect(await fair.fetch({ batchSize: 16 })).toEqual([]);
    time = 301_000;
    expect(await fair.fetch({ batchSize: 16 })).toHaveLength(16);
    fair.stop();
  });

  it('keeps the cached solo path parallel with 16 rows per slot and no admission query', async () => {
    native.executeSql.mockResolvedValue({ rows: [{ workspace: 'a' }] });
    native.fetch.mockImplementation(async (_name: string, options: FetchOptions) =>
      Array.from({ length: options.batchSize ?? 1 }, () => ({
        id: String(++sequence),
        data: { workspaceId: 'a' },
        expireInSeconds: 300,
      })),
    );
    const boss = {
      fetch: native.fetch,
      getDb: () => ({ executeSql: native.executeSql }),
    } as unknown as PgBoss;
    const fair = createInboundFairShare(boss, 'pgboss', 8, 1, () => 0);
    const batches = await Promise.all(
      Array.from({ length: 8 }, () => fair.fetch({ batchSize: 16 })),
    );
    expect(batches.flat()).toHaveLength(128);
    expect(native.executeSql).toHaveBeenCalledTimes(1);
    expect(await fair.fetch({ batchSize: 16 })).toEqual([]);
    const first = batches[0];
    if (!first) throw new Error('missing batch');
    for (const row of first.slice(0, -1)) fair.release(row.id, row);
    expect(await fair.fetch({ batchSize: 16 })).toEqual([]);
    for (const row of first) fair.release(row.id, row);
    expect(await fair.fetch({ batchSize: 16 })).toHaveLength(16);
    expect(native.executeSql).toHaveBeenCalledTimes(1);
    expect(native.fetch.mock.calls.every(([, options]) => options.jobIds === undefined)).toBe(true);
    fair.stop();
  });

  it('retains a mixed-expiry batch until its longest pg-boss expiry', async () => {
    let time = 0;
    native.executeSql.mockResolvedValue({ rows: [{ workspace: 'a' }] });
    native.fetch.mockImplementation(async () =>
      [1, 3].map((expireInSeconds) => ({
        id: String(++sequence),
        data: { workspaceId: 'a' },
        expireInSeconds,
      })),
    );
    const boss = {
      fetch: native.fetch,
      getDb: () => ({ executeSql: native.executeSql }),
    } as unknown as PgBoss;
    const fair = createInboundFairShare(boss, 'pgboss', 1, 0, () => time);
    expect(await fair.fetch({ batchSize: 2 })).toHaveLength(2);
    time = 2000;
    expect(await fair.fetch({ batchSize: 2 })).toEqual([]);
    time = 4000;
    expect(await fair.fetch({ batchSize: 2 })).toHaveLength(2);
    fair.stop();
  });

  it('old completion cannot release a newer attempt with the same receipt job ID', async () => {
    let time = 0;
    native.executeSql.mockResolvedValue({ rows: [{ workspace: 'a' }] });
    native.fetch.mockImplementation(async () => [
      { id: 'retry', data: { workspaceId: 'a' }, expireInSeconds: 1 },
    ]);
    const boss = {
      fetch: native.fetch,
      getDb: () => ({ executeSql: native.executeSql }),
    } as unknown as PgBoss;
    const fair = createInboundFairShare(boss, 'pgboss', 1, 0, () => time);
    const [old] = await fair.fetch({});
    time = 2000;
    const [retry] = await fair.fetch({});
    fair.release('retry', old);
    expect(await fair.fetch({})).toEqual([]);
    fair.release('retry', retry);
    expect(await fair.fetch({})).toHaveLength(1);
    fair.stop();
  });

  it('retires a native retry that arrives before its previous local batch deadline', async () => {
    native.executeSql.mockResolvedValue({ rows: [{ workspace: 'a' }] });
    const old = { id: 'retry', data: { workspaceId: 'a' }, expireInSeconds: 1 } as Job<unknown>;
    const retry = { ...old };
    native.fetch.mockResolvedValueOnce([old]).mockResolvedValueOnce([retry]);
    const boss = {
      fetch: native.fetch,
      getDb: () => ({ executeSql: native.executeSql }),
    } as unknown as PgBoss;
    const fair = createInboundFairShare(boss, 'pgboss', 2, 0, () => 0);
    expect(await fair.fetch({})).toEqual([old]);
    expect(await fair.fetch({})).toEqual([retry]);
    fair.release('retry', old);
    const extra = await fair.fetch({});
    expect(extra).toHaveLength(1);
    expect(await fair.fetch({})).toEqual([]);
    fair.release('retry', retry);
    expect(await fair.fetch({})).toHaveLength(1);
    fair.stop();
  });

  it('records contended admission and lost native claims without workspace labels', async () => {
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    try {
      const f = await start(defineSystemJob(base));
      native.fetch.mockResolvedValueOnce([]);
      expect(await f.take()).toHaveLength(1);
      expect(
        record.mock.calls.filter(([name]) => name === 'datum.inbound.fairshare.contended'),
      ).toEqual([['datum.inbound.fairshare.contended', 1, {}]]);
      expect(
        record.mock.calls.filter(([name]) => name === 'datum.inbound.fairshare.claim_lost'),
      ).toEqual([['datum.inbound.fairshare.claim_lost', 1, {}]]);
    } finally {
      reset();
    }
  });

  it('bounds multi-head discovery by batch size while keeping one candidate per idle subject', () => {
    const sql = inboundWorkspaceHeadsSql('pgboss', 16);
    expect(sql).toContain("coalesce(group_id, '') > s.subject");
    expect(sql.indexOf('runnable AS MATERIALIZED')).toBeLessThan(sql.indexOf('SELECT j.id'));
    expect(sql).toContain(
      "ORDER BY coalesce(data->>'workspaceId', ''), coalesce(group_id, ''), j.start_after, j.id LIMIT 1",
    );
    expect(sql).toMatch(/LIMIT 16\s+\) head$/);
    for (const limit of [0, -1, 1.5, Infinity])
      expect(() => inboundWorkspaceHeadsSql('pgboss', limit)).toThrow();
  });
});
