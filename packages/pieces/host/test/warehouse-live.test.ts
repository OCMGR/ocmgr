import type { ConnectorContext } from '@ocmgr/core';
import { afterEach, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import type { PieceConfig } from '../src/connector.js';
import { invokeSinkAction, type SinkInvocation, sinkMappingById } from '../src/sinks.js';
import { createWarehouseBatcher } from '../src/warehouse-batch.js';

const ctx: ConnectorContext<PieceConfig> = {
  connectionId: 'c',
  ingestRunId: 'r',
  now: () => new Date().toISOString(),
  config: {
    enabled: true,
    host: 'warehouse.example',
    port: '5432',
    database: 'DB',
    account: 'myorg-account1',
    warehouse: 'WH',
    role: 'OCMGR',
  },
  credentials: { user: 'test', password: 'test', programmaticAccessToken: 'test-pat' },
};
function input(id: string, columns = {}, mapping = 'postgres'): SinkInvocation {
  const sink = sinkMappingById(mapping);
  return {
    sink,
    piece: pieceMapping(mapping),
    action: sink.sink.actions.upsert,
    tokens: { fields: { member_id: id, ...columns } },
    delivery: { id, sinkId: 's', sequence: 1, createdAt: ctx.now(), requestProtocol: 2 },
  };
}
afterEach(() => vi.useRealTimers());

it.each([1, 100])('flushes %i fetched members without a fill timer', async (count) => {
  vi.useFakeTimers();
  const ids = Array.from({ length: count }, (_, i) => `d${i}`);
  const warehouseDispatch = createWarehouseBatcher(ids);
  const invoke = vi.fn(async () => ({ ok: true as const, result: { status: 200 }, store: {} }));
  const results = await Promise.all(
    ids.map((id) =>
      invokeSinkAction(ctx, {
        ...input(id),
        runtime: { warehouseDispatch, invoke },
      }),
    ),
  );
  expect(results.every((row) => row.status === 'ok')).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0]).toBeDefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves heterogeneous columns and treats key order as immaterial', async () => {
  const warehouseDispatch = createWarehouseBatcher(['a', 'b', 'c']);
  const writes: unknown[][] = [];
  const invoke: NonNullable<SinkInvocation['runtime']>['invoke'] = async (_mapping, call) => {
    writes.push(call.propsValue.args as unknown[]);
    return { ok: true, result: { status: 200 }, store: {} };
  };
  const a = input('a', { name: 'Ada' });
  const b = input('b', { email: 'b@example.org' });
  const c = { ...input('c'), tokens: { fields: { name: 'Carol', member_id: 'c' } } };
  await Promise.all(
    [a, b, c].map((row) =>
      invokeSinkAction(ctx, { ...row, runtime: { warehouseDispatch, invoke } }),
    ),
  );
  expect(writes).toEqual([
    ['a', 'Ada', 'c', 'Carol'],
    ['b', 'b@example.org'],
  ]);
});

it.each([
  'credentials',
  'protocol',
  'sink',
  'columns',
  'bytes',
  'parameters',
  'duplicate key',
  'action',
  'config',
  'connection',
])('separates incompatible %s', async (difference) => {
  const dispatch = createWarehouseBatcher(['a', 'b']);
  const invoke = vi.fn(async () => ({ ok: true as const, result: { status: 200 }, store: {} }));
  const large =
    difference === 'bytes'
      ? { name: 'x'.repeat(120_000) }
      : difference === 'parameters'
        ? Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`c${i}`, i]))
        : {};
  const a = input('a', large),
    b = input('b', large);
  if (!b.delivery) throw new Error('Missing metadata');
  if (difference === 'action') b.action = { ...b.action, path: '/different' };
  if (difference === 'protocol') b.delivery.requestProtocol = 1;
  if (difference === 'sink') b.delivery.sinkId = 'other';
  if (difference === 'columns') b.tokens.fields = { member_id: 'b', email: null };
  if (difference === 'duplicate key') b.tokens.fields = { member_id: 'a' };
  await Promise.all([
    dispatch(ctx, { ...a, runtime: { invoke } }),
    dispatch(
      difference === 'credentials'
        ? { ...ctx, credentials: { password: 'other' } }
        : difference === 'config'
          ? { ...ctx, config: { ...ctx.config, database: 'other' } }
          : difference === 'connection'
            ? { ...ctx, connectionId: 'other' }
            : ctx,
      { ...b, runtime: { invoke } },
    ),
  ]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

const snowflakeIds = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
];

