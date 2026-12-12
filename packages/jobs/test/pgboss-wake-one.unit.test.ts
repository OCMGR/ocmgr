import { randomUUID } from 'node:crypto';
import type { Job, WorkOptions } from 'pg-boss';
import { getConfig } from 'pg-boss/dist/attorney.js';
import Manager from 'pg-boss/dist/manager.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Exercise the installed patch's real Manager/Worker loops; only database I/O is fake.
const QUEUE = 'test.wake-one';
const POLL_SECONDS = 20;
type Slot = Manager['workers'] extends Map<string, infer W> ? W : never;
const idle = (slot: Slot) => !!(slot as unknown as { loopDelayPromise: unknown }).loopDelayPromise;
const notified = (slot: Slot) => (slot as unknown as { beenNotified: boolean }).beenNotified;

async function until(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { interval: 5, timeout: 2_000 });
}

function jobs(count: number): Job[] {
  return Array.from({ length: count }, () => ({
    id: randomUUID(),
    name: QUEUE,
    data: {},
    expireInSeconds: 60,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  }));
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

async function fixture(batchSize = 2, options: WorkOptions = {}) {
  const executeSql = vi.fn(async () => ({ rows: [] }));
  const manager = new Manager({ executeSql }, getConfig({}));
  manager.queues = { [QUEUE]: { notify: true } } as unknown as Manager['queues'];
  manager.notifier = { available: true } as Manager['notifier'];
  const pending: Job[] = [];
  const errors: unknown[] = [];
  manager.on('error', (error) => errors.push(error));
  const fetch = vi
    .spyOn(manager, 'fetch')
    .mockImplementation(async () => pending.splice(0, batchSize));
  vi.spyOn(manager, 'complete').mockResolvedValue({ jobs: [], requested: 0, affected: 0 });
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const gate = { promise, resolve };
  const handler = vi.fn(async () => gate.promise);
  cleanup.push(async () => {
    gate.resolve();
    await manager.offWork(QUEUE);
    expect(errors).toEqual([]);
    expect(executeSql).not.toHaveBeenCalled();
  });
  await manager.work(
    QUEUE,
    { localConcurrency: 8, pollingIntervalSeconds: POLL_SECONDS, batchSize, ...options },
    handler,
  );
  const slots = [...manager.workers.values()];
  await until(() => slots.every(idle));
  expect(fetch).toHaveBeenCalledTimes(8);
  fetch.mockClear();
  return { manager, pending, fetch, handler, slots, gate };
}

describe('pg-boss wake-one patch', () => {
  it('fetches once for one job below batchSize, with eight idle slots', async () => {
    const f = await fixture();
    f.pending.push(...jobs(1));
    f.manager.notifyQueue(QUEUE);
    await until(() => f.handler.mock.calls.length === 1);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.slots.filter(idle)).toHaveLength(7);
    f.gate.resolve();
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['queue disabled', 'listener unavailable'])(
    'does not cascade a polling fetch with %s',
    async (mode) => {
      const f = await fixture(1);
      if (mode === 'queue disabled')
        f.manager.queues = { [QUEUE]: { notify: false } } as unknown as Manager['queues'];
      else f.manager.notifier = undefined;
      f.pending.push(...jobs(1));
      // Simulate a single worker's poll expiring.
      f.slots[0]?.notify();
      await until(() => f.handler.mock.calls.length === 1);
      expect(f.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('wakes an eligible worker in each registered priority range', async () => {
    const f = await fixture(2, { minPriority: 10 });
    await f.manager.work(
      QUEUE,
      { maxPriority: 9, localConcurrency: 2, pollingIntervalSeconds: POLL_SECONDS },
      f.handler,
    );
    const low = [...f.manager.workers.values()].filter((slot) => !f.slots.includes(slot));
    await until(() => low.every(idle));
    f.fetch.mockClear();
    const lowWakes = low.map((slot) => vi.spyOn(slot, 'notify'));
    f.manager.notifyQueue(QUEUE);
    await until(() => f.fetch.mock.calls.length === 2);
    expect(lowWakes.filter((wake) => wake.mock.calls.length === 1)).toHaveLength(1);
  });

  it('rotates idle slots round-robin and never wakes another queue', async () => {
    const f = await fixture();
    const wakes = f.slots.map((slot) => vi.spyOn(slot, 'notify'));
    f.manager.notifyQueue('test.other');
    expect(wakes.every((wake) => wake.mock.calls.length === 0)).toBe(true);
    for (let i = 0; i < 16; i++) {
      f.manager.notifyQueue(QUEUE);
      expect(wakes[i % 8]).toHaveBeenCalledTimes(Math.floor(i / 8) + 1);
      await until(() => f.fetch.mock.calls.length === i + 1 && f.slots.every(idle));
    }
    expect(wakes.every((wake) => wake.mock.calls.length === 2)).toBe(true);
  });

  it('reserves different slots for notifications delivered before aborted sleeps settle', async () => {
    const f = await fixture();
    const wakes = f.slots.map((slot) => vi.spyOn(slot, 'notify'));
    for (let i = 0; i < 16; i++) f.manager.notifyQueue(QUEUE);
    expect(wakes.every((wake) => wake.mock.calls.length === 1)).toBe(true);
    await until(() => f.fetch.mock.calls.length === 8 && f.slots.every(idle));
  });

  it.each([1, 2])(
    'cascades a folded 20-job notification before handlers finish (batchSize %i)',
    async (batchSize) => {
      const f = await fixture(batchSize);
      f.pending.push(...jobs(20));
      f.manager.notifyQueue(QUEUE);
      await until(() => f.handler.mock.calls.length === 8);
      expect(f.fetch).toHaveBeenCalledTimes(8);
      expect(f.slots.filter(idle)).toHaveLength(0);
      // Cascades must not mark busy slots, including their own caller.
      expect(f.slots.some(notified)).toBe(false);
    },
  );

  it('does one speculative empty fetch for one job at batchSize one', async () => {
    const f = await fixture(1);
    f.pending.push(...jobs(1));
    f.manager.notifyQueue(QUEUE);
    await until(() => f.fetch.mock.calls.length === 2 && f.slots.filter(idle).length === 7);
    expect(f.handler).toHaveBeenCalledTimes(1);
    f.gate.resolve();
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(2);
  });

  it('prefers an idle slot over a busy slot', async () => {
    const f = await fixture();
    f.pending.push(...jobs(1));
    f.manager.notifyQueue(QUEUE);
    await until(() => f.handler.mock.calls.length === 1);
    const busy = f.slots.find((slot) => !idle(slot));
    expect(busy).toBeDefined();
    f.manager.notifyQueue(QUEUE);
    await until(() => f.fetch.mock.calls.length === 2 && f.slots.filter(idle).length === 7);
    expect(f.slots.some(notified)).toBe(false);
  });

  it('flags only one busy slot and fetches again immediately when its handler finishes', async () => {
    const f = await fixture();
    // Eight short batches occupy every slot without causing cascades.
    for (let i = 0; i < 8; i++) {
      f.pending.push(...jobs(1));
      f.manager.notifyQueue(QUEUE);
      await until(() => f.handler.mock.calls.length === i + 1);
    }
    f.pending.push(...jobs(1));
    f.manager.notifyQueue(QUEUE);
    expect(f.slots.filter(notified)).toHaveLength(1);
    f.gate.resolve();
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(9);
    expect(f.handler).toHaveBeenCalledTimes(9);
  });

  it('does not select stopping or stopped slots', async () => {
    const f = await fixture();
    const first = f.slots[0];
    const second = f.slots[1];
    if (!first || !second) throw new Error('missing slots');
    await first.stop();
    const stopping = second.stop();
    f.manager.notifyQueue(QUEUE);
    await stopping;
    await until(() => f.fetch.mock.calls.length === 1 && f.slots.slice(2).every(idle));
    expect(notified(first)).toBe(false);
    expect(notified(second)).toBe(false);
  });

  it('keeps reconnect gap recovery waking every notify-enabled slot', async () => {
    const f = await fixture();
    f.manager.queues = { [QUEUE]: { notify: true } } as unknown as Manager['queues'];
    f.manager.forceFetchLnWorkers();
    expect(f.slots.every(notified)).toBe(true);
    await until(() => f.fetch.mock.calls.length === 8 && f.slots.every(idle));
    f.manager.queues = { [QUEUE]: { notify: false } } as unknown as Manager['queues'];
    f.manager.forceFetchLnWorkers();
    expect(f.slots.some(notified)).toBe(false);
  });

  it('still polls when a notification is lost', async () => {
    const f = await fixture(2, { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 0.5 });
    f.pending.push(...jobs(1));
    await until(() => f.handler.mock.calls.length === 1);
  });
});
