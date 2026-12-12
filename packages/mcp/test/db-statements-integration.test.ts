import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { DbStatementsInput, dbStatementsAccess } from '../src/db-statements.js';

// The standard Postgres 17 harness does not preload pg_stat_statements.
// Unit coverage supplies the happy path independently of that server setting.
describe.skipIf(databaseUrl() === null)('statement extension configuration', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('distinguishes missing extension from a library that was not preloaded', async () => {
    const access = dbStatementsAccess(t.superuser);
    await expect(access.get(DbStatementsInput.parse({}))).rejects.toMatchObject({
      code: 'CONFIG',
      hint: expect.stringContaining('CREATE EXTENSION'),
    });
    await t.superuser.query('CREATE EXTENSION pg_stat_statements');
    const { rows } = await t.superuser.query(
      "select current_setting('shared_preload_libraries') as libraries",
    );
    if (!rows[0].libraries.includes('pg_stat_statements')) {
      await expect(access.get(DbStatementsInput.parse({}))).rejects.toMatchObject({
        code: 'CONFIG',
        hint: expect.stringContaining('shared_preload_libraries'),
      });
    } else {
      const report = await access.get(DbStatementsInput.parse({}));
      expect(report.database).toBe(t.name);
      expect(
        report.statements.every((row) => !row.query.includes('ocmgr_db_statements_report')),
      ).toBe(true);
    }
    const { rows: functions } =
      await t.superuser.query(`select oid::regprocedure::text as signature from pg_proc
      where proname = 'pg_stat_statements_reset'`);
    // PG17's 1.11 extension includes minmax_only; the call omits its default false.
    expect(functions).toContainEqual({
      signature: 'pg_stat_statements_reset(oid,oid,bigint,boolean)',
    });
    await expect(dbStatementsAccess(t.pool).reset()).rejects.toMatchObject({
      code: 'CONFIG',
      hint: expect.stringContaining(
        'GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid,oid,bigint,boolean)',
      ),
    });
  });
});
