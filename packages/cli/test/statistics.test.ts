import * as db from '@ocmgr/db';
import pg from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { statisticsRefreshJob } from '../src/statistics.js';

const job = statisticsRefreshJob({ connectionString: 'postgres://nowhere/none' });
const ctx = {
  jobId: 'test',
  jobName: job.name,
  db: undefined as never,
  now: () => new Date(),
  log: vi.fn(),
  enqueue: async () => null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('survives a lost session on the statistics pool and fails the job', async () => {
  const lost = Object.assign(new Error('connection lost'), { code: '57P01' });
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.spyOn(db, 'refreshStatistics').mockImplementationOnce(async (pool) => {
    const client = new pg.Client();
    pool.emit('connect', client);
    expect(() => client.emit('error', lost)).not.toThrow();
    expect(() => pool.emit('error', lost, client)).not.toThrow();
    throw lost;
  });
  await expect(job.run({}, ctx)).rejects.toBe(lost);
  expect(write).toHaveBeenCalledWith(expect.stringContaining('57P01'));
});

it('does not complete a cancelled statistics pass after refreshing only the first table', async () => {
  const stop = new AbortController();
  vi.spyOn(db, 'refreshStatistics').mockImplementationOnce(async () => {
    stop.abort();
    return ['public.members'];
  });
  await expect(job.run({}, { ...ctx, signal: stop.signal })).rejects.toBe(stop.signal.reason);
  expect(ctx.log).not.toHaveBeenCalled();
});

it('logs the failed tables before the worker sanitises the error', async () => {
  const tables = ['public.members (permission denied)'];
  const log = vi.fn();
  vi.spyOn(db, 'refreshStatistics').mockImplementationOnce(async (_pool, options) => {
    options?.onFailure?.(tables);
    throw new Error('ANALYZE failed');
  });
  await expect(job.run({}, { ...ctx, log })).rejects.toThrow('ANALYZE failed');
  expect(log).toHaveBeenCalledWith('database statistics refresh failed', { tables });
});
