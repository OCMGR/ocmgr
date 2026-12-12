import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { checkEnv } from '../src/doctor/env.js';
import { drainSeconds, waitForDrain } from '../src/shutdown.js';

afterEach(() => vi.useRealTimers());

it.each(['SIGINT', 'SIGTERM'])(
  'withdraws readiness first and serves through the window on %s',
  async (signal) => {
    vi.useFakeTimers();
    const signals = new EventEmitter();
    const readiness = { draining: false };
    const order: string[] = [];
    const done = vi.fn();
    const stopped = waitForDrain({
      signals,
      readiness,
      drainMs: 12_000,
      beginStop: () => {
        expect(readiness.draining).toBe(true);
        order.push('worker');
      },
      log: () => order.push('log'),
    }).then(done);
    signals.emit(signal);
    expect(order).toEqual(['worker', 'log']);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    expect(done).toHaveBeenCalledOnce();
    expect(signals.listenerCount(signal)).toBe(0);
  },
);

it.each([
  ['SIGTERM', 'SIGTERM'],
  ['SIGINT', 'SIGINT'],
  ['SIGTERM', 'SIGINT'],
])('short-circuits %s with %s', async (first, second) => {
  vi.useFakeTimers();
  const signals = new EventEmitter();
  const beginStop = vi.fn();
  const stopped = waitForDrain({
    signals,
    readiness: { draining: false },
    drainMs: 12_000,
    beginStop,
    log: vi.fn(),
  });
  signals.emit(first);
  await vi.advanceTimersByTimeAsync(100);
  signals.emit(second);
  await stopped;
  expect(beginStop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(signals.eventNames()).toEqual([]);
});

it('closes immediately with zero and validates the same bounds as doctor', async () => {
  vi.useFakeTimers();
  const signals = new EventEmitter();
  const stopped = waitForDrain({
    signals,
    readiness: { draining: false },
    drainMs: 0,
    beginStop: vi.fn(),
    log: vi.fn(),
  });
  signals.emit('SIGINT');
  await stopped;
  expect(vi.getTimerCount()).toBe(0);
  expect(drainSeconds({}, false)).toBe(12);
  expect(drainSeconds({}, true)).toBe(0);
  expect(drainSeconds({ OCMGR_DRAIN_SECONDS: '12' }, true)).toBe(12);
  for (const value of ['0', '30'])
    expect(drainSeconds({ OCMGR_DRAIN_SECONDS: value }, false)).toBe(Number(value));
  for (const value of ['-1', '31', '1.5', 'no']) {
    expect(() => drainSeconds({ OCMGR_DRAIN_SECONDS: value }, false)).toThrow();
    expect(
      checkEnv({ DATABASE_URL: 'postgres://u:p@localhost/db', OCMGR_DRAIN_SECONDS: value }).ok,
    ).toBe(false);
  }
});
