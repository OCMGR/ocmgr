import type { ConnectorContext } from '@ocmgr/core';
import * as egress from '@ocmgr/egress';
import { PieceInvocation, PieceOutcome, safeSnowflakeDiagnostic } from '@ocmgr/pieces-runner';
import { afterEach, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { invokePiece } from '../src/invoke.js';
import {
  callPiece,
  type PieceConfig,
  pieceFailureDetails,
  snowflakeFailureReason,
} from '../src/runtime.js';
import { runSinkLiveCheck, SinkLiveCheckOptions } from '../src/sink-live-check.js';
import { warehouseSinkProps } from '../src/sink-props.js';
import { invokeSinkAction, sinkMappingById } from '../src/sinks.js';
import { invokeSnowflakeSqlApi, snowflakeStatement } from '../src/snowflake.js';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing test fixture');
  return value;
}
const mapping = pieceMapping('snowflake');
const ctx: ConnectorContext<PieceConfig> = {
  connectionId: 'connection',
  ingestRunId: 'run',
  now: () => new Date().toISOString(),
  config: {
    enabled: true,
    account: 'myorg-account1',
    database: 'COMMUNITY',
    warehouse: 'WH',
    role: 'OCMGR',
  },
  credentials: {
    programmaticAccessToken: 'test-pat',
    password: 'legacy-password',
    secret: 'gateway-secret',
  },
};
const id = '018f0000-0000-7000-8000-000000000010';
// SQL API reference example: Snowflake query handles have non-RFC variant/version bits.
const statementHandle = '019c07a7-0000-df4f-0000-001000067872';
const success = () =>
  Response.json({
    code: '090001',
    statementHandle,
    message: 'secret provider echo test-pat',
    data: [['never return this']],
  });
const props = (fields: Record<string, unknown>) =>
  warehouseSinkProps(mapping.piece.name, ctx.config, {
    match_column: 'member_id',
    table_column_values: { member_id: id, ...fields },
  });
const invoke = (fetcher: typeof fetch, extra = {}) =>
  callPiece(
    mapping,
    ctx,
    {
      kind: 'action',
      name: 'upsert_row',
      propsValue: props({ name: 'Ada', redacted: false, ...extra }),
    },
    { snowflakeFetch: fetcher },
  );
it('reports which columns of a checked table reject null', async () => {
  const column = (name: string, nullable: boolean) => ({ name, nullable, type: 'text' });
  const reply = await callPiece(
    mapping,
    ctx,
    { kind: 'action', name: 'upsert_row', propsValue: { ...props({}), ocmgr_check: true } },
    {
      snowflakeFetch: async () =>
        Response.json({
          code: '090001',
          resultSetMetaData: { rowType: [column('MEMBER_ID', false), column('NAME', true)] },
          data: [],
        }),
    },
  );
  expect(reply).toMatchObject({
    result: { body: { targetColumns: 'present', notNull: ['MEMBER_ID'] } },
  });
});
it.each([
  ['0', '1', true],
  ['1', '1', false],
  ['0', '0', false],
] as const)('only accepts exact merge totals %s %s', async (i, u, confirmed) => {
  const reply = await invoke(async () =>
    Response.json({
      code: '090001',
      resultSetMetaData: {
        rowType: [{ name: 'number of rows inserted' }, { name: 'number of rows updated' }],
      },
      data: [[i, u]],
    }),
  );
  expect(reply.ok).toBe(true);
  if (confirmed) expect(reply).toHaveProperty('result.body.singleRow', true);
  else expect(reply).not.toHaveProperty('result.body.singleRow');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  egress.configureEgress('allow');
});

