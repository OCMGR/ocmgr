import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  AnalyticsSinkConfig,
  createPieceConnector,
  nullableSinkColumns,
  pieceMapping,
  sheetHeader,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeSheets, SPREADSHEET } from '../../pieces/host/test/sheets-fake.js';
import { createConnection } from '../src/connections.js';
import { warehouseActivityRow } from '../src/sinks/warehouse-activity.js';
import { createSink, type SinkRuntime, updateSink, verifySink } from '../src/sinks.js';

/** The columns that an erasure leaves without a value in an activity's row. */
const emptied = () =>
  Object.entries(
    warehouseActivityRow({
      sinkId: 'sink',
      activityId: 'activity',
      memberId: 'member',
      userId: 'member',
      type: 'message.posted',
      source: 'slack',
      connectionId: 'connection',
      occurredAt: new Date(),
      ref: null,
      payload: {},
      tags: [],
      groups: [],
      config: AnalyticsSinkConfig.parse({}),
      personal: false,
      version: 'event',
      redacted: true,
    }),
  )
    .filter(([, value]) => value === null)
    .map(([column]) => column);

describe.skipIf(databaseUrl() === null)('warehouse verification', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `warehouse:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    await t.pool.query('create schema "Exports"');
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(
    mapping: string,
    config: Record<string, string>,
    credentials: Record<string, string>,
  ) {
    const ws = await seedWorkspace(t.system);
    const piece = pieceMapping(mapping.replace(/-(organisations|activities)$/, ''));
    const connector = createPieceConnector(piece, {}) as unknown as Connector;
    const sink = await t.db.tenant(ws, async (tx) => {
      const c = await createConnection(
        tx,
        { kind: `piece:${piece.id}`, config, credentials },
        connector,
      );
      return createSink(tx, { mapping, name: 'Export', connectionId: c.id });
    });
    return {
      verify: (invoke: NonNullable<SinkRuntime['invoke']>) =>
        verifySink(t.db, ws, sink.id, { connectorFor: () => connector, invoke }),
      enable: () => t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true })),
      read: () =>
        t.db.tenant(
          ws,
          async (tx) =>
            (await tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)))[0],
        ),
    };
  }

  const postgres = {
    host: 'example.test',
    database: 'warehouse',
    schema: 'Exports',
    table: 'People',
    organisations_table: 'Companies',
    activities_table: 'Events',
  };
  const login = { user: 'writer', password: 'test' };
  const execute: NonNullable<SinkRuntime['invoke']> = async (_mapping, { propsValue }) => {
    const query = String(propsValue.query);
    expect(query.trimStart()).toMatch(/^select\b/i);
    const result = await t.pool.query(query, propsValue.args as unknown[]);
    return { ok: true, result: result.rows, store: {} };
  };

  it.each([
    ['postgres', 'People', 'member_id', 'redacted'],
    ['postgres-organisations', 'Companies', 'organisation_id', 'dissolved'],
    ['postgres-activities', 'Events', 'activity_id', 'redacted'],
  ] as const)(
    'checks the exact %s target without writing to it',
    async (mapping, name, key, status) => {
      const f = await fixture(mapping, postgres, login);
      const table = `"Exports"."${name}"`;
      const fields = new Set([
        ...sinkMappingById(mapping).fields.map((field) => field.to),
        'version',
        status,
      ]);
      const columns = [...fields].map(
        (field) => `"${field}" ${field === status ? 'boolean' : 'text'}`,
      );
      expect(await f.verify(execute)).toMatchObject({
        ok: false,
        message: expect.stringContaining('table not found'),
      });
      await t.pool.query(`create table ${table} (${columns.join(', ')})`);
      expect(await f.verify(execute)).toMatchObject({
        ok: false,
        message: expect.stringContaining(`unique index on ${key}`),
      });
      await expect(f.enable()).rejects.toThrow(/verif/i);
      await t.pool.query(`
        create unique index on ${table} (${key},version);
        create unique index on ${table} (${key}) where version is not null;
        create unique index on ${table} (lower(${key}))`);
      expect((await f.verify(execute)).ok).toBe(false);
      await t.pool.query(
        `alter table ${table} add constraint deferred_key_${name} unique (${key}) deferrable`,
      );
      expect((await f.verify(execute)).ok).toBe(false);
      await t.pool.query(
        `create unique index usable_${name} on ${table} (${key}) include (version)`,
      );
      expect((await f.verify(execute)).ok).toBe(false);
      await t.pool.query(`alter table ${table} drop constraint deferred_key_${name}`);
      expect((await f.verify(execute)).ok).toBe(true);
      expect((await f.read())?.verifiedAt).toBeInstanceOf(Date);
      await t.pool.query(`drop index "Exports".usable_${name}`);
      expect((await f.verify(execute)).ok).toBe(false);
      expect(await f.read()).toMatchObject({
        verifiedAt: null,
        lastError: expect.stringContaining('unique index'),
      });
      await t.pool.query(`alter table ${table} add primary key (${key})`);
      // A role that can see the table may still lack upsert rights. Updating
      // the conflict key itself is not part of Datum's ON CONFLICT statement.
      await t.pool.query(`revoke update on ${table} from current_user`);
      expect(await f.verify(execute)).toMatchObject({
        ok: false,
        message: expect.stringContaining('UPDATE'),
      });
      const updated = [...fields].filter((field) => field !== key).map((field) => `"${field}"`);
      await t.pool.query(`grant update (${updated.join(', ')}) on ${table} to current_user`);
      expect((await f.verify(execute)).ok).toBe(true);
      await t.pool.query(`alter table ${table} rename column ${status} to missing`);
      expect((await f.verify(execute)).ok).toBe(false);
      expect(await f.read()).toMatchObject({
        verifiedAt: null,
        lastError: expect.stringContaining('columns'),
      });
      await t.pool.query(`alter table ${table} rename column missing to ${status}`);
      expect((await f.verify(execute)).ok).toBe(true);
      const nullable = nullableSinkColumns(sinkMappingById(mapping));
      // A workflow event has no connection.
      if (key === 'activity_id')
        expect(nullable).toEqual(expect.arrayContaining(['connection_id', ...emptied()]));
      for (const needed of nullable) {
        await t.pool.query(`alter table ${table} alter column "${needed}" set not null`);
        expect(await f.verify(execute)).toMatchObject({
          ok: false,
          message: expect.stringContaining(`erased: ${needed}.`),
        });
        await t.pool.query(`alter table ${table} alter column "${needed}" drop not null`);
      }
      expect((await t.pool.query(`select * from ${table}`)).rows).toEqual([]);
      await t.pool.query(`alter table ${table} rename to "Old${name}"`);
      expect((await f.verify(execute)).ok).toBe(false);
      expect(await f.read()).toMatchObject({
        verifiedAt: null,
        lastError: expect.stringContaining('table not found'),
      });
    },
  );

  it.each([
    ['snowflake', 'MEMBER_ID'],
    ['snowflake-activities', 'ACTIVITY_ID'],
  ])('refuses a %s table whose columns reject null', async (mapping, key) => {
    const f = await fixture(
      mapping,
      { database: 'COMMUNITY', account: 'test-account', warehouse: 'WH' },
      { programmaticAccessToken: 'test' },
    );
    const verify = (notNull: string[]) =>
      f.verify(async () => ({
        ok: true,
        result: { status: 200, body: { targetColumns: 'present', notNull } },
        store: {},
      }));
    expect(await verify([key, 'TITLE', 'VERSION'])).toMatchObject({
      ok: false,
      message: expect.stringContaining('erased: TITLE.'),
    });
    expect((await verify([key, 'VERSION'])).ok).toBe(true);
  });

  it('rejects an unexpected PostgreSQL result without storing its contents', async () => {
    const f = await fixture('postgres', postgres, login);
    const result = await f.verify(async () => ({
      ok: true,
      result: { status: 200, body: { targetColumns: 'present', detail: 'private response' } },
      store: {},
    }));
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('unreadable') });
    expect(JSON.stringify([result, await f.read()])).not.toContain('private response');
  });

  it.each([
    ['postgres-activities', postgres, login],
    [
      'snowflake',
      { database: 'COMMUNITY', account: 'test-account', warehouse: 'WH' },
      { programmaticAccessToken: 'test' },
    ],
    ['google-sheets', { spreadsheet_id: SPREADSHEET }, { access_token: 'test' }],
  ] as const)(
    'invalidates an old %s verification on a failed probe but preserves it on local backpressure',
    async (mapping, config, credentials) => {
      const f = await fixture(mapping, config, credentials);
      const result =
        mapping === 'snowflake'
          ? { status: 200, body: { targetColumns: 'present' } }
          : [{ access_ok: true, columns_ok: true, key_ok: true }];
      const verified = await f.verify(
        mapping === 'google-sheets'
          ? fakeSheets({ ocmgr_members: [sheetHeader(sinkMappingById(mapping))] }).runtime.invoke
          : async () => ({ ok: true, result, store: {} }),
      );
      expect(verified.ok).toBe(true);
      expect(await f.verify(async () => ({ ok: false, error: 'capacity' }))).toMatchObject({
        ok: false,
        details: { retryable: true },
      });
      expect((await f.read())?.verifiedAt).toBeInstanceOf(Date);
      expect((await f.verify(async () => ({ ok: false, error: 'failed' }))).ok).toBe(false);
      expect(await f.read()).toMatchObject({ verifiedAt: null, lastError: expect.any(String) });
    },
  );
});
