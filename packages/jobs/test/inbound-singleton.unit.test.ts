import type { PgBoss, SendOptions } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineSystemJob } from '../src/define.js';
import { createBatchEnqueuer, enqueueBatch } from '../src/enqueue-batch.js';
import { createManyEnqueuer, enqueueRequest } from '../src/enqueue-many.js';
import { queuedInboundIds, sendInbound } from '../src/inbound-singleton.js';

function inboundJob(name = 'ingest.inbound') {
  return defineSystemJob({
    name,
    schema: z.object({ id: z.string(), busyDeferrals: z.number().optional() }),
    queue: { policy: 'short' },
    sendOptions: (p) => ({ singletonKey: p.id }),
    run: async () => {},
  });
}
const job = inboundJob();
type Payload = {
  id: string;
  busyDeferrals?: number;
  capDeferrals?: number;
  fenceDeferrals?: number;
};
type Row = {
  id: string;
  name: string;
  state: 'created' | 'retry' | 'active' | 'completed';
  data: Payload;
  singletonKey: string;
  startAfter: number;
  group?: string;
  groupTier?: string;
};

/** A deterministic scheduler model of short's created-only uniqueness. SQL
 * execution/locking is covered separately by engine's inbound-queue suite.
 * Hooks place failures/fetches between the helper's actual awaited statements.
 */
function fixture(name = job.name) {
  const rows: Row[] = [];
  let sequence = 0;
  const insert = (name: string, data: Payload, options: SendOptions = {}) => {
    const singletonKey = options.singletonKey ?? data.id;
    if (
      rows.some((r) => r.name === name && r.singletonKey === singletonKey && r.state === 'created')
    )
      return null;
    const id = String(++sequence);
    rows.push({
      id,
      name,
      state: 'created',
      data: { ...data },
      singletonKey,
      startAfter: Number(options.startAfter ?? 0),
      ...(options.group ? { group: options.group.id } : {}),
      ...(options.group?.tier ? { groupTier: options.group.tier } : {}),
    });
    return id;
  };
  const first = () => {
    const row = rows[0];
    if (!row) throw new Error('missing fixture row');
    return row;
  };
  const pending = () => rows.filter((r) => r.state === 'created' || r.state === 'retry');
  const executeSql = vi.fn(async (sql: string, values: unknown[]) => {
    expect(sql).toContain('custom_boss.job');
    if (sql.startsWith('SELECT')) {
      // Keep admission probe-able by short's job_i1. This is not SQL execution.
      expect(sql).toContain("name IN ('ingest.inbound', 'piece.inbound')");
      expect(sql).toContain("state = 'created' AND policy = 'short'");
      expect(sql).toContain("COALESCE(singleton_key, '') = ANY($1::text[])");
      expect(sql).not.toContain('UNION');
      expect(sql).not.toContain("'retry'");
      expect(sql).not.toContain("data->>'id'");
      return {
        rows: rows
          .filter((r) => r.state === 'created')
          .filter((r) => r.name === 'ingest.inbound' || r.name === 'piece.inbound')
          .filter((r) => (values[0] as string[]).includes(r.singletonKey))
          // The two queues may return repeated keys in any order.
          .map((r) => ({ id: r.singletonKey }))
          .reverse(),
      };
    }
    expect(sql).toContain('group_id = coalesce(group_id, $6::text)');
    expect(sql).toContain('group_tier = CASE WHEN group_id IS NULL');
    expect(sql).toContain('THEN coalesce($7::text, group_tier)');
    expect(sql).toContain('ELSE group_tier END');
    const matches = pending().filter((r) => r.name === values[0] && r.data.id === values[1]);
    for (const row of matches) {
      if (values[2] !== null)
        row.data.busyDeferrals = Math.max(row.data.busyDeferrals ?? 0, Number(values[2]));
      if (values[3] !== null)
        row.data.capDeferrals = Math.max(row.data.capDeferrals ?? 0, Number(values[3]));
      if (values[7] != null) {
        expect(sql).toContain(
          "'fenceDeferrals', greatest((data->>'fenceDeferrals')::numeric, $8::numeric)",
        );
        row.data.fenceDeferrals = Math.max(row.data.fenceDeferrals ?? 0, Number(values[7]));
      }
      row.startAfter = Math.max(row.startAfter, Number(values[4]));
      if (row.group === undefined) {
        if (values[5] !== null) row.group = String(values[5]);
        if (values[6] !== null) row.groupTier = String(values[6]);
      }
    }
    return { rows: matches.map((r) => ({ id: r.id })) };
  });
  const send = vi.fn(async (name: string, data: Payload, options: SendOptions) =>
    insert(name, data, options),
  );
  const batch = vi.fn(
    async (name: string, entries: ({ id: string; data: Payload } & SendOptions)[]) => {
      const accepted: string[] = [];
      for (const entry of entries) if (insert(name, entry.data, entry)) accepted.push(entry.id);
      return accepted.reverse();
    },
  );
  const boss = { getDb: () => ({ executeSql }), send, insert: batch } as unknown as PgBoss;
  const enqueue = (data: Payload, options: SendOptions = {}) =>
    sendInbound(boss, 'custom_boss', name, data, { singletonKey: data.id, ...options });
  return { rows, first, pending, boss, enqueue, send, executeSql, batch, insert };
}