it('uses the pinned HTTP boundary in deny mode, never the SDK, and withholds provider prose', async () => {
  egress.configureEgress('deny');
  const native = vi.fn<typeof fetch>().mockResolvedValue(success());
  vi.spyOn(egress, 'policyFetch').mockImplementation(
    egress.egressFetch('deny', native, { lookup: async () => ['93.184.216.34'] }),
  );
  const result = await callPiece(mapping, ctx, { kind: 'verify' });
  expect(result).toMatchObject({ ok: true, result: { valid: true } });
  expect(JSON.stringify(result)).not.toContain('test-pat');
  expect(JSON.stringify(result)).not.toContain('never return');
  const [url, init] = native.mock.calls[0] ?? [];
  expect(String(url)).toMatch(
    /^https:\/\/myorg-account1.snowflakecomputing.com\/api\/v2\/statements\?requestId=/,
  );
  expect(init).toMatchObject({
    redirect: 'error',
    headers: {
      Authorization: 'Bearer test-pat',
      'X-Snowflake-Authorization-Token-Type': 'PROGRAMMATIC_ACCESS_TOKEN',
    },
  });
  expect(init).toHaveProperty('dispatcher');
  expect(JSON.stringify(init)).not.toContain('legacy-password');
  expect(JSON.stringify(init)).not.toContain('gateway-secret');
  expect(
    await invokePiece({
      piecesDir: '/nonexistent',
      name: mapping.piece.name,
      version: mapping.piece.version,
      invocation: PieceInvocation.parse({ kind: 'verify' }),
    }),
  ).toEqual({ ok: false, error: 'sandbox' });
});

it('refuses DNS resolving to a private address before sending credentials', async () => {
  const native = vi.fn<typeof fetch>();
  const result = await invokeSnowflakeSqlApi(
    PieceInvocation.parse({
      kind: 'verify',
      auth: { props: { ...ctx.config, programmaticAccessToken: 'test-pat' } },
    }),
    1000,
    egress.egressFetch('deny', native, { lookup: async () => ['127.0.0.1'] }),
  );
  expect(result).toMatchObject({ ok: false, error: 'failed' });
  expect(native).not.toHaveBeenCalled();
});

it('binds hostile strings, booleans, numbers and nulls without interpolating values into SQL', () => {
  const hostile = "'); DROP TABLE PEOPLE; --";
  const query = snowflakeStatement(
    props({ name: hostile, redacted: true, activity_90d: 4, score: 1.5, email: null }),
  );
  expect(query.statement).not.toContain(hostile);
  expect(query.statement).toContain('MERGE INTO "COMMUNITY"."PUBLIC"."OCMGR_MEMBERS"');
  expect(query.bindings).toEqual({
    '1': { type: 'TEXT', value: id },
    '2': { type: 'TEXT', value: hostile },
    '3': { type: 'BOOLEAN', value: 'true' },
    '4': { type: 'FIXED', value: '4' },
    '5': { type: 'REAL', value: '1.5' },
    '6': { type: 'TEXT', value: null },
  });
  expect(() => snowflakeStatement({ ...props({}), table: 'x; DROP TABLE x' })).toThrow();
  expect(() => snowflakeStatement(props({ 'x";SELECT 1': 'a' }))).toThrow();
});

it.each(['https://evil.example', 'x/../../evil', 'x:443', 'x@evil', 'x..y', 'x?foo'])(
  'refuses malformed account %s without a network request',
  async (account) => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      callPiece(
        mapping,
        { ...ctx, config: { ...ctx.config, account } },
        { kind: 'verify' },
        { snowflakeFetch: fetcher },
      ),
    ).rejects.toThrow('Snowflake requires');
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it('gives legacy password connections an actionable upgrade error without using the password', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const result = await createPieceConnector(mapping, { snowflakeFetch: fetcher }).verify({
    ...ctx,
    credentials: { username: 'old', password: 'legacy-password' },
  });
  expect(result.ok).toBe(false);
  expect(result.message).toContain('programmaticAccessToken');
  expect(result.message).not.toContain('legacy-password');
  expect(fetcher).not.toHaveBeenCalled();
});

it('polls only a validated handle on the original origin, ignoring returned URLs', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { code: '333334', statementHandle, statementStatusUrl: 'https://evil.example/token' },
        { status: 202 },
      ),
    )
    .mockResolvedValueOnce(success());
  const pending = invoke(fetcher);
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true });
  expect(fetcher.mock.calls[1]?.[0]).toBe(
    `https://myorg-account1.snowflakecomputing.com/api/v2/statements/${statementHandle}`,
  );
  expect(fetcher.mock.calls[1]?.[1]?.redirect).toBe('error');
});

