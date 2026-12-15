import { createHash } from 'node:crypto';
import { afterTransactionCommit } from '@ocmgr/db';
import type { Db } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inTransaction } from '../../db/src/pool-transaction.js';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { createManyEnqueuer } from '../src/enqueue-many.js';
import { createWorker, type Worker } from '../src/runner.js';

const queue = 'test.notify';
const schema = 'notify_boss';
const channel = `pgboss_${createHash('sha224').update(schema).digest('hex').slice(0, 24)}`;
const connect = (pool: TestDatabase['pool']) => pool.connect();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(databaseUrl() === null)('post-commit job notifications', () => {
  let t: TestDatabase;
  let worker: Worker;
  let listener: Awaited<ReturnType<typeof connect>>;
  const received: string[] = [];
  const errors: string[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      schema,
      jobs: [],
      work: false,
      log: (message) => {
        if (message !== 'jobs: enqueue-only handle ready') errors.push(message);
      },
    });
    await worker.start();
    await worker.boss.createQueue(queue, { notify: true, policy: 'short' });
    await worker.boss.createQueue('quiet', { notify: false });
    listener = await t.pool.connect();
    listener.on('notification', (message) => {
      if (message.channel === channel) received.push(message.payload ?? '');
    });
    await listener.query(`LISTEN ${channel}`);
  });
  afterAll(async () => {
    if (listener) {
      await listener.query('UNLISTEN *');
      listener.release();
    }
    await worker?.stop();
    await t?.close();
  });

  async function transaction(run: (db: Db) => Promise<void>) {
    const client = await t.pool.connect();
    try {
      await inTransaction(t.pool, client, async (tx) =>
        run({
          executeSql: (text, values) => client.query(text, values),
          afterCommit: (work, key) => afterTransactionCommit(tx, work, key),
        }),
      );
    } finally {
      client.release();
    }
  }

  it.each(['send', 'many', 'insert', 'update', 'upsert', 'flow'])(
    '%s wakes once, only after the inserting transaction commits',
    async (path) => {
      await pause(150);
      received.length = 0;
      await transaction(async (db) => {
        const key = `key-${path}`;
        if (path === 'send') await worker.boss.send(queue, {}, { db, singletonKey: key });
        if (path === 'many')
          await createManyEnqueuer(
            worker.boss,
            schema,
            db,
          )([
            { name: queue, payload: {}, policy: 'short', options: { singletonKey: key } },
            { name: queue, payload: {}, policy: 'short', options: { singletonKey: `${key}-2` } },
          ]);
        if (path === 'insert')
          await worker.boss.insert(queue, [{ data: {}, singletonKey: key }], { db });
        if (path === 'update') {
          const id = await worker.boss.send(queue, {}, { db, singletonKey: key, startAfter: 3600 });
          if (!id) throw new Error('missing scheduled job');
          await worker.boss.update(queue, {}, { db, id, startAfter: 0 });
        }
        if (path === 'upsert') await worker.boss.upsert(queue, {}, { db, singletonKey: key });
        if (path === 'flow')
          await worker.boss.flow(
            [
              { name: queue, data: {}, ref: key, options: { singletonKey: key } },
              {
                name: queue,
                data: {},
                ref: `${key}-child`,
                dependsOn: [key],
                options: { singletonKey: `${key}-child` },
              },
            ],
            { db },
          );
        await pause(250);
        expect(received).toEqual([]);
      });
      await vi.waitFor(() => expect(received).toEqual([queue]), { timeout: 3000 });
      await pause(200);
      expect(received).toEqual([queue]);
    },
  );

  it('drops wakes on rollback, and ignores disabled and future-only inserts', async () => {
    await pause(150);
    received.length = 0;
    await expect(
      transaction(async (db) => {
        await worker.boss.send(queue, {}, { db, singletonKey: 'rollback' });
        await createManyEnqueuer(
          worker.boss,
          schema,
          db,
        )([
          { name: queue, payload: {}, policy: 'short', options: { singletonKey: 'rollback-many' } },
        ]);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    await worker.boss.send(queue, {}, { singletonKey: 'future', startAfter: 3600 });
    await worker.boss.send('quiet', {});
    await pause(300);
    expect(received).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('keeps a blocked flow child silent even after an update, and wakes only its runnable parent', async () => {
    await pause(150);
    received.length = 0;
    const childQueue = 'test.notify.child';
    await worker.boss.createQueue(childQueue, { notify: true });
    const refs = await worker.boss.flow([
      { name: queue, data: {}, ref: 'root', options: { singletonKey: 'flow-parent' } },
      { name: childQueue, data: {}, ref: 'child', dependsOn: ['root'] },
    ]);
    if (!refs.child) throw new Error('missing flow child');
    await worker.boss.update(childQueue, {}, { id: refs.child, startAfter: 0 });
    await vi.waitFor(() => expect(received).toEqual([queue]), { timeout: 3000 });
    await pause(200);
    expect(received).toEqual([queue]);
  });

  it('never wakes jobs from a transaction left aborted by a caught statement error', async () => {
    await pause(150);
    received.length = 0;
    await expect(
      transaction(async (db) => {
        await worker.boss.send(queue, {}, { db, singletonKey: 'aborted' });
        await db.executeSql('select 1 / 0').catch(() => {});
      }),
    ).rejects.toThrow('transaction aborted');
    await pause(200);
    expect(received).toEqual([]);
  });

  it('native internal upsert transactions and autocommit sends use notify-only statements', async () => {
    const query = vi.spyOn(worker.boss.getDb(), 'executeSql');
    try {
      await worker.boss.upsert(queue, {}, { singletonKey: 'native-upsert' });
      await vi.waitFor(() =>
        expect(query.mock.calls.some(([text]) => /^select pg_notify/i.test(text))).toBe(true),
      );
      for (const [text] of query.mock.calls) {
        if (/pg_notify/i.test(text)) expect(text.trim()).toBe('select pg_notify($1, $2)');
      }
      const result = await t.pool.query(
        'select pg_notify($1, $2), pg_current_xact_id_if_assigned() as xid',
        [channel, 'xid-probe'],
      );
      expect(result.rows[0].xid).toBeNull();
    } finally {
      query.mockRestore();
    }
  });
});
