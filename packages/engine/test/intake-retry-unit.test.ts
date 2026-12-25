import { describe, expect, it, vi } from 'vitest';
import { classifyError, transientDatabaseError } from '../src/errors.js';
import {
  IntakeDeadline,
  IntakeUnavailableError,
  intakeRetry,
  intakeRetryBudget,
  withIntakeDeadline,
} from '../src/intake-retry.js';

function clock(budgetMs = 6_000) {
  let time = 0;
  const sleeps: number[] = [];
  const retry = intakeRetry({
    budgetMs,
    now: () => time,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  });
  return {
    retry,
    sleeps,
    time: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
describe('intake database retries', () => {
  it.each([
    '57P01',
    '57P02',
    '57P03',
    '25006',
    '08006',
    '08001',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
  ])('retries %s through a wrapped error', async (code) => {
    const failure = new Error('wrapped', {
      cause: Object.assign(new Error('private SQL'), { code }),
    });
    const commit = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue('receipt');
    const c = clock();
    expect(await c.retry(commit)).toBe('receipt');
    expect(commit).toHaveBeenCalledTimes(2);
    expect(c.sleeps).toEqual([75]);
  });
  it.each([
    'Connection terminated',
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'Client has encountered a connection error and is not queryable',
    'Client was closed and is not queryable',
  ])('recognises %s', (message) => {
    expect(transientDatabaseError(new Error(message))).toBe(true);
  });
  // drizzle answers a failed statement or COMMIT with ROLLBACK on the same dead
  // client, and throws the ROLLBACK's failure instead (g3 load test, 01:09 and 21:19).
  const rollbackOnDeadClient = () =>
    new Error('Failed query: rollback\nparams: ', {
      cause: new Error('Client has encountered a connection error and is not queryable'),
    });
  it('retries a commit whose lost session drizzle reports as a failed rollback', async () => {
    const commit = vi
      .fn()
      .mockRejectedValueOnce(rollbackOnDeadClient())
      .mockResolvedValue('receipt');
    const c = clock();
    expect(await c.retry(commit)).toBe('receipt');
    expect(commit).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['a failed rollback on a dead client', rollbackOnDeadClient(), undefined],
    ['an exhausted pool checkout', new Error('timeout exceeded when trying to connect'), undefined],
    [
      'a reset socket',
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      undefined,
    ],
    [
      'an administrator shutdown',
      Object.assign(new Error('terminating'), { code: '57P01' }),
      '57P01',
    ],
    ['a write after failover', Object.assign(new Error('read-only'), { code: '25006' }), '25006'],
    ['too many connections', Object.assign(new Error('too many'), { code: '53300' }), '53300'],
    ['a statement timeout', Object.assign(new Error('canceling'), { code: '57014' }), '57014'],
  ])('classifies %s as DATABASE with a retry delay', (_name, error, pgCode) => {
    expect(classifyError(error)).toMatchObject({
      kind: 'database_unreachable',
      code: 'DATABASE',
      details: { retryAfterSeconds: 5, ...(pgCode ? { pgCode } : {}) },
    });
  });
  it('gives no retry delay to a database failure that waiting cannot fix', () => {
    const missing = classifyError(Object.assign(new Error('relation'), { code: '42P01' }));
    expect(missing).toMatchObject({ kind: 'migrations_missing', code: 'DATABASE' });
    expect(missing.details).toEqual({ pgCode: '42P01' });
    // A wrong database name or login is not a missing migration.
    for (const [code, message] of [
      ['3D000', 'database "nosuchdb" does not exist'],
      ['28000', 'role "nobody" does not exist'],
    ])
      expect(classifyError(Object.assign(new Error(message), { code }))).toMatchObject({
        kind: 'database_unreachable',
        code: 'DATABASE',
      });
    expect(classifyError(new Error('Failed query: select 1')).code).toBe('INTERNAL');
  });
  it.each(['23505', '42501', '22P02'])('does not retry permanent SQLSTATE %s', async (code) => {
    const error = Object.assign(new Error('failed'), { code });
    const commit = vi.fn().mockRejectedValue(error);
    const c = clock();
    await expect(c.retry(commit)).rejects.toBe(error);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(c.sleeps).toEqual([]);
  });
  it('exhausts one shared budget and exposes a safe retryable error', async () => {
    const c = clock();
    const commit = vi.fn().mockRejectedValue(new Error('Connection terminated'));
    await expect(c.retry(commit)).rejects.toMatchObject({ code: 'DATABASE', retryAfterSeconds: 5 });
    expect(c.time()).toBe(5_900);
    expect(c.sleeps.slice(0, 4)).toEqual([75, 150, 300, 600]);
    expect(Math.max(...c.sleeps)).toBeLessThanOrEqual(2000);
    await expect(c.retry(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
    expect(c.time()).toBe(5_900);
  });
  it('counts time spent in the transaction and never overlaps attempts', async () => {
    const c = clock(1000);
    const commit = vi.fn(async () => {
      c.advance(1200);
      throw new Error('Connection terminated');
    });
    await expect(c.retry(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(c.sleeps).toEqual([]);
  });
  it('does not start a first or later-stage attempt without time to finish', async () => {
    const c = clock();
    const commit = vi.fn().mockResolvedValue('receipt');
    expect(await c.retry(commit)).toBe('receipt');
    c.advance(5850); // Only 50ms of work time remains; preserve the response margin.
    await expect(c.retry(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
    expect(commit).toHaveBeenCalledTimes(1);
    const lateFirst = clock();
    lateFirst.advance(6000);
    await expect(lateFirst.retry(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
    expect(commit).toHaveBeenCalledTimes(1);
  });
  it('shares admission time with slot waiting and separately constructed retry stages', async () => {
    let time = 0;
    const deadline = new IntakeDeadline(6000, () => time);
    expect(deadline.slotWaitMs()).toBe(1000);
    expect(deadline.slotWaitMs(10_000)).toBe(5800);
    await withIntakeDeadline(deadline, async () => {
      time += 1000; // #485's wait consumes this object, rather than starting a new budget.
      expect(deadline.remainingMs()).toBe(4900);
      expect(await intakeRetry()(async () => 'loaded')).toBe('loaded');
      time += 4850;
      expect(deadline.slotWaitMs(10_000)).toBe(0);
      const commit = vi.fn();
      await expect(intakeRetry()(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
      expect(commit).not.toHaveBeenCalled();
    });
  });
  it('zero disables retries but still bounds the first attempt', async () => {
    const c = clock(0);
    const commit = vi.fn().mockRejectedValue(new Error('Connection terminated'));
    await expect(c.retry(commit)).rejects.toBeInstanceOf(IntakeUnavailableError);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(c.sleeps).toEqual([]);
  });
  it('returns the original durable receipt after an uncertain commit', async () => {
    const receipts = new Map<string, string>();
    let attempts = 0;
    const result = await clock().retry(async () => {
      const duplicate = receipts.has('workspace/connection/event');
      if (!duplicate) receipts.set('workspace/connection/event', 'receipt-id');
      if (++attempts === 1) throw new Error('Connection terminated');
      return { id: receipts.get('workspace/connection/event'), duplicate };
    });
    expect(result).toEqual({ id: 'receipt-id', duplicate: true });
    expect(receipts.size).toBe(1);
  });
  it('bounds configuration, with a zero-budget opt-out', () => {
    expect(intakeRetryBudget({})).toBe(6_000);
    expect(intakeRetryBudget({ OCMGR_INTAKE_DB_RETRY_MS: '999999' })).toBe(8_000);
    expect(intakeRetryBudget({ OCMGR_INTAKE_DB_RETRY_MS: '-1' })).toBe(0);
    expect(intakeRetryBudget({ OCMGR_INTAKE_DB_RETRY_MS: 'bad' })).toBe(6_000);
  });
});