it.each([
  '../other',
  'https://evil.example/path',
  `${statementHandle}?redirect=1`,
  'x'.repeat(100),
])('rejects invalid async handle %s without following its path', async (invalidHandle) => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ code: '333334', statementHandle: invalidHandle }, { status: 202 }),
    );
  await expect(invoke(fetcher)).rejects.toThrow('failed');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('bounds pending statements and never reports 202 as a delivered row', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ code: '333334', statementHandle }, { status: 202 }),
    );
  const result = await invokeSnowflakeSqlApi(
    PieceInvocation.parse({
      kind: 'verify',
      auth: { props: { ...ctx.config, programmaticAccessToken: 'test-pat' } },
    }),
    20,
    fetcher,
  );
  expect(result).toMatchObject({ ok: false, error: 'timeout' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  [401, 'skipped'],
  [403, 'skipped'],
  [422, 'skipped'],
  [429, 'retry'],
  [503, 'retry'],
] as const)('classifies %s without leaking provider errors', async (status, expected) => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { message: 'test-pat personal data' },
        { status, headers: { 'retry-after': '120' } },
      ),
    );
  const sink = sinkMappingById('snowflake');
  const result = await invokeSinkAction(ctx, {
    sink,
    piece: mapping,
    action: required(sink.sink.actions.upsert),
    tokens: { fields: { member_id: id, name: 'Ada' } },
    runtime: { snowflakeFetch: fetcher },
  });
  expect(result.status).toBe(expected);
  expect(JSON.stringify(result)).not.toContain('test-pat');
  if (status === 429) expect(result).toMatchObject({ seconds: 120 });
});

it('keeps a Retry-After date on an empty rate-limit response', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-02T12:00:00Z'));
  const result = await invokeSnowflakeSqlApi(
    PieceInvocation.parse({
      kind: 'verify',
      auth: { props: { ...ctx.config, programmaticAccessToken: 'test-pat' } },
    }),
    1000,
    async () =>
      new Response(null, {
        status: 429,
        headers: { 'Retry-After': 'Fri, 02 Oct 2026 14:00:00 GMT' },
      }),
  );
  expect(result).toMatchObject({ ok: false, error: 'rate_limit', retryAfterSeconds: 7200 });
});

it.each([
  [429, 'rate_limit'],
  [503, 'http'],
  [302, 'failed'],
] as const)(
  'keeps the HTTP %s outcome when the response stream has failed',
  async (status, error) => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error('Response socket closed'));
      },
    });
    const result = await invokeSnowflakeSqlApi(
      durableInvocation(),
      1000,
      async () => new Response(body, { status }),
    );
    expect(result).toMatchObject({ ok: false, error });
  },
);

it.each(['upsert', 'redact'] as const)(
  'retries %s after SQL API HTTP 408 with the same durable request ID',
  async (action) => {
    const sink = sinkMappingById('snowflake');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ message: 'test-pat personal data' }, { status: 408 }))
      .mockResolvedValueOnce(success());
    const input = {
      sink,
      piece: mapping,
      action: required(sink.sink.actions[action]),
      tokens: { fields: { member_id: id, name: null, redacted: true } },
      runtime: { snowflakeFetch: fetcher },
      delivery: { id, sinkId: id, sequence: 1, createdAt: new Date().toISOString() },
    };
    await expect(invokeSinkAction(ctx, input)).rejects.toThrow('Piece invocation failed: timeout');
    await expect(invokeSinkAction(ctx, input)).resolves.toMatchObject({ status: 'ok' });
    expect(fetcher.mock.calls[1]?.[0]).toBe(fetcher.mock.calls[0]?.[0]);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('&retry=true');
  },
);

it.each(['upsert', 'redact'] as const)(
  'keeps %s retryable on documented SQL cancellation and timeout failures',
  async (action) => {
    const sink = sinkMappingById('snowflake');
    for (const failure of [
      { code: '000604', sqlState: '57014' },
      { code: '000630' },
      { sqlState: '57014' },
    ]) {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ ...failure, message: 'test-pat personal data' }, { status: 422 }),
        );
      // The engine defers thrown invocation failures; a resolved `skipped`
      // outcome instead discards the delivery permanently, including erasures.
      await expect(
        invokeSinkAction(ctx, {
          sink,
          piece: mapping,
          action: required(sink.sink.actions[action]),
          tokens: { fields: { member_id: id, name: null, redacted: true } },
          runtime: { snowflakeFetch: fetcher },
        }),
      ).rejects.toThrow('Piece invocation failed: timeout');
    }
  },
);

const durableInvocation = (requestProtocol: 1 | 2 = 1) =>
  PieceInvocation.parse({
    kind: 'action',
    name: 'upsert_row',
    propsValue: {
      ...props({ name: 'Ada' }),
      ocmgr_request_id: id,
      ocmgr_request_protocol: requestProtocol,
    },
    auth: { props: { ...ctx.config, programmaticAccessToken: 'test-pat' } },
  });
