import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { validateWarehouseSinkConfig, warehouseSinkProps } from '../src/sink-props.js';
import { snowflakeStatement } from '../src/snowflake.js';

const rows = [
  {
    connection_id: null,
    activity_id: 'a1',
    member_id: 'm',
    tags: ['a'],
    title: null,
    redacted: false,
  },
  {
    connection_id: 'source',
    activity_id: 'a2',
    member_id: 'm',
    tags: [],
    title: null,
    redacted: false,
  },
];
describe('warehouse activity transports', () => {
  it('sends one parameterised Postgres statement per batch', () => {
    const props = warehouseSinkProps(
      '@activepieces/piece-postgres',
      {},
      { columns: rows[0], conflict_target: 'activity_id' },
      undefined,
      rows,
    );
    expect(props.query).toContain('"public"."ocmgr_activities"');
    expect(props.query).toContain('ON CONFLICT ("activity_id")');
    expect(props.args).toEqual([
      null,
      'a1',
      'm',
      '["a"]',
      null,
      false,
      'source',
      'a2',
      'm',
      '[]',
      null,
      false,
    ]);
  });
  it('checks the activity columns and batches one Snowflake MERGE', () => {
    const props = warehouseSinkProps(
      '@activepieces/piece-snowflake',
      { database: 'DB' },
      { table_column_values: rows[0], match_column: 'activity_id' },
      undefined,
      rows,
    );
    expect(props.table).toBe('"DB"."PUBLIC"."OCMGR_ACTIVITIES"');
    const q = snowflakeStatement(props);
    expect(q.statement).toContain('UNION ALL');
    expect(Object.keys(q.bindings)).toHaveLength(12);
    expect(snowflakeStatement({ ...props, ocmgr_check: true }).statement).toContain('WHERE 1 = 0');
  });
  it('S3 writes separate per-delivery tombstones with native arrays', () => {
    const meta = { id: 'd1', sinkId: 's', sequence: 1, createdAt: '2026-11-09T12:00:00Z' };
    const original = warehouseSinkProps(
      '@activepieces/piece-amazon-s3',
      {},
      { line: rows[0] },
      meta,
    );
    const tomb = warehouseSinkProps(
      '@activepieces/piece-amazon-s3',
      {},
      { line: { ...rows[0], tags: [], redacted: true } },
      { ...meta, id: 'd2', sequence: 2 },
    );
    expect(original.fileName).not.toBe(tomb.fileName);
    expect(
      JSON.parse(
        gunzipSync(
          Buffer.from((tomb.file as { ocmgr_base64: string }).ocmgr_base64, 'base64'),
        ).toString(),
      ),
    ).toMatchObject({
      connection_id: null,
      activity_id: 'a1',
      tags: [],
      redacted: true,
      delivery_sequence: 2,
    });
  });
  it('refuses an activities table shared with member or organisation rows', () => {
    expect(() =>
      validateWarehouseSinkConfig(
        '@activepieces/piece-postgres',
        { table: 'same', activities_table: 'same' },
        'c',
        ['member', 'activity'],
      ),
    ).toThrow('separate');
  });
});

import { sinkMappingById } from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { pieceMapping } from '../src/catalogue.js';
import type { PieceConfig } from '../src/connector.js';
import { createWarehouseBatcher } from '../src/warehouse-batch.js';

it('a page waits for every claim or skip, then sends exactly one statement', async () => {
  const dispatch = createWarehouseBatcher(['d1', 'd2', 'skipped']);
  const sink = sinkMappingById('postgres-activities');
  const ctx = {
    connectionId: 'c',
    ingestRunId: 'r',
    config: { enabled: true, host: 'warehouse.example', port: '5432', database: 'db' },
    credentials: { user: 'test', password: 'test' },
    now: () => '2026-11-09T12:00:00Z',
  } as ConnectorContext<PieceConfig>;
  let calls = 0;
  const send = (id: string, index: number) =>
    dispatch(ctx, {
      sink,
      piece: pieceMapping('postgres'),
      action: sink.sink.actions.upsert,
      tokens: { fields: rows[index] },
      delivery: { id, sinkId: 's', sequence: index + 1, createdAt: ctx.now() },
      runtime: {
        invoke: async (_mapping, input) => {
          calls++;
          expect(input.propsValue.args).toHaveLength(12);
          return { ok: true, result: { status: 200 }, store: {} };
        },
      },
    });
  const one = send('d1', 0),
    two = send('d2', 1);
  expect(calls).toBe(0);
  dispatch.settled?.('skipped');
  expect(await Promise.all([one, two])).toMatchObject([{ status: 'ok' }, { status: 'ok' }]);
  expect(calls).toBe(1);
});

it.each(['lost response', 'expired child lease'])(
  'keeps Snowflake batch receipts safe after %s',
  async (scenario) => {
    const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const dispatch = createWarehouseBatcher(ids);
    const sink = sinkMappingById('snowflake-activities');
    const statements: string[] = [];
    const results = await Promise.all(
      ids.map((id, n) =>
        dispatch(
          {
            connectionId: 'c',
            ingestRunId: 'r',
            config: {
              enabled: true,
              account: 'myorg-account1',
              database: 'DB',
              warehouse: 'WH',
              role: 'OCMGR',
            },
            credentials: { programmaticAccessToken: 'fixture' },
            now: () => new Date().toISOString(),
            pieceAdmissionDeadline:
              Date.now() + (scenario === 'expired child lease' && n === 1 ? -1000 : 120_000),
          },
          {
            sink,
            piece: pieceMapping('snowflake'),
            action: sink.sink.actions.upsert,
            tokens: { fields: rows[n] },
            delivery: {
              id,
              sinkId: 's',
              sequence: n + 1,
              requestProtocol: 2,
              createdAt: new Date().toISOString(),
            },
            runtime: {
              snowflakeFetch: async (_url, init) => {
                statements.push(JSON.parse(String(init?.body)).statement);
                throw new Error('Dropped response');
              },
            },
          },
        ),
      ),
    );
    expect(statements).toEqual(
      scenario === 'lost response' ? [expect.stringContaining('UNION ALL')] : [],
    );
    for (const result of results)
      expect(result).toMatchObject(
        scenario === 'lost response'
          ? { status: 'retry', snowflake: { operation: 'submit', stage: 'submit' } }
          : { status: 'retry', paced: true },
      );
  },
);