describe('inbound admission without a custom unique index', () => {
  it.each(['ingest.inbound', 'piece.inbound'])(
    'fills missing groups on created/retry promotion in %s and preserves existing group metadata',
    async (name) => {
      const f = fixture(name);
      f.insert(name, { id: 'receipt' });
      f.first().state = 'retry';
      f.insert(name, { id: 'receipt' });
      const options = { group: { id: 'member-group', tier: 'normal' } };
      await f.enqueue({ id: 'receipt', busyDeferrals: 16 }, options);
      await f.enqueue(
        { id: 'receipt', capDeferrals: 3 },
        { group: { id: 'different-group', tier: 'different-tier' } },
      );
      await f.enqueue({ id: 'receipt', busyDeferrals: 17 });
      expect(f.send).not.toHaveBeenCalled();
      expect(f.pending()).toHaveLength(2);
      for (const row of f.pending())
        expect(row).toMatchObject({
          group: 'member-group',
          groupTier: 'normal',
          data: { id: 'receipt', busyDeferrals: 17, capDeferrals: 3 },
        });
      expect(f.executeSql.mock.calls[0]?.[1].slice(5, 7)).toEqual(['member-group', 'normal']);
    },
  );

  it.each(['insert', 'single', 'unsupported', 'rejected', 'context fallback'])(
    'keeps optionsFor groups through inbound admission: %s',
    async (path) => {
      const f = fixture();
      f.insert('piece.inbound', { id: 'queued' });
      const payloads = [{ id: 'queued' }, { id: 'a' }, { id: 'b' }];
      const optionsFor = ({ id }: Payload): SendOptions => ({
        group: { id: `group-${id}`, tier: 'normal' },
        ...(path === 'unsupported' ? { startAfter: 5 } : {}),
      });
      if (path === 'rejected') f.batch.mockRejectedValueOnce({ severity: 'ERROR', code: '40001' });
      const batch = createBatchEnqueuer(f.boss, 'custom_boss');
      const acknowledge = vi.fn();
      if (path === 'single') {
        for (const payload of payloads) await batch(job, [payload], acknowledge, optionsFor);
      } else if (path === 'context fallback') {
        await enqueueBatch(
          { enqueue: async (_job, payload, options) => f.enqueue(payload as Payload, options) },
          job,
          payloads,
          acknowledge,
          optionsFor,
        );
      } else {
        await batch(job, payloads, acknowledge, optionsFor);
      }
      expect(acknowledge.mock.calls).toEqual([[null], [expect.any(String)], [expect.any(String)]]);
      expect(f.pending()).toHaveLength(3);
      for (const id of ['a', 'b'])
        expect(f.rows.find((row) => row.data.id === id)).toMatchObject({
          group: `group-${id}`,
          groupTier: 'normal',
        });
      expect(f.batch).toHaveBeenCalledTimes(path === 'insert' || path === 'rejected' ? 1 : 0);
      expect(f.send).toHaveBeenCalledTimes(path === 'insert' ? 0 : 2);
    },
  );

  it('coalesces concurrent deferrals and an id-only sweep, retaining the highest counts and delay', async () => {
    const f = fixture();
    await Promise.all([
      f.enqueue({ id: 'receipt', busyDeferrals: 8 }, { startAfter: 5 }),
      createBatchEnqueuer(f.boss, 'custom_boss')(job, [{ id: 'receipt' }, { id: 'other' }]),
      f.enqueue({ id: 'receipt', busyDeferrals: 16, capDeferrals: 3 }, { startAfter: 60 }),
    ]);
    expect(f.pending().filter((r) => r.data.id === 'receipt')).toEqual([
      expect.objectContaining({
        data: { id: 'receipt', busyDeferrals: 16, capDeferrals: 3 },
        startAfter: 60,
      }),
    ]);
  });

  it.each(['created', 'retry'] as const)(
    'promotes a queued %s without sending another copy',
    async (state) => {
      const f = fixture();
      f.insert(job.name, { id: 'receipt', busyDeferrals: 8 }, { group: { id: 'workspace' } });
      f.first().state = state;
      await f.enqueue({ id: 'receipt', busyDeferrals: 16, capDeferrals: 3 }, { startAfter: 5 });
      expect(f.send).not.toHaveBeenCalled();
      expect(f.pending()).toEqual([
        expect.objectContaining({
          state,
          data: { id: 'receipt', busyDeferrals: 16, capDeferrals: 3 },
          startAfter: 5,
          group: 'workspace',
        }),
      ]);
    },
  );

  it.each([
    ['ingest.inbound', 'piece.inbound', 'created'],
    ['piece.inbound', 'ingest.inbound', 'created'],
  ] as const)(
    '%s skips a %s %s receipt through single, batch, and enqueueMany paths',
    async (target, queued, state) => {
      const f = fixture(target);
      const targetJob = inboundJob(target);
      f.insert(queued, { id: 'receipt', busyDeferrals: 16 });
      f.first().state = state;
      expect(await f.enqueue({ id: 'receipt' })).toBeNull();
      const acknowledge = vi.fn();
      expect(
        await createBatchEnqueuer(f.boss, 'custom_boss')(
          targetJob,
          [{ id: 'receipt' }, { id: 'new' }],
          acknowledge,
        ),
      ).toEqual([null, expect.any(String)]);
      expect(acknowledge.mock.calls).toEqual([[null], [expect.any(String)]]);
      expect(
        await createManyEnqueuer(
          f.boss,
          'custom_boss',
        )([enqueueRequest(targetJob, { id: 'receipt' })]),
      ).toEqual([null]);
      expect(f.send).not.toHaveBeenCalled();
      expect(f.pending()).toHaveLength(2);
    },
  );

  it.each(['single', 'batch', 'many'] as const)(
    'admits an id-only %s send beside an existing retry, then skips the created copy',
    async (path) => {
      const f = fixture();
      f.insert(job.name, { id: 'receipt', busyDeferrals: 8 });
      f.first().state = 'retry';
      const enqueue = async () => {
        if (path === 'single') return f.enqueue({ id: 'receipt' });
        if (path === 'batch') {
          return (
            await createBatchEnqueuer(f.boss, 'custom_boss')(job, [
              { id: 'receipt' },
              { id: 'other' },
            ])
          )[0];
        }
        return (
          await createManyEnqueuer(f.boss, 'custom_boss')([enqueueRequest(job, { id: 'receipt' })])
        )[0];
      };
      expect(await enqueue()).toEqual(expect.any(String));
      expect(await enqueue()).toBeNull();
      expect(f.pending().filter((r) => r.data.id === 'receipt')).toEqual([
        expect.objectContaining({ state: 'retry', data: { id: 'receipt', busyDeferrals: 8 } }),
        expect.objectContaining({ state: 'created', data: { id: 'receipt' } }),
      ]);
      if (path === 'batch') expect(f.batch).toHaveBeenCalledOnce();
    },
  );

  it('returns created membership across both queues, ignoring duplicates, retries and nonpending rows', async () => {
    const f = fixture();
    f.insert(job.name, { id: 'duplicate' });
    f.first().state = 'retry';
    f.insert(job.name, { id: 'duplicate' });
    f.insert('piece.inbound', { id: 'duplicate' });
    f.insert('piece.inbound', { id: 'piece-only' });
    for (const state of ['retry', 'active', 'completed'] as const) {
      f.insert(job.name, { id: state });
      const row = f.rows.find((r) => r.data.id === state);
      if (row) row.state = state;
    }
    f.insert('other.queue', { id: 'unrelated' });
    f.insert(job.name, { id: 'legacy' }, { singletonKey: 'legacy:busy:8' });
    const ids = [
      'duplicate',
      'piece-only',
      'retry',
      'active',
      'completed',
      'unrelated',
      'legacy',
      'absent',
    ];
    expect(await queuedInboundIds(f.boss, 'custom_boss', ids)).toEqual(
      new Set(['duplicate', 'piece-only']),
    );
  });

  it('preserves mixed batch results and acknowledgements despite lookup and insert row order', async () => {
    const f = fixture();
    f.insert('piece.inbound', { id: 'queued-a' });
    f.insert(job.name, { id: 'queued-b' });
    const payloads = ['z-new', 'queued-a', 'a-new', 'queued-b'].map((id) => ({ id }));
    const acknowledge = vi.fn();
    const result = await createBatchEnqueuer(f.boss, 'custom_boss')(job, payloads, acknowledge);
    const inserted = f.batch.mock.calls[0]?.[1];
    expect(inserted?.map((entry) => entry.data.id)).toEqual(['a-new', 'z-new']);
    expect(result).toEqual([inserted?.[1]?.id, null, inserted?.[0]?.id, null]);
    expect(acknowledge.mock.calls).toEqual(result.map((id) => [id]));
  });

  it('preserves mixed enqueueMany results across inbound queues', async () => {
    const f = fixture();
    f.insert('piece.inbound', { id: 'queued' });
    const result = await createManyEnqueuer(
      f.boss,
      'custom_boss',
    )([
      enqueueRequest(job, { id: 'z-new' }),
      enqueueRequest(job, { id: 'queued' }),
      enqueueRequest(inboundJob('piece.inbound'), { id: 'a-new' }),
      enqueueRequest(job, { id: 'z-new' }),
    ]);
    expect(result).toEqual([
      f.rows.find((r) => r.data.id === 'z-new')?.id,
      null,
      f.rows.find((r) => r.data.id === 'a-new')?.id,
      null,
    ]);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.batch).not.toHaveBeenCalled();
  });

  it('does no lookup for empty candidates and uses the supplied executor for single admission', async () => {
    const f = fixture();
    expect(await queuedInboundIds(f.boss, 'custom_boss', [])).toEqual(new Set());
    expect(f.executeSql).not.toHaveBeenCalled();
    const executeSql = vi.fn(async () => ({ rows: [{ id: 'receipt' }] }));
    expect(await f.enqueue({ id: 'receipt' }, { db: { executeSql } })).toBeNull();
    expect(executeSql).toHaveBeenCalledOnce();
    expect(f.executeSql).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('checks a thousand sweep candidates in two bounded lookups', async () => {
    const f = fixture();
    const payloads = Array.from({ length: 1000 }, (_, i) => ({ id: String(i) }));
    for (const p of payloads) f.insert('piece.inbound', p);
    expect(await createBatchEnqueuer(f.boss, 'custom_boss')(job, payloads)).toEqual(
      Array(1000).fill(null),
    );
    expect(f.executeSql.mock.calls.map(([, values]) => (values[0] as string[]).length)).toEqual([
      500, 500,
    ]);
    expect(f.batch).not.toHaveBeenCalled();
  });

  it('routes deferral batches through promotion instead of dropping counters in native insert', async () => {
    const f = fixture();
    f.insert(job.name, { id: 'receipt', busyDeferrals: 8 });
    await createBatchEnqueuer(f.boss, 'custom_boss')(
      job,
      [{ id: 'receipt', busyDeferrals: 16 }, { id: 'new' }],
      undefined,
      ({ id }) => ({ group: { id: `group-${id}` } }),
    );
    expect(f.batch).not.toHaveBeenCalled();
    expect(f.rows[0]?.data.busyDeferrals).toBe(16);
    expect(f.rows.map((row) => row.group)).toEqual(['group-receipt', 'group-new']);
  });

  it('retries promotion when a sweep wins between the update and send', async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async () => {
      f.insert(job.name, { id: 'receipt' });
      return null;
    });
    expect(
      await f.enqueue({ id: 'receipt', busyDeferrals: 16 }, { group: { id: 'member-group' } }),
    ).toBeNull();
    expect(f.pending()).toHaveLength(1);
    expect(f.rows[0]?.data.busyDeferrals).toBe(16);
    expect(f.rows[0]?.group).toBe('member-group');
  });

  it('resends when the conflicting copy is fetched before promotion', async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async () => {
      f.insert(job.name, { id: 'receipt' });
      f.first().state = 'active';
      return null;
    });
    expect(await f.enqueue({ id: 'receipt', busyDeferrals: 16 })).not.toBeNull();
    expect(f.pending()).toHaveLength(1);
    expect(f.pending()[0]?.data.busyDeferrals).toBe(16);
  });

  it('exposes the read/admit race: active becomes retry after the check, then created is admitted', async () => {
    const f = fixture();
    f.insert(job.name, { id: 'receipt' });
    f.first().state = 'active';
    f.send.mockImplementationOnce(async (name, data, options) => {
      // The preceding queued check saw only an active job.
      f.first().state = 'retry';
      return f.insert(name, data, options);
    });
    await f.enqueue({ id: 'receipt' });
    expect(
      f
        .pending()
        .map((r) => r.state)
        .sort(),
    ).toEqual(['created', 'retry']);
    await Promise.all([
      f.enqueue({ id: 'receipt', busyDeferrals: 16 }),
      f.enqueue({ id: 'receipt' }),
    ]);
    expect(f.pending()).toHaveLength(2);
    expect(f.pending().every((r) => r.data.busyDeferrals === 16)).toBe(true);
  });

  it('exposes the hand-off race: successor commits, then predecessor fails to retry', async () => {
    const f = fixture();
    f.insert(job.name, { id: 'receipt', busyDeferrals: 15 });
    f.first().state = 'active';
    await f.enqueue({ id: 'receipt', busyDeferrals: 16 });
    f.first().state = 'retry';
    expect(
      f
        .pending()
        .map((r) => r.state)
        .sort(),
    ).toEqual(['created', 'retry']);
    await f.enqueue({ id: 'receipt' });
    expect(f.pending()).toHaveLength(2);
  });

  it('leaves legacy suffix keys alone and admits one receipt-keyed copy', async () => {
    const f = fixture();
    for (const suffix of ['busy:8', 'cap:3']) {
      f.insert(job.name, { id: 'receipt' }, { singletonKey: `receipt:${suffix}` });
    }
    expect(await f.enqueue({ id: 'receipt' })).not.toBeNull();
    expect(await f.enqueue({ id: 'receipt' })).toBeNull();
    expect(f.pending().map((r) => r.singletonKey)).toEqual([
      'receipt:busy:8',
      'receipt:cap:3',
      'receipt',
    ]);
  });

  it('has no fixed retry or active cap under short when multiple hand-offs fail', async () => {
    const f = fixture();
    await f.enqueue({ id: 'receipt' });
    for (let i = 0; i < 3; i++) {
      const successor = f.rows.find((r) => r.state === 'created');
      if (!successor) throw new Error('missing successor');
      successor.state = 'active';
      await f.enqueue({ id: 'receipt', busyDeferrals: i + 1 });
    }
    expect(f.rows.filter((r) => r.state === 'active')).toHaveLength(3);
    expect(f.rows.filter((r) => r.state === 'created')).toHaveLength(1);
    // Model three genuine pg-boss failures after their successors were sent.
    for (const row of f.rows) if (row.state === 'active') row.state = 'retry';
    await f.enqueue({ id: 'receipt' });
    expect(f.rows.filter((r) => r.state === 'retry')).toHaveLength(3);
    expect(f.rows.filter((r) => r.state === 'created')).toHaveLength(1);
  });

  it('does not resend after an ambiguous database error', async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new Error('lost response'));
    await expect(f.enqueue({ id: 'receipt', busyDeferrals: 16 })).rejects.toThrow('lost response');
    expect(f.send).toHaveBeenCalledOnce();
  });
});

it.each(['ingest.inbound', 'piece.inbound'])(
  'preserves fence progress when a sweep wins the created slot in %s',
  async (name) => {
    const f = fixture(name);
    f.insert(name, { id: 'receipt' });
    await f.enqueue({ id: 'receipt', fenceDeferrals: 8 }, { startAfter: 5 });
    expect(f.first().data).toEqual({ id: 'receipt', fenceDeferrals: 8 });
    await f.enqueue({ id: 'receipt', busyDeferrals: 16, fenceDeferrals: 2 });
    await f.enqueue({ id: 'receipt' });
    expect(f.pending()).toHaveLength(1);
    expect(f.first()).toMatchObject({
      data: { id: 'receipt', busyDeferrals: 16, fenceDeferrals: 8 },
      startAfter: 5,
    });
  },
);