const cancelled = (handle = statementHandle, status = 422) =>
  Response.json(
    {
      code: '000630',
      sqlState: '57014',
      statementHandle: handle,
      message: 'test-pat personal data',
    },
    { status },
  );

it.each(['upsert', 'redact'] as const)(
  'recovers %s after an explicitly cancelled SQL statement with a stable successor request',
  async (action) => {
    for (const status of [408, 422]) {
      const sink = sinkMappingById('snowflake');
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(cancelled(statementHandle, status))
        .mockResolvedValueOnce(success());
      const result = await invokeSinkAction(ctx, {
        sink,
        piece: mapping,
        action: required(sink.sink.actions[action]),
        tokens: { fields: { member_id: id, name: null, redacted: true } },
        runtime: { snowflakeFetch: fetcher },
        delivery: { id, sinkId: id, sequence: 1, createdAt: new Date().toISOString() },
      });
      expect(result.status).toBe('ok');
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[0]).not.toBe(fetcher.mock.calls[0]?.[0]);
      expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[0]?.[1]?.body);
      expect(String(fetcher.mock.calls[1]?.[0])).toContain('&retry=true');
      expect(JSON.stringify(result)).not.toContain('test-pat');
    }
  },
);

it('deduplicates a successor whose successful response was lost before the next delivery attempt', async () => {
  let original: string | undefined;
  let successor: string | undefined;
  let committed = 0;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const address = String(url);
    original ??= address;
    if (address === original) return cancelled();
    if (successor === undefined) {
      successor = address;
      committed++;
      throw new TypeError('connection lost after commit');
    }
    expect(address).toBe(successor);
    return success();
  });
  const invocation = durableInvocation();
  await expect(invokeSnowflakeSqlApi(invocation, 1000, fetcher)).resolves.toMatchObject({
    ok: false,
    error: 'failed',
  });
  await expect(invokeSnowflakeSqlApi(invocation, 1000, fetcher)).resolves.toMatchObject({
    ok: true,
  });
  expect(committed).toBe(1);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
    original,
    successor,
    original,
    successor,
  ]);
});

it('reconstructs multiple terminal cancellations without changing their successor identities', async () => {
  const handles = [statementHandle, '019c07a7-0000-df4f-0000-001000067873'];
  const ids: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const address = String(url);
    if (!ids.includes(address)) ids.push(address);
    const index = ids.indexOf(address);
    return index < handles.length ? cancelled(handles[index]) : success();
  });
  for (let i = 0; i < 2; i++)
    await expect(invokeSnowflakeSqlApi(durableInvocation(), 1000, fetcher)).resolves.toMatchObject({
      ok: true,
    });
  expect(ids).toHaveLength(3);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([...ids, ...ids]);
});

it('reconstructs the same successor when the terminal GUID changes letter casing', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(cancelled(statementHandle))
    .mockResolvedValueOnce(success())
    .mockResolvedValueOnce(cancelled(statementHandle.toUpperCase()))
    .mockResolvedValueOnce(success());
  for (let i = 0; i < 2; i++)
    await expect(invokeSnowflakeSqlApi(durableInvocation(), 1000, fetcher)).resolves.toMatchObject({
      ok: true,
    });
  expect(fetcher.mock.calls[2]?.[0]).toBe(fetcher.mock.calls[0]?.[0]);
  expect(fetcher.mock.calls[3]?.[0]).toBe(fetcher.mock.calls[1]?.[0]);
  expect(fetcher.mock.calls[1]?.[0]).not.toBe(fetcher.mock.calls[0]?.[0]);
});

it.each([
  { code: '000630' },
  { code: '000630', statementHandle: '../other' },
  { code: '001003', sqlState: '42000', statementHandle },
  { statementHandle },
])('does not advance an ambiguous or non-cancellation response: %j', async (failure) => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(failure, { status: 408 }));
  for (let i = 0; i < 2; i++)
    expect((await invokeSnowflakeSqlApi(durableInvocation(), 1000, fetcher)).ok).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0]?.[0]).toBe(fetcher.mock.calls[1]?.[0]);
});

