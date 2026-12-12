import { afterEach, expect, it, vi } from 'vitest';
import {
  PIECE_ADMISSION_WAIT_MS,
  PIECE_JOB_ADMISSION_MS,
  PIECE_READ_DEADLINE_MS,
  PIECE_WEBHOOK_ADMISSION_MS,
  PIECE_WEBHOOK_READ_DEADLINE_MS,
  PieceCapacity,
} from '../src/capacity.js';

afterEach(() => vi.useRealTimers());

it('admits one caller and hands the slot to queued callers in FIFO order', async () => {
  const capacity = new PieceCapacity();
  const first = await capacity.acquire();
  const order: number[] = [];
  const second = capacity.acquire().then((release) => {
    order.push(2);
    return release;
  });
  const third = capacity.acquire().then((release) => {
    order.push(3);
    return release;
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  first?.();
  const releaseSecond = await second;
  expect(order).toEqual([2]);
  first?.(); // Releasing twice must not admit a second concurrent caller.
  await Promise.resolve();
  expect(order).toEqual([2]);
  releaseSecond?.();
  (await third)?.();
  expect(order).toEqual([2, 3]);
  expect(await capacity.acquire()).toBeTypeOf('function');
});

it('bounds pending callers, expires them and removes cancelled waiters without starving the next', async () => {
  vi.useFakeTimers();
  const capacity = new PieceCapacity(2, 100);
  const active = await capacity.acquire();
  const abort = new AbortController();
  const cancelled = capacity.acquire(abort.signal);
  const expired = capacity.acquire();
  expect(await capacity.acquire()).toBeNull();
  abort.abort();
  expect(await cancelled).toBeNull();
  const next = capacity.acquire();
  await vi.advanceTimersByTimeAsync(100);
  expect(await expired).toBeNull();
  expect(await next).toBeNull();
  active?.();
  const recovered = await capacity.acquire();
  expect(recovered).toBeTypeOf('function');
  recovered?.();
  expect(vi.getTimerCount()).toBe(0);
});

it('never admits an already cancelled caller and gives an abandoned position to the next waiter', async () => {
  const capacity = new PieceCapacity();
  const aborted = AbortSignal.abort();
  expect(await capacity.acquire(aborted)).toBeNull();
  const active = await capacity.acquire();
  const controller = new AbortController();
  const cancelled = capacity.acquire(controller.signal);
  const next = capacity.acquire();
  controller.abort();
  active?.();
  expect(await cancelled).toBeNull();
  (await next)?.();
});

it('honours a longer wait for a caller whose job can afford to outlast the holder', async () => {
  vi.useFakeTimers();
  const capacity = new PieceCapacity();
  const holder = await capacity.acquire();
  const short = capacity.acquire();
  const long = capacity.acquire(undefined, PIECE_JOB_ADMISSION_MS);
  let shortAnswer: unknown = 'pending';
  void short.then((release) => {
    shortAnswer = release;
  });
  await vi.advanceTimersByTimeAsync(PIECE_ADMISSION_WAIT_MS - 1);
  expect(shortAnswer).toBe('pending');
  await vi.advanceTimersByTimeAsync(1);
  expect(shortAnswer).toBeNull();
  await vi.advanceTimersByTimeAsync(PIECE_READ_DEADLINE_MS - PIECE_ADMISSION_WAIT_MS);
  holder?.();
  const admitted = await long;
  expect(admitted).toBeTypeOf('function');
  admitted?.();
  expect(vi.getTimerCount()).toBe(0);
});

it('fits each job budget and its longest child inside the job that spends it', () => {
  expect(PIECE_JOB_ADMISSION_MS + PIECE_READ_DEADLINE_MS).toBeLessThan(900_000);
  expect(PIECE_WEBHOOK_ADMISSION_MS + PIECE_WEBHOOK_READ_DEADLINE_MS).toBeLessThan(300_000);
});
