import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SendOptions } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { defineSystemJob } from '../src/define.js';
import { enqueueBatch } from '../src/enqueue-batch.js';
import { createWorker, type Worker } from '../src/runner.js';

const payloadSchema = z.object({ key: z.string(), value: z.string() });
type Payload = z.infer<typeof payloadSchema>;
const payloads = (n: number): Payload[] =>
  Array.from({ length: n }, () => ({ key: randomUUID(), value: 'value' }));

describe.skipIf(databaseUrl() === null)('independent page enqueues', () => {
  let t: TestDatabase;
  let worker: Worker;
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    await worker.start();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  async function job(sendOptions: (p: Payload) => SendOptions = (p) => ({ singletonKey: p.key })) {
    const definition = defineSystemJob({
      name: `test.batch.${randomUUID()}`,
      schema: payloadSchema,
      queue: {
        policy: 'short',
        retryLimit: 6,
        retryDelay: 60,
        retryBackoff: true,
        retryDelayMax: 3600,
        expireInSeconds: 180,
        notify: true,
      },
      sendOptions,
      run: async () => {},
    });
    await worker.boss.createQueue(definition.name, { ...definition.queue, deadLetter: 'dead' });
    // Queue metadata is cached outside the statement measurements.
    await worker.enqueue(definition, { key: 'warmup', value: 'warmup' });
    return definition;
  }
  async function stored(name: string) {
    return (
      await t.pool.query(
        `select id,data,priority,state,singleton_key,group_id,group_tier,
      retry_limit,retry_delay,retry_backoff,retry_delay_max,expire_seconds,dead_letter
      from pgboss.job where name=$1 and singleton_key <> 'warmup' order by singleton_key`,
        [name],
      )
    ).rows;
  }

  it('preserves native defaults, groups, aligned accepted/replay results, and bounds 500 sends to one statement', async () => {
    const reports: unknown[] = [];
    for (const grouped of [false, true]) {
      const options = (p: Payload): SendOptions => ({
        singletonKey: p.key,
        ...(grouped ? { group: { id: 'sink:subject', tier: 'normal' } } : {}),
      });
      const serial = await job(options);
      const batched = await job(options);
      const values = payloads(500);
      const sql = vi.spyOn(worker.boss.getDb(), 'executeSql');
      for (const [definition, mode] of [
        [serial, 'serial'],
        [batched, 'batch'],
      ] as const) {
        for (const phase of ['new', 'replay'] as const) {
          sql.mockClear();
          const start = performance.now();
          const ids =
            mode === 'batch'
              ? await enqueueBatch(worker, definition, values)
              : await enqueueBatch({ enqueue: worker.enqueue }, definition, values);
          // Count only job inserts: pg-boss's own supervision and maintenance
          // queries share this connection and can land inside the window on a
          // slow runner.
          const statements = sql.mock.calls.filter(([text]) =>
            /insert\s+into/i.test(String(text)),
          ).length;
          reports.push({ grouped, mode, phase, statements, ms: performance.now() - start });
          expect(statements).toBe(mode === 'batch' ? 1 : 500);
          expect(ids).toHaveLength(500);
          expect(ids.filter(Boolean)).toHaveLength(phase === 'new' ? 500 : 0);
          if (phase === 'new') {
            const byId = new Map((await stored(definition.name)).map((row) => [row.id, row.data]));
            expect(ids.map((id) => byId.get(id))).toEqual(values);
          }
        }
      }
      expect((await stored(batched.name)).map(({ id: _id, ...row }) => row)).toEqual(
        (await stored(serial.name)).map(({ id: _id, ...row }) => row),
      );
      // Existing singleton conflicts do not shift input/output alignment.
      const fresh = payloads(2);
      const result = await enqueueBatch(worker, batched, [
        values[0] as Payload,
        fresh[0] as Payload,
        values[1] as Payload,
        fresh[1] as Payload,
      ]);
      expect(result).toEqual([null, expect.any(String), null, expect.any(String)]);
      sql.mockRestore();
    }
    writeFileSync(join(tmpdir(), 'ocmgr-enqueue-batch.json'), JSON.stringify(reports));
  });

  it('accepts concurrent overlapping batches in opposite singleton order', async () => {
    const definition = await job();
    const values = ['k1', 'k2', 'k3'].map((key) => ({ key, value: key }));
    const sends = vi.spyOn(worker.boss, 'send');
    // Each producer holds its first singleton lock while the other reaches its
    // opposite end. Without a common lock order this produces a real 40P01.
    await t.pool.query(`
      create function batch_insert_pause() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(0.15);
        return new;
      end $$;
      create trigger batch_insert_pause before insert on pgboss.job
        for each row execute function batch_insert_pause();
    `);
    try {
      const results = await Promise.allSettled([
        enqueueBatch(worker, definition, values),
        enqueueBatch(worker, definition, [...values].reverse()),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((await stored(definition.name)).map((row) => row.data)).toEqual(values);
      const insertionIds = results.flatMap((result) =>
        result.status === 'fulfilled' ? result.value.filter(Boolean) : [],
      );
      expect(insertionIds).toHaveLength(3);
      expect(sends).not.toHaveBeenCalled();
    } finally {
      await t.pool.query(
        'drop trigger batch_insert_pause on pgboss.job; drop function batch_insert_pause()',
      );
    }
  });

  it.each(['40P01', '40001'])('resends individually after atomic rollback %s', async (code) => {
    const definition = await job();
    const values = payloads(3);
    vi.spyOn(worker.boss, 'insert').mockRejectedValueOnce(
      Object.assign(new Error('transaction rolled back'), { code, severity: 'ERROR' }),
    );
    const sends = vi.spyOn(worker.boss, 'send');
    const acknowledged = vi.fn();
    const ids = await enqueueBatch(worker, definition, values, acknowledged);
    expect(sends).toHaveBeenCalledTimes(3);
    expect(acknowledged.mock.calls.map(([id]) => id)).toEqual(ids);
    const byId = new Map((await stored(definition.name)).map((row) => [row.id, row.data]));
    expect(ids.map((id) => byId.get(id))).toEqual(values);
  });

  it('maps returned ids without relying on database result order', async () => {
    const definition = await job();
    const values = payloads(4);
    await worker.enqueue(definition, values[1] as Payload);
    const insert = worker.boss.insert.bind(worker.boss);
    vi.spyOn(worker.boss, 'insert').mockImplementationOnce(
      async (...args) => (await insert(...args))?.reverse() ?? null,
    );
    const ids = await enqueueBatch(worker, definition, values);
    expect(ids[1]).toBeNull();
    const byId = new Map((await stored(definition.name)).map((row) => [row.id, row.data]));
    expect(ids.map((id) => (id === null ? null : byId.get(id)))).toEqual([
      values[0],
      null,
      values[2],
      values[3],
    ]);
  });

  it('keeps native validation and its accepted prefix for unsupported options and duplicate keys', async () => {
    for (const invalid of ['priority', 'group', 'tier', 'defaults'] as const) {
      const failure = new Error('defaults failed');
      const definition = await job((p) => {
        if (p.value === 'bad') {
          if (invalid === 'defaults') throw failure;
          if (invalid === 'priority') return { singletonKey: p.key, priority: 1.5 };
          return {
            singletonKey: p.key,
            group:
              invalid === 'group'
                ? { id: '' }
                : ({ id: 'valid', tier: undefined } as unknown as NonNullable<
                    SendOptions['group']
                  >),
          };
        }
        return { singletonKey: p.key };
      });
      const values = payloads(3);
      values[1] = { key: randomUUID(), value: 'bad' };
      const acknowledged = vi.fn();
      const insertion = vi.spyOn(worker.boss, 'insert');
      await expect(enqueueBatch(worker, definition, values, acknowledged)).rejects.toThrow(
        invalid === 'defaults'
          ? failure
          : invalid === 'priority'
            ? 'priority'
            : `group.${invalid === 'group' ? 'id' : 'tier'}`,
      );
      expect(insertion).not.toHaveBeenCalled();
      expect(acknowledged).toHaveBeenCalledTimes(1);
      expect((await stored(definition.name)).map((row) => row.data)).toEqual([values[0]]);
      insertion.mockRestore();
    }
    const definition = await job();
    const first = { key: randomUUID(), value: 'first' };
    const insertion = vi.spyOn(worker.boss, 'insert');
    expect(await enqueueBatch(worker, definition, [first, { ...first, value: 'second' }])).toEqual([
      expect.any(String),
      null,
    ]);
    expect(insertion).not.toHaveBeenCalled();
    expect((await stored(definition.name))[0]?.data).toEqual(first);
  });

  it('falls back after a real statement-atomic data error and leaves only the accepted prefix', async () => {
    const definition = await job();
    const values = payloads(3);
    values[1] = { key: randomUUID(), value: 'Postgres rejects NUL \0' };
    const insertion = vi.spyOn(worker.boss, 'insert');
    const sends = vi.spyOn(worker.boss, 'send');
    const acknowledged = vi.fn();
    await expect(enqueueBatch(worker, definition, values, acknowledged)).rejects.toMatchObject({
      code: '22P05',
      severity: 'ERROR',
    });
    expect(insertion).toHaveBeenCalledOnce();
    expect(sends).toHaveBeenCalledTimes(2);
    expect(acknowledged).toHaveBeenCalledTimes(1);
    expect((await stored(definition.name)).map((row) => row.data)).toEqual([values[0]]);
  });

  it('never resends after an ambiguous commit, even when a skipped singleton becomes active', async () => {
    const definition = await job();
    const values = payloads(3);
    const prior = await worker.enqueue(definition, values[0] as Payload);
    const insert = worker.boss.insert.bind(worker.boss);
    const lostResponse = Object.assign(new Error('connection lost after commit'), {
      code: '08006',
    });
    vi.spyOn(worker.boss, 'insert').mockImplementationOnce(async (...args) => {
      await insert(...args);
      await t.pool.query("update pgboss.job set state='active' where id=$1", [prior]);
      throw lostResponse;
    });
    const sends = vi.spyOn(worker.boss, 'send');
    const acknowledged = vi.fn();
    await expect(enqueueBatch(worker, definition, values, acknowledged)).rejects.toBe(lostResponse);
    expect(sends).not.toHaveBeenCalled();
    expect(acknowledged).not.toHaveBeenCalled();
    expect(await stored(definition.name)).toHaveLength(3);
  });

  it('caps each insert at 500 and retains prior acknowledgements on a later rejection', async () => {
    const definition = await job();
    const values = payloads(1001);
    values[501] = { key: randomUUID(), value: '\0' };
    const insertion = vi.spyOn(worker.boss, 'insert');
    const acknowledged = vi.fn();
    await expect(enqueueBatch(worker, definition, values, acknowledged)).rejects.toMatchObject({
      code: '22P05',
    });
    expect(insertion.mock.calls.map((call) => call[1].length)).toEqual([500, 500]);
    expect(acknowledged).toHaveBeenCalledTimes(501);
    expect(await stored(definition.name)).toHaveLength(501);
    insertion.mockClear();
    expect(await enqueueBatch(worker, definition, [])).toEqual([]);
    expect(insertion).not.toHaveBeenCalled();
  });

  it('keeps scheduled jobs and non-flat serialization on native send', async () => {
    const scheduled = await job((p) => ({ singletonKey: p.key, startAfter: 300, priority: 2 }));
    const insertion = vi.spyOn(worker.boss, 'insert');
    const ids = await enqueueBatch(worker, scheduled, payloads(2));
    expect(insertion).not.toHaveBeenCalled();
    const rows = (
      await t.pool.query(
        `select priority,start_after > now()+interval '4 minutes' as delayed from pgboss.job where id=any($1::uuid[])`,
        [ids],
      )
    ).rows;
    expect(rows).toEqual([
      { priority: 2, delayed: true },
      { priority: 2, delayed: true },
    ]);
    const definition = await job();
    const serialized = {
      key: randomUUID(),
      value: 'value',
      nested: { toJSON: () => 'serialized' },
    };
    await enqueueBatch(worker, definition, [serialized, { ...serialized, key: randomUUID() }]);
    expect(insertion).not.toHaveBeenCalled();
    expect((await stored(definition.name)).map((row) => row.data.nested)).toEqual([
      'serialized',
      'serialized',
    ]);
  });
});