it.each([undefined, null, 123, '../other', 'not-a-guid', {}])(
  'keeps confirmed cancellations retryable without advancing invalid handle %j',
  async (handle) => {
    for (const status of [408, 422]) {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          Response.json({ code: '000630', statementHandle: handle }, { status }),
        );
      for (let i = 0; i < 2; i++)
        await expect(
          invokeSnowflakeSqlApi(durableInvocation(), 1000, fetcher),
        ).resolves.toMatchObject({
          ok: false,
          error: 'timeout',
        });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[0]?.[0]).toBe(fetcher.mock.calls[1]?.[0]);
    }
  },
);

it('keeps the original request after a transport failure or service error', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('transport failure'))
    .mockResolvedValueOnce(Response.json({ message: 'unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(success());
  const invocation = durableInvocation();
  expect((await invokeSnowflakeSqlApi(invocation, 1000, fetcher)).ok).toBe(false);
  expect((await invokeSnowflakeSqlApi(invocation, 1000, fetcher)).ok).toBe(false);
  expect((await invokeSnowflakeSqlApi(invocation, 1000, fetcher)).ok).toBe(true);
  expect(new Set(fetcher.mock.calls.map(([url]) => String(url))).size).toBe(1);
});

it('recovers cancellation discovered by polling without trusting provider status URLs', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: '333334', statementHandle }, { status: 202 }))
    .mockResolvedValueOnce(
      Response.json(
        { code: '000630', statementHandle, statementStatusUrl: 'https://evil.example/token' },
        { status: 422 },
      ),
    )
    .mockResolvedValueOnce(success());
  const pending = invokeSnowflakeSqlApi(durableInvocation(), 30000, fetcher);
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true });
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'POST']);
  expect(
    fetcher.mock.calls.every(
      ([url]) => new URL(String(url)).origin === 'https://myorg-account1.snowflakecomputing.com',
    ),
  ).toBe(true);
});

it('bounds terminal cancellation chains and stops repeated terminal handles', async () => {
  let count = 0;
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      cancelled(`019c07a7-0000-df4f-0000-${String(++count).padStart(12, '0')}`),
    );
  await expect(invokeSnowflakeSqlApi(durableInvocation(), 30000, fetcher)).resolves.toMatchObject({
    ok: false,
    error: 'timeout',
  });
  expect(fetcher).toHaveBeenCalledTimes(30);
  const repeated = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(cancelled(statementHandle))
    .mockResolvedValueOnce(cancelled(statementHandle.toUpperCase()));
  await expect(invokeSnowflakeSqlApi(durableInvocation(), 1000, repeated)).resolves.toMatchObject({
    ok: false,
    error: 'timeout',
  });
  expect(repeated).toHaveBeenCalledTimes(2);
});

it.each([
  { code: '001003', sqlState: '42000' },
  { code: '100038', sqlState: '22018' },
  { code: '999999', sqlState: 'ZZZZZ' },
])('keeps SQL/schema/value errors terminal without exposing prose: %j', async (failure) => {
  const sink = sinkMappingById('snowflake');
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ ...failure, message: 'test-pat personal data' }, { status: 422 }),
    );
  const result = await invokeSinkAction(ctx, {
    sink,
    piece: mapping,
    action: required(sink.sink.actions.upsert),
    tokens: { fields: { member_id: id } },
    runtime: { snowflakeFetch: fetcher },
  });
  expect(result).toMatchObject({ status: 'skipped', code: 422 });
  expect(result).toHaveProperty('reason', expect.stringContaining('Snowflake transport failed:'));
});

it('reuses the durable delivery request ID across retries', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => success());
  const sink = sinkMappingById('snowflake');
  const input = {
    sink,
    piece: mapping,
    action: required(sink.sink.actions.upsert),
    tokens: { fields: { member_id: id, name: 'Ada' } },
    runtime: { snowflakeFetch: fetcher },
    delivery: { id, sinkId: id, sequence: 1, createdAt: new Date().toISOString() },
  };
  await invokeSinkAction(ctx, input);
  await invokeSinkAction(ctx, input);
  const urls = fetcher.mock.calls.map(([url]) => String(url));
  expect(urls[0]).toBe(urls[1]);
  expect(urls[0]).toContain('&retry=true');
  await invokeSinkAction(ctx, {
    ...input,
    tokens: { fields: { member_id: id, name: null, redacted: true } },
  });
  expect(String(fetcher.mock.calls[2]?.[0])).not.toBe(urls[0]);
});

