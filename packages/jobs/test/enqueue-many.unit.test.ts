import type { PgBoss, SendOptions } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineSystemJob, type QueueConfig } from '../src/define.js';
import { createManyEnqueuer, enqueueRequest } from '../src/enqueue-many.js';

function definition(
  name: string,
  options: SendOptions = {},
  policy: NonNullable<QueueConfig['policy']> = 'short',
) {
  return defineSystemJob({
    name,
    schema: z.object({ key: z.string() }),
    queue: { policy },
    sendOptions: (p) => ({ singletonKey: p.key, ...options }),
    run: async () => {},
  });
}

function fixture() {
  const executeSql = vi.fn(async (_sql: string, values: unknown[]) => ({
    rows: JSON.parse(values[0] as string) as { id: string }[],
  }));
  const send = vi.fn(async () => 'native-id');
  const boss = { getDb: () => ({ executeSql }), send } as unknown as PgBoss;
  return { executeSql, send, enqueue: createManyEnqueuer(boss, 'custom_boss') };
}

describe('cross-queue dispatch', () => {
  it('inserts N jobs across queues once, preserving keys, delays and queue defaults', async () => {
    const f = fixture();
    const derived = definition('profile.derived', { startAfter: 5 });
    const route = definition('route.evaluate');
    const match = definition('match.identity');
    const requests = [
      enqueueRequest(derived, { key: 'workspace' }),
      ...Array.from({ length: 20 }, (_, i) => enqueueRequest(route, { key: `activity-${i}` })),
      enqueueRequest(match, { key: 'identity' }),
    ];
    const ids = await f.enqueue(requests);
    expect(f.executeSql).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    const call = f.executeSql.mock.calls[0];
    if (!call) throw new Error('missing insert');
    const [sql, values] = call;
    const rows = JSON.parse(values[0] as string);
    expect(rows.map((row: { id: string }) => row.id)).toEqual(ids);
    expect(rows.map(({ id: _id, ...row }: { id: string }) => row)).toEqual(
      requests.map((request) => ({
        name: request.name,
        data: request.payload,
        key: request.options.singletonKey,
        delay: request.options.startAfter ?? 0,
      })),
    );
    expect(sql).toContain('INSERT INTO custom_boss.job');
    expect(sql).toContain('ON CONFLICT DO NOTHING');
    for (const setting of [
      'retry_limit',
      'retry_delay',
      'retry_backoff',
      'retry_delay_max',
      'expire_seconds',
      'deletion_seconds',
      'retention_seconds',
      'heartbeat_seconds',
      'dead_letter',
      'policy',
    ])
      expect(sql).toContain(`q.${setting}`);
    expect(sql).toContain('WHEN q.notify AND i.start_after <= now()');
    expect(sql).not.toContain('pg_notify');
  });

  it('aligns coalesced results even when Postgres returns the IDs out of order', async () => {
    const f = fixture();
    const job = definition('route.evaluate');
    f.executeSql.mockImplementationOnce(async (_sql, values) => {
      const rows = JSON.parse(values[0] as string);
      return { rows: [rows[2], rows[0]] };
    });
    const ids = await f.enqueue(['a', 'b', 'c'].map((key) => enqueueRequest(job, { key })));
    expect(ids).toEqual([expect.any(String), null, expect.any(String)]);
    const rows = JSON.parse(f.executeSql.mock.calls[0]?.[1][0] as string);
    expect(ids).toEqual([rows[0].id, null, rows[2].id]);
  });

  it('flushes before native throttle send and preserves all its options', async () => {
    const f = fixture();
    const route = definition('route.evaluate');
    const avatar = definition('avatars.hash', { singletonSeconds: 60, singletonNextSlot: true });
    const ids = await f.enqueue([
      enqueueRequest(route, { key: 'a' }),
      enqueueRequest(avatar, { key: 'connection' }, { retryLimit: 9 }),
    ]);
    expect(ids).toEqual([expect.any(String), 'native-id']);
    expect(f.executeSql.mock.invocationCallOrder[0]).toBeLessThan(
      f.send.mock.invocationCallOrder[0] ?? 0,
    );
    expect(f.send).toHaveBeenCalledWith(
      'avatars.hash',
      { key: 'connection' },
      {
        singletonKey: 'connection',
        singletonSeconds: 60,
        singletonNextSlot: true,
        retryLimit: 9,
      },
    );
  });

  it.each(['standard', 'singleton', 'exclusive', 'stately'] as const)(
    'keeps %s policies on native send',
    async (policy) => {
      const f = fixture();
      await f.enqueue([enqueueRequest(definition('other', {}, policy), { key: 'k' })]);
      expect(f.executeSql).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledOnce();
    },
  );

  it.each([{ startAfter: new Date() }, { retryDelay: 15 }, { startAfter: -1 }, { priority: 2 }])(
    'preserves unsupported options on native send: %j',
    async (options) => {
      const f = fixture();
      await f.enqueue([enqueueRequest(definition('other', options), { key: 'k' })]);
      expect(f.executeSql).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledWith('other', { key: 'k' }, { singletonKey: 'k', ...options });
    },
  );

  it('keeps duplicate keys in separate inserts, preserving first-payload semantics', async () => {
    const f = fixture();
    const job = definition('route.evaluate', { singletonKey: 'same' });
    await f.enqueue([
      enqueueRequest(job, { key: 'first' }),
      enqueueRequest(job, { key: 'second' }),
    ]);
    expect(f.executeSql).toHaveBeenCalledTimes(2);
    expect(
      f.executeSql.mock.calls.map(([, values]) => JSON.parse(values[0] as string)[0].data.key),
    ).toEqual(['first', 'second']);
  });

  it('bounds inserts to 1000 rows and does no work for empty dispatch', async () => {
    const f = fixture();
    expect(await f.enqueue([])).toEqual([]);
    expect(f.executeSql).not.toHaveBeenCalled();
    const job = definition('route.evaluate');
    await f.enqueue(
      Array.from({ length: 1001 }, (_, i) => enqueueRequest(job, { key: String(i) })),
    );
    expect(
      f.executeSql.mock.calls.map(([, values]) => JSON.parse(values[0] as string).length),
    ).toEqual([1000, 1]);
  });

  it('does not resend or dispatch avatars after an ambiguous insert response', async () => {
    const f = fixture();
    const error = Object.assign(new Error('lost response'), { code: '08006' });
    f.executeSql.mockRejectedValueOnce(error);
    await expect(
      f.enqueue([
        enqueueRequest(definition('route.evaluate'), { key: 'a' }),
        enqueueRequest(
          definition('avatars.hash', { singletonSeconds: 60, singletonNextSlot: true }),
          { key: 'c' },
        ),
      ]),
    ).rejects.toBe(error);
    expect(f.executeSql).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });
});
