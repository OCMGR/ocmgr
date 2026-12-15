import { afterEach, expect, it, vi } from 'vitest';
import { createJobWaker } from '../src/notify.js';

vi.mock('@ocmgr/telemetry', () => ({ recordMetric: vi.fn() }));
afterEach(() => vi.useRealTimers());

it('coalesces per queue and keeps a trailing wake for commits after the first send', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => {});
  const waker = createJobWaker(100);
  const wake = (queue = 'match.identity') => waker.request(queue, send, vi.fn());
  const first = wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(1);
  await first;
  const pending = [wake(), wake(), wake()];
  await vi.advanceTimersByTimeAsync(99);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await Promise.all(pending);
  expect(send).toHaveBeenCalledTimes(2);
  await wake('ingest.inbound');
  expect(send).toHaveBeenCalledTimes(3);
});

it('zero sends once per committed request and swallows notification failures', async () => {
  const send = vi.fn(async () => {
    throw new Error('offline');
  });
  const log = vi.fn();
  const waker = createJobWaker(0);
  await Promise.all([waker.request('q', send, log), waker.request('q', send, log)]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledTimes(2);
});

it('counts sent wakes and requests folded into a pending wake', async () => {
  const { recordMetric } = await import('@ocmgr/telemetry');
  vi.mocked(recordMetric).mockClear();
  vi.useFakeTimers();
  const waker = createJobWaker(100);
  const send = vi.fn(async () => {});
  await waker.request('q', send, vi.fn());
  const pending = [waker.request('q', send, vi.fn()), waker.request('q', send, vi.fn())];
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all(pending);
  expect(recordMetric).toHaveBeenCalledWith('datum.jobs.notify_sent', 1, { queue: 'q' });
  expect(
    vi.mocked(recordMetric).mock.calls.filter(([name]) => name === 'datum.jobs.notify_sent'),
  ).toHaveLength(2);
  expect(
    vi.mocked(recordMetric).mock.calls.filter(([name]) => name === 'datum.jobs.notify_coalesced'),
  ).toHaveLength(1);
});

it('retains a trailing wake while an earlier notification is still in flight', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const send = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const waker = createJobWaker(100);
  const first = waker.request('q', send, vi.fn());
  const releaseFirst = release;
  const second = waker.request('q', send, vi.fn());
  await vi.advanceTimersByTimeAsync(100);
  expect(send).toHaveBeenCalledTimes(2);
  releaseFirst();
  release();
  await Promise.all([first, second]);
});

it('shares the process limiter between enqueue handles and isolates database targets', async () => {
  const { installJobNotifier } = await import('../src/notify.js');
  vi.useFakeTimers();
  const make = (target: string) => {
    const executeSql = vi.fn(async () => ({ rows: [] }));
    const boss = { getDb: () => ({ executeSql }) } as unknown as import('pg-boss').PgBoss;
    const notifier = installJobNotifier(boss, target, 'pgboss', vi.fn());
    return { executeSql, ...notifier };
  };
  const first = make('same-database');
  const second = make('same-database');
  const other = make('other-database');
  first.request('q');
  second.request('q');
  first.request('q');
  other.request('q');
  expect(first.executeSql).toHaveBeenCalledTimes(1);
  expect(second.executeSql).not.toHaveBeenCalled();
  expect(other.executeSql).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all([first.drain(), second.drain(), other.drain()]);
  expect(second.executeSql).toHaveBeenCalledTimes(1);
  expect(first.executeSql.mock.calls[0]).toEqual([
    'select pg_notify($1, $2)',
    ['pgboss_454650302e472074f72063fd', 'q'],
  ]);
});

it('flushes shared trailing wakes on shutdown without waiting for the timer or duplicating sends', async () => {
  const { installJobNotifier } = await import('../src/notify.js');
  vi.useFakeTimers();
  const send = vi.fn(async () => ({ rows: [] }));
  const make = () =>
    installJobNotifier(
      { getDb: () => ({ executeSql: send }) } as unknown as import('pg-boss').PgBoss,
      'draining-target',
      'pgboss',
      vi.fn(),
    );
  const a = make();
  const b = make();
  a.request('closing');
  a.request('closing');
  b.request('closing');
  b.request('other');
  b.request('other');
  expect(send).toHaveBeenCalledTimes(2);
  const drained = a.drain();
  expect(send).toHaveBeenCalledTimes(3);
  await drained;
  await b.drain();
  expect(send).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1000);
  expect(send).toHaveBeenCalledTimes(4);
});