it.each(['snowflake', 'snowflake-organisations'])(
  '%s verifies all target columns without writing a row',
  async (kind) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const sink = sinkMappingById(kind);
    const result = await invokeSinkAction(ctx, {
      sink,
      piece: mapping,
      action: required(sink.sink.key_property_check),
      tokens: {},
      runtime: { snowflakeFetch: fetcher },
    });
    expect(result.status).toBe('ok');
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.statement).toMatch(/^SELECT .+ WHERE 1 = 0$/);
    for (const field of sink.fields)
      expect(body.statement).toContain(`"${field.to.toUpperCase()}"`);
    expect(body.statement).toContain(
      kind.endsWith('organisations') ? '"OCMGR_ORGANISATIONS"' : '"OCMGR_MEMBERS"',
    );
    expect(body.statement).toContain(kind.endsWith('organisations') ? '"DISSOLVED"' : '"REDACTED"');
  },
);

it('the live check executes the production SQL API tombstone transport', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
  const result = await runSinkLiveCheck(
    sinkMappingById('snowflake'),
    mapping,
    ctx.config,
    SinkLiveCheckOptions.parse({}),
    ctx,
    { snowflakeFetch: fetcher },
  );
  expect(result.ok).toBe(true);
  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(body.statement).toContain('MERGE INTO');
  expect(Object.values(body.bindings)).toContainEqual({ type: 'BOOLEAN', value: 'true' });
  expect(
    Object.values(body.bindings).filter((v) => (v as { value: unknown }).value === null),
  ).toHaveLength(sinkMappingById('snowflake').fields.length - 1);
});

it.each([{}, { code: '390303' }, { code: '333334' }])(
  'does not verify an invalid 200 envelope %j',
  async (body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
    const result = await createPieceConnector(mapping, { snowflakeFetch: fetcher }).verify(ctx);
    expect(result.ok).toBe(false);
  },
);
it('gives a rejected PAT a safe repair message', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ message: 'test-pat' }, { status: 401 }));
  const result = await createPieceConnector(mapping, { snowflakeFetch: fetcher }).verify(ctx);
  expect(result.ok).toBe(false);
  expect(result.message).toContain('expired or revoked PAT');
  expect(result.message).not.toContain('test-pat');
});

it.each([
  [
    { code: '000630', sqlState: '57014' },
    {
      providerCode: '000630',
      sqlState: '57014',
      handlePresent: false,
      handleValid: false,
      recoveryBlocked: 'legacy_request_identity',
    },
  ],
  [
    { code: '630', statementHandle: null },
    { providerCode: '630', handlePresent: true, handleValid: false },
  ],
  [
    { code: 'private-token', sqlState: 'private SQL', statementHandle: 'private-token' },
    { handlePresent: true, handleValid: false },
  ],
  [
    { code: 630, sqlState: {}, statementHandle },
    { handlePresent: true, handleValid: true },
  ],
])(
  'retains only bounded response diagnostics without changing classification: %j',
  async (body, expected) => {
    const result = await invokeSnowflakeSqlApi(
      durableInvocation(),
      1000,
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json(
            { ...body, message: 'private-token SELECT secret', data: ['private-token'] },
            { status: 408 },
          ),
        ),
    );
    expect(result).toEqual({
      ok: false,
      error: 'timeout',
      snowflake: {
        stage: 'decode',
        operation: 'submit',
        failure: 'timeout',
        httpStatus: 408,
        ...expected,
      },
    });
    expect(PieceOutcome.safeParse(result).success).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/private|SELECT|019c07a7/);
  },
);

it('reports malformed JSON versus a decoded invalid envelope without retaining either', async () => {
  const malformed = await invokeSnowflakeSqlApi(
    durableInvocation(),
    1000,
    vi.fn<typeof fetch>().mockResolvedValue(new Response('private-token', { status: 422 })),
  );
  expect(malformed).toEqual({
    ok: false,
    error: 'failed',
    snowflake: { stage: 'response', operation: 'submit', failure: 'failed', httpStatus: 422 },
  });
  const envelope = await invokeSnowflakeSqlApi(
    durableInvocation(),
    1000,
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ code: '333334', statementHandle: 'private-token' }, { status: 202 }),
      ),
  );
  expect(envelope).toEqual({
    ok: false,
    error: 'failed',
    snowflake: {
      stage: 'decode',
      operation: 'submit',
      failure: 'failed',
      httpStatus: 202,
      providerCode: '333334',
      handlePresent: true,
      handleValid: false,
    },
  });
});

