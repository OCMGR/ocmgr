import { PgBoss } from 'pg-boss';
import Manager from 'pg-boss/dist/manager.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';

const QUEUE = 'test.wake-one';
const POLL_SECONDS = 20;
type Slot = Manager['workers'] extends Map<string, infer W> ? W : never;
const idle = (slot: Slot) => !!(slot as unknown as { loopDelayPromise: unknown }).loopDelayPromise;

async function until(check: () => boolean) {
  // Well inside one poll interval: this is a functional NOTIFY assertion, not a benchmark.
  await vi.waitFor(() => expect(check()).toBe(true), { interval: 10, timeout: 8_000 });
}

describe.skipIf(databaseUrl() === null)('pg-boss NOTIFY wake-one integration', () => {
  let t: TestDatabase;
  let boss: PgBoss;
  let release: () => void;
  let errors: unknown[];

  beforeAll(async () => {
    t = await freshDatabase();
  });
  beforeEach(async () => {
    errors = [];
    release = () => {};
    boss = new PgBoss({
      connectionString: t.url,
      supervise: false,
      schedule: false,
      useListenNotify: true,
      // Keep the listener's last query identifiable for the reconnect test.
      notifyHeartbeatIntervalMs: 60_000,
    });
    boss.on('error', (error) => errors.push(error));
    await boss.start();
    await boss.createQueue(QUEUE, { notify: true });
  });
  afterEach(async () => {
    release();
    await boss?.stop();
    vi.restoreAllMocks();
    await t.pool.query('delete from pgboss.job where name = $1', [QUEUE]);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function start(batchSize: number) {
    // Hook Manager.fetch, where each local slot actually fetches, including empty results.
    const fetch = vi.spyOn(Manager.prototype, 'fetch');
    const work = vi.spyOn(Manager.prototype, 'work');
    const notify = vi.spyOn(Manager.prototype, 'notifyQueue');
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn(async () => gate);
    await boss.work(
      QUEUE,
      {
        localConcurrency: 8,
        batchSize,
        pollingIntervalSeconds: POLL_SECONDS,
        notifyPollingIntervalSeconds: POLL_SECONDS,
      },
      handler,
    );
    const manager = work.mock.contexts[0];
    if (!(manager instanceof Manager)) throw new Error('missing manager');
    const slots = [...manager.workers.values()].filter((slot) => slot.name === QUEUE);
    expect(slots).toHaveLength(8);
    expect(manager.notifier?.available).toBe(true);
    await until(() => slots.every(idle));
    expect(fetch.mock.calls.filter(([name]) => name === QUEUE)).toHaveLength(8);
    fetch.mockClear();
    return { fetch, notify, handler, slots };
  }

  it('one enqueue causes one fetch across eight slots when the batch is short', async () => {
    // A one-job batchSize=1 fetch is full and MUST cascade under S3; test that separately.
    const f = await start(2);
    await boss.send(QUEUE, {});
    await until(() => f.handler.mock.calls.length === 1);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.slots.filter(idle)).toHaveLength(7);
    release();
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });

  it('one enqueue at batchSize one also makes the required speculative sibling fetch', async () => {
    const f = await start(1);
    await boss.send(QUEUE, {});
    await until(() => f.fetch.mock.calls.length === 2 && f.slots.filter(idle).length === 7);
    expect(f.handler).toHaveBeenCalledTimes(1);
    release();
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([]);
  });

  it.each([1, 2])(
    'a 20-job insert starts eight handlers within one poll interval (batchSize %i)',
    async (batchSize) => {
      const f = await start(batchSize);
      const started = Date.now();
      await boss.insert(
        QUEUE,
        Array.from({ length: 20 }, () => ({ data: {} })),
      );
      await until(() => f.handler.mock.calls.length === 8);
      expect(Date.now() - started).toBeLessThan(POLL_SECONDS * 1_000);
      expect(f.fetch).toHaveBeenCalledTimes(8);
      // The listener supplies only name; cascades supply the internal idleOnly argument too.
      expect(f.notify.mock.calls.filter((args) => args.length === 1)).toHaveLength(1);
      const { rows } = await t.pool.query<{ n: number }>(
        "select count(*)::int as n from pgboss.job where name = $1 and state = 'active'",
        [QUEUE],
      );
      expect(rows[0]?.n).toBe(8 * batchSize);
      expect(errors).toEqual([]);
    },
  );

  it('a real listener reconnect still wakes all eight idle workers', async () => {
    const f = await start(2);
    const recovery = vi.spyOn(Manager.prototype, 'forceFetchLnWorkers');
    const { rows } = await t.pool.query<{ pid: number }>(
      "select pid from pg_stat_activity where datname = current_database() and query like 'LISTEN %'",
    );
    expect(rows).toHaveLength(1);
    const pid = rows[0]?.pid;
    if (!pid) throw new Error('missing listener pid');
    await t.pool.query('select pg_terminate_backend($1)', [pid]);
    await until(() => recovery.mock.calls.length === 1 && f.fetch.mock.calls.length === 8);
    await until(() => f.slots.every(idle));
    expect(f.fetch).toHaveBeenCalledTimes(8);
    expect(f.handler).not.toHaveBeenCalled();
    expect(errors).toEqual([expect.objectContaining({ code: '57P01' })]);
  });
});
