import type { Db } from 'pg-boss';
import { getConfig } from 'pg-boss/dist/attorney.js';
import Database from 'pg-boss/dist/db.js';
import Manager from 'pg-boss/dist/manager.js';
import { expect, it, vi } from 'vitest';

function fixture(rows: { id: string | null; __pgboss_notify?: string }[]) {
  const executeSql = vi.fn(async () => ({ rows }));
  const pending = new Map<string | (() => void), () => void>();
  const db: Db = {
    executeSql,
    afterCommit: (work, key) => {
      pending.set(key ?? work, work);
    },
  };
  const onNotify = vi.fn();
  const manager = new Manager(db, getConfig({ onNotify }));
  manager.queues = {
    q: { table: 'job_common', policy: 'short', notify: true },
  } as unknown as Manager['queues'];
  return { db, manager, executeSql, onNotify, pending };
}

it.each(['send', 'insert', 'update', 'upsert', 'flow'])(
  'native %s hands wake metadata to the executor commit hook',
  async (path) => {
    const f = fixture([
      { id: path === 'insert' || path === 'flow' ? null : 'job', __pgboss_notify: 'q' },
    ]);
    if (path === 'send') expect(await f.manager.send('q', {}, { db: f.db })).toBe('job');
    if (path === 'insert')
      expect(await f.manager.insert('q', [{ data: {} }], { db: f.db })).toBeNull();
    if (path === 'update') await f.manager.update('q', {}, { singletonKey: 'key', db: f.db });
    if (path === 'upsert') await f.manager.upsert('q', {}, { singletonKey: 'key', db: f.db });
    if (path === 'flow')
      await f.manager.flow(
        [
          { name: 'q', data: {}, ref: 'root' },
          { name: 'q', data: {}, ref: 'child', dependsOn: ['root'] },
        ],
        { db: f.db },
      );
    expect(f.onNotify).not.toHaveBeenCalled();
    expect(f.pending.size).toBe(1);
    for (const work of f.pending.values()) work();
    expect(f.onNotify).toHaveBeenCalledExactlyOnceWith('q');
    for (const [sql] of f.executeSql.mock.calls as unknown as [string][])
      expect(sql).not.toContain('pg_notify');
  },
);

it.each([{ rows: [] }, { rows: [{ id: 'future' }] }])(
  'does not wake conflicts or future-only inserts (%j)',
  async ({ rows }) => {
    const f = fixture(rows);
    await f.manager.send('q', {});
    expect(f.pending.size).toBe(0);
  },
);

it('unknown transaction adapters fall back to polling without an early wake', async () => {
  const f = fixture([{ id: 'job', __pgboss_notify: 'q' }]);
  const warning = vi.fn();
  f.manager.on('warning', warning);
  await f.manager.send('q', {}, { db: { executeSql: f.executeSql } });
  expect(f.onNotify).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledOnce();
});

it.each(['commit', 'rollback', 'failed-commit', 'aborted'])(
  'native pg-boss transaction hooks respect %s and deduplicate queue keys',
  async (outcome) => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql === 'COMMIT' && outcome === 'failed-commit') throw new Error('commit failed');
      return { rows: [], command: sql === 'COMMIT' && outcome === 'aborted' ? 'ROLLBACK' : sql };
    });
    const db = new Database({});
    Object.assign(db, { opened: true, pool: { connect: async () => ({ query, release }) } });
    const wake = vi.fn(() => expect(release).toHaveBeenCalledOnce());
    const result = db.withTransaction(async (tx) => {
      if (!tx.afterCommit) throw new Error('missing hook');
      tx.afterCommit(wake, 'q');
      tx.afterCommit(wake, 'q');
      expect(wake).not.toHaveBeenCalled();
      if (outcome === 'rollback') throw new Error('rollback');
    });
    if (outcome === 'commit') {
      await result;
      expect(wake).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toThrow();
      expect(wake).not.toHaveBeenCalled();
    }
  },
);

it('preserves committed ids if a notification sink throws and does not edit adapter rows', async () => {
  const row = Object.freeze({ id: 'job', __pgboss_notify: 'q' });
  const f = fixture([row]);
  f.onNotify.mockImplementation(() => {
    throw new Error('private detail');
  });
  const warning = vi.fn();
  f.manager.on('warning', warning);
  const db = { executeSql: f.executeSql, afterCommit: (work: () => void) => work() };
  expect(await f.manager.send('q', {}, { db })).toBe('job');
  expect(warning).toHaveBeenCalledOnce();
  expect(JSON.stringify(warning.mock.calls)).not.toContain('private detail');
});

it('derives a flow wake from the inserted rows without a second lookup by caller-supplied id', async () => {
  const f = fixture([]);
  const id = '11111111-1111-4111-8111-111111111111';
  await f.manager.flow(
    [
      { name: 'q', data: {}, ref: 'root', options: { id } },
      { name: 'q', data: {}, ref: 'child', dependsOn: ['root'] },
    ],
    { db: f.db },
  );
  const [[sql]] = f.executeSql.mock.calls as unknown as [[string]];
  expect(sql).toContain(JSON.stringify(id));
  expect(sql).not.toContain(`'${id}'::uuid`);
  expect(sql).toContain('FILTER (WHERE NOT blocked AND start_after <= now())');
});