it('drops previous response metadata before a successor transport failure', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ code: '000630', sqlState: '57014', statementHandle }, { status: 422 }),
    )
    .mockRejectedValueOnce(new Error('private-token SELECT secret'));
  const result = await invokeSnowflakeSqlApi(durableInvocation(), 1000, fetcher);
  expect(result).toEqual({
    ok: false,
    error: 'failed',
    snowflake: { stage: 'submit', operation: 'submit', failure: 'failed' },
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('carries diagnostic metadata through typed errors and rejects forged additional fields', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { code: '000630', sqlState: '57014', message: 'private-token' },
        { status: 408 },
      ),
    );
  const error = await invoke(fetcher).catch((e: unknown) => e);
  expect(pieceFailureDetails(error)).toEqual({
    failure: 'timeout',
    snowflake: {
      stage: 'decode',
      operation: 'submit',
      failure: 'timeout',
      httpStatus: 408,
      providerCode: '000630',
      sqlState: '57014',
      handlePresent: false,
      handleValid: false,
      recoveryBlocked: 'legacy_request_identity',
    },
  });
  expect(snowflakeFailureReason(pieceFailureDetails(error)?.snowflake)).toContain(
    '"providerCode":"000630"',
  );
  expect(safeSnowflakeDiagnostic({ stage: 'submit', message: 'private-token' })).toBeUndefined();
  expect(safeSnowflakeDiagnostic({ stage: 'submit', httpStatus: 999 })).toBeUndefined();
  expect(
    snowflakeFailureReason({ stage: 'submit', providerCode: 'private-token' }),
  ).toBeUndefined();
});

it('distinguishes malformed polling responses from submission without leaking the prior handle', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: '333334', statementHandle }, { status: 202 }))
    .mockResolvedValueOnce(new Response('private-token', { status: 408 }));
  const pending = invokeSnowflakeSqlApi(durableInvocation(), 30000, fetcher);
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result).toEqual({
    ok: false,
    error: 'failed',
    snowflake: { stage: 'response', operation: 'poll', failure: 'failed', httpStatus: 408 },
  });
  expect(JSON.stringify(result)).not.toContain(statementHandle);
});

it('reports a cancelled statement as cancelled, keeping its request identity for the retry', async () => {
  const controller = new AbortController();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(
    (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        controller.abort();
      }),
  );
  expect(
    await invokeSnowflakeSqlApi(durableInvocation(), 30000, fetcher, controller.signal),
  ).toEqual({
    ok: false,
    error: 'cancelled',
    dispatched: true,
  });
});

it('preserves the failure category when a polling fetch aborts', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: '333334', statementHandle }, { status: 202 }))
    .mockRejectedValueOnce(new Error('private-token'));
  const pending = invokeSnowflakeSqlApi(durableInvocation(), 30000, fetcher);
  await vi.runAllTimersAsync();
  expect(await pending).toEqual({
    ok: false,
    error: 'failed',
    snowflake: { stage: 'poll', operation: 'poll', failure: 'failed' },
  });
});

it.each(['invalid-first', 'valid-first'] as const)(
  'v2 recovers lost successor success across %s cancellation responses and a fresh invocation',
  async (order) => {
    let original: string | undefined;
    let successor: string | undefined;
    let originalResponses = 0;
    let committed = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const address = String(url);
      original ??= address;
      if (address === original) {
        const valid = (originalResponses++ === 0) === (order === 'valid-first');
        return cancelled(valid ? statementHandle : 'not-a-guid', 408);
      }
      if (successor === undefined) {
        successor = address;
        committed++;
        throw new TypeError('lost response after commit');
      }
      expect(address).toBe(successor);
      return success();
    });
    expect(await invokeSnowflakeSqlApi(durableInvocation(2), 1000, fetcher)).toMatchObject({
      ok: false,
      error: 'failed',
    });
    // Reconstruct the invocation: nothing from the first host process survives.
    expect(await invokeSnowflakeSqlApi(durableInvocation(2), 1000, fetcher)).toMatchObject({
      ok: true,
    });
    expect(committed).toBe(1);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      original,
      successor,
      original,
      successor,
    ]);
  },
);

