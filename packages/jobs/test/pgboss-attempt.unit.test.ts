import { randomUUID } from 'node:crypto';
import { currentJobAttempt } from '@ocmgr/db';
import type { Job, JobWithMetadata, PgBoss } from 'pg-boss';
import { getConfig } from 'pg-boss/dist/attorney.js';
import Manager from 'pg-boss/dist/manager.js';
import { describe, expect, it, vi } from 'vitest';
import {
  fenceBackfillQueueWrites,
  runBackfillAttempt,
  startBackfillHeartbeatMonitor,
} from '../src/backfill-attempt.js';

// Exercise the installed lifecycle patch, including code outside the handler.
// Only SQL is fake; the actual Manager and Worker own timers and settlement.
describe('pg-boss backfill attempt scope', () => {
  it.each(['completed', 'failed', 'deadletter', 'timeout', 'shutdown'] as const)(
    'carries the fetched token through heartbeat and %s',
    async (outcome) => {
      const name = 'ingest.backfill_page';
      const row = {
        id: randomUUID(),
        name,
        data: {},
        expireInSeconds: 1,
        // A synthetic fetch bypasses queue validation for a fast timer test.
        heartbeatSeconds: 0.02,
        retryCount: 7,
        attemptStartedOn: '2026-12-15 12:34:56.123456+00',
      } as JobWithMetadata;
      const calls: { text: string; id?: string; retryCount?: number }[] = [];
      const executeSql = vi.fn(async (text: string) => {
        const token = currentJobAttempt()?.token;
        calls.push({ text, ...(token ? { id: token.id, retryCount: token.retryCount } : {}) });
        return { rows: [{ count: '1' }] };
      });
      const manager = new Manager({ executeSql }, getConfig({}));
      manager.queues = { [name]: { table: 'job_common' } } as unknown as Manager['queues'];
      const pending: Job[] = [row];
      vi.spyOn(manager, 'fetch').mockImplementation(async () => pending.splice(0));
      const errors: unknown[] = [];
      manager.on('error', (error) => errors.push(error));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      try {
        await manager.work(
          name,
          {
            batchSize: 1,
            includeMetadata: true,
            perJobResults: true,
            pollingIntervalSeconds: 20,
            runWithJob: runBackfillAttempt('pgboss', name, () => {}),
          },
          async () => {
            expect(currentJobAttempt()?.token.startedOn).toBe(row.attemptStartedOn);
            entered = true;
            await gate;
            return [
              {
                id: row.id,
                status: outcome === 'deadletter' || outcome === 'failed' ? outcome : 'completed',
              },
            ];
          },
        );
        await vi.waitFor(() => expect(entered).toBe(true));
        await vi.waitFor(() =>
          expect(calls.some((call) => call.text.includes('SET heartbeat_on'))).toBe(true),
        );
        if (outcome === 'shutdown') await manager.failWip();
        else if (outcome !== 'timeout') release();
        await vi.waitFor(
          () =>
            expect(
              calls.some((call) =>
                call.text.includes(
                  outcome === 'completed' ? 'completed_on = now()' : 'deleted_jobs AS',
                ),
              ),
            ).toBe(true),
          { timeout: 2_000 },
        );
        expect(calls.every((call) => call.id === row.id && call.retryCount === 7)).toBe(true);
        expect(currentJobAttempt()).toBeUndefined();
      } finally {
        release();
        await manager.offWork(name);
      }
      expect(errors).toEqual([]);
    },
  );

  it('refuses a work configuration that could settle more than one attempt in a scope', async () => {
    const manager = new Manager({ executeSql: async () => ({ rows: [] }) }, getConfig({}));
    await expect(
      manager.work(
        'ingest.backfill_page',
        {
          batchSize: 2,
          includeMetadata: true,
          runWithJob: runBackfillAttempt('pgboss', 'ingest.backfill_page', () => {}),
        },
        async () => {},
      ),
    ).rejects.toThrow('single-job metadata');
  });

  it('runs only backfill heartbeat expiry, coalesces slow passes and drains on stop', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const pending = new Promise<{ rows: unknown[] }>((resolve) => {
      release = () => resolve({ rows: [] });
    });
    const executeSql = vi.fn((_sql: string) => pending);
    const getQueue = vi.fn(async () => ({ table: 'job_common' }));
    const boss = { getDb: () => ({ executeSql }), getQueue } as unknown as PgBoss;
    let stop = async () => {};
    try {
      stop = await startBackfillHeartbeatMonitor(
        boss,
        'pgboss',
        ['ingest.backfill_page', 'piece.backfill', 'match.identity'],
        vi.fn(),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(executeSql).toHaveBeenCalledOnce();
      const sql = executeSql.mock.calls[0]?.[0];
      expect(sql).toContain('heartbeat_on + heartbeat_seconds');
      expect(sql).toContain('ingest.backfill_page');
      expect(sql).toContain('piece.backfill');
      expect(sql).not.toContain('match.identity');
      expect(sql).not.toContain('queued_count');
      expect(getQueue).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(executeSql).toHaveBeenCalledOnce();
      let stopped = false;
      const draining = stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      release();
      await draining;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(executeSql).toHaveBeenCalledOnce();
    } finally {
      release();
      await stop();
      vi.useRealTimers();
    }
  });

  it('checks the fence and queue write on one client, rolling back a refused write', async () => {
    let current = true;
    const query = vi.fn(async (text: string) => ({
      rows: text.includes('for update') ? (current ? [{ id: 'job' }] : []) : [{ count: '1' }],
    }));
    const release = vi.fn();
    const unfenced = vi.fn(async (_text: string, _values?: unknown[]) => ({ rows: [] }));
    const adapter = { executeSql: unfenced, pool: { connect: async () => ({ query, release }) } };
    fenceBackfillQueueWrites({ getDb: () => adapter } as unknown as PgBoss);
    const row = {
      id: randomUUID(),
      retryCount: 2,
      attemptStartedOn: '2026-12-15 12:00:00.000123+00',
    } as JobWithMetadata;
    const refused = vi.fn();
    const run = runBackfillAttempt('pgboss', 'ingest.backfill_page', refused);
    await run(row, () => adapter.executeSql('queue mutation'));
    expect(query.mock.calls.map(([text]) => text)).toEqual([
      'BEGIN',
      expect.stringContaining('for update'),
      'queue mutation',
      'COMMIT',
    ]);
    expect(release).toHaveBeenLastCalledWith(false);
    expect(unfenced).not.toHaveBeenCalled();
    query.mockClear();
    current = false;
    await run(row, () => adapter.executeSql('must not run'));
    expect(query.mock.calls.map(([text]) => text)).toEqual([
      'BEGIN',
      expect.stringContaining('for update'),
      'ROLLBACK',
    ]);
    expect(refused).toHaveBeenCalledWith(
      'jobs: stale backfill attempt refused',
      expect.objectContaining({ retry_count: 2 }),
    );
    expect(release).toHaveBeenLastCalledWith(false);
    await adapter.executeSql('outside backfill');
    expect(unfenced).toHaveBeenCalledOnce();
  });
});