it('falls back per row only after proven Snowflake rollback, with unchanged claims', async () => {
  const dispatch = createWarehouseBatcher(snowflakeIds);
  const statements: string[] = [];
  const fetcher = vi.fn<typeof fetch>();
  // Fail the batch, then only the second individual request.
  fetcher.mockImplementation(async (_url, init) => {
    statements.push(JSON.parse(String(init?.body)).statement);
    return statements.length === 2
      ? Response.json({ code: '090001' })
      : Response.json({ code: '100038', sqlState: '22018' }, { status: 422 });
  });
  const rows = snowflakeIds.map((id) => input(id, {}, 'snowflake'));
  const outcomes = await Promise.all(
    rows.map((row) => dispatch(ctx, { ...row, runtime: { snowflakeFetch: fetcher } })),
  );
  expect(statements).toHaveLength(3);
  expect(statements[0]).toContain('UNION ALL');
  expect(statements.slice(1).every((q) => !q.includes('UNION ALL'))).toBe(true);
  expect(outcomes).toMatchObject([{ status: 'ok' }, { status: 'skipped', rolledBack: true }]);
});

it.each(['lost response', 'unstructured refusal'])(
  'retries every row after %s without fallback',
  async (failure) => {
    const dispatch = createWarehouseBatcher(snowflakeIds);
    const snowflakeFetch = vi.fn<typeof fetch>(async () => {
      if (failure === 'lost response') throw new Error('lost connection');
      return Response.json({ code: '999999', sqlState: 'ZZZZZ' }, { status: 422 });
    });
    const result = await Promise.all(
      snowflakeIds.map((id) =>
        dispatch(ctx, { ...input(id, {}, 'snowflake'), runtime: { snowflakeFetch } }),
      ),
    );
    expect(result).toMatchObject([{ status: 'retry' }, { status: 'retry' }]);
    expect(snowflakeFetch).toHaveBeenCalledTimes(1);
  },
);

it('refunds an expired batch before any adapter I/O', async () => {
  const dispatch = createWarehouseBatcher(['a', 'b']);
  const invoke = vi.fn();
  const result = await Promise.all(
    ['a', 'b'].map((id) =>
      dispatch(
        { ...ctx, pieceAdmissionDeadline: Date.now() - 1 },
        { ...input(id), runtime: { invoke } },
      ),
    ),
  );
  expect(result).toMatchObject([
    { status: 'retry', paced: true },
    { status: 'retry', paced: true },
  ]);
  expect(invoke).not.toHaveBeenCalled();
});

it.each([0, 1])('never groups an attempted row, including at position %i', async (position) => {
  const rows = [input('a'), input('b'), input('c')];
  const retry = rows[position];
  if (!retry?.delivery) throw new Error('Missing metadata');
  retry.delivery.claim = { attempt: 2, until: new Date(Date.now() + 120_000).toISOString() };
  const warehouseDispatch = createWarehouseBatcher(['a', 'b', 'c']);
  const writes: unknown[][] = [];
  const invoke: NonNullable<SinkInvocation['runtime']>['invoke'] = async (_mapping, call) => {
    writes.push(call.propsValue.args as unknown[]);
    return { ok: true, result: { status: 200 }, store: {} };
  };
  await Promise.all(
    rows.map((row) =>
      invokeSinkAction(ctx, {
        ...row,
        runtime: { warehouseDispatch, invoke },
      }),
    ),
  );
  expect(writes).toHaveLength(2);
  expect(writes).toContainEqual([retry.delivery.id]);
  expect(writes.find((args) => args.length === 2)).not.toContain(retry.delivery.id);
});

it.each(['failed', 'timeout'] as const)(
  'retains the closed piece %s class for every batch row',
  async (error) => {
    const dispatch = createWarehouseBatcher(['a', 'b']);
    const result = await Promise.all(
      ['a', 'b'].map((id) =>
        dispatch(ctx, {
          ...input(id),
          runtime: { invoke: async () => ({ ok: false, error }) },
        }),
      ),
    );
    expect(result).toEqual(
      Array.from({ length: 2 }, () => ({
        status: 'retry',
        seconds: 60,
        reason: `Warehouse batch failed (piece:${error})`,
        failureClass: `piece:${error}`,
      })),
    );
  },
);