it.each(['upsert', 'redact'] as const)(
  'propagates the persisted v2 protocol to %s cancellation recovery',
  async (action) => {
    const sink = sinkMappingById('snowflake');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(cancelled('malformed', 408))
      .mockResolvedValueOnce(success());
    expect(
      await invokeSinkAction(ctx, {
        sink,
        piece: mapping,
        action: required(sink.sink.actions[action]),
        tokens: { fields: { member_id: id, name: null, redacted: true } },
        runtime: { snowflakeFetch: fetcher },
        delivery: {
          id,
          sinkId: id,
          sequence: 1,
          createdAt: new Date().toISOString(),
          requestProtocol: 2,
        },
      }),
    ).toMatchObject({ status: 'ok' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[0]).not.toBe(fetcher.mock.calls[0]?.[0]);
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[0]?.[1]?.body);
  },
);

it('v2 reconstructs several cancelled generations despite changing handle shapes', async () => {
  const ids: string[] = [];
  let restart = false;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const address = String(url);
    if (!ids.includes(address)) ids.push(address);
    const generation = ids.indexOf(address);
    if (generation === 2) return success();
    const valid = restart ? generation === 1 : generation === 0;
    return cancelled(valid ? statementHandle : '../invalid');
  });
  expect(await invokeSnowflakeSqlApi(durableInvocation(2), 1000, fetcher)).toMatchObject({
    ok: true,
  });
  restart = true;
  expect(await invokeSnowflakeSqlApi(durableInvocation(2), 1000, fetcher)).toMatchObject({
    ok: true,
  });
  expect(ids).toHaveLength(3);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([...ids, ...ids]);
});

it.each([
  { code: '000630', statementHandle: 'bad' },
  { sqlState: '57014', statementHandle: 'bad' },
  { code: '001003', sqlState: '42000', statementHandle: 'bad' },
  { statementHandle: 'bad' },
])('v2 never advances on incomplete cancellation evidence %j', async (body) => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(body, { status: 408 }));
  for (let i = 0; i < 2; i++)
    expect(await invokeSnowflakeSqlApi(durableInvocation(2), 1000, fetcher)).toMatchObject({
      ok: false,
    });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1]?.[0]).toBe(fetcher.mock.calls[0]?.[0]);
});

it('v2 bounds repeated malformed-handle cancellations to thirty submissions', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => cancelled('bad', 408));
  expect(await invokeSnowflakeSqlApi(durableInvocation(2), 30000, fetcher)).toMatchObject({
    ok: false,
    error: 'timeout',
  });
  expect(fetcher).toHaveBeenCalledTimes(30);
  expect(new Set(fetcher.mock.calls.map(([url]) => String(url))).size).toBe(30);
  expect(fetcher.mock.calls.every(([, init]) => init?.method === 'POST')).toBe(true);
});

it('legacy delivery fails closed rather than changing identity after a lost successor response', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(cancelled())
    .mockRejectedValueOnce(new TypeError('lost committed response'))
    .mockResolvedValueOnce(cancelled('bad', 408));
  expect(await invokeSnowflakeSqlApi(durableInvocation(1), 1000, fetcher)).toMatchObject({
    ok: false,
  });
  const result = await invokeSnowflakeSqlApi(durableInvocation(1), 1000, fetcher);
  expect(result).toMatchObject({
    ok: false,
    snowflake: { recoveryBlocked: 'legacy_request_identity' },
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[2]?.[0]).toBe(fetcher.mock.calls[0]?.[0]);
  const reason = snowflakeFailureReason('snowflake' in result ? result.snowflake : undefined);
  expect(reason).toContain('Check the destination record and query history');
  expect(reason).not.toContain('test-pat');
});

it.each([true, false])('traces Snowflake polling sleeps (enabled=%s)', async (enabled) => {
  const { memorySpans } = await import('../../../telemetry/test/spans.js');
  const spans = memorySpans();
  if (!enabled) await spans.shutdown();
  try {
    vi.useFakeTimers();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: '333334', statementHandle }, { status: 202 }))
      .mockResolvedValueOnce(success());
    const pending = invoke(fetcher);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ ok: true });
    vi.useRealTimers();
    const collected = await spans.collect();
    expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
      enabled
        ? [
            {
              name: 'pacing.wait',
              attributes: { 'pacing.reason': 'snowflake.poll', 'pacing.planned_ms': 1000 },
            },
          ]
        : [],
    );
  } finally {
    if (enabled) await spans.shutdown();
    vi.useRealTimers();
  }
});
