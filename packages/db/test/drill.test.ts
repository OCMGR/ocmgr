import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { type DrillCheck, runDatabaseDrill } from '../src/drill.js';

const url = inject('databaseUrl');
const exec = promisify(execFile);

// Use the shared postgres.ts/global-setup harness, but deliberately do not migrate:
// the drill must work before OCMGR roles, extensions or tables exist.
describe.skipIf(url === null)('managed Postgres compatibility drill', () => {
  const name = `cf_test_${randomUUID().replaceAll('-', '')}`;
  const owner = `${name}_owner`;
  let admin: pg.Client;
  let db: pg.Client;
  let superUrl: string;
  let ownerUrl: string;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url as string });
    await admin.connect();
    await admin.query(
      `create role ${owner} login createrole nosuperuser nobypassrls password 'drill-test-only'`,
    );
    await admin.query(`create database ${name} owner ${owner}`);
    const target = new URL(url as string);
    target.pathname = `/${name}`;
    superUrl = target.toString();
    target.username = owner;
    target.password = 'drill-test-only';
    ownerUrl = target.toString();
    db = new pg.Client({ connectionString: superUrl });
    await db.connect();
    await db.query(
      "create table public.untouched (payload text); insert into public.untouched values ('existing workspace sentinel')",
    );
  });

  afterAll(async () => {
    await db?.end();
    if (admin) {
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.query(`drop role if exists ${owner}`);
      await admin.end();
    }
  });

  async function unchanged(checks: DrillCheck[]) {
    const prefix = checks
      .find((c) => c.check === 'scratch_schema')
      ?.detail.match(/ocmgr_drill_[a-f0-9]{32}/)?.[0];
    expect(prefix).toBeDefined();
    expect(
      (await db.query('select nspname from pg_namespace where nspname = $1', [prefix])).rows,
    ).toEqual([]);
    expect(
      (await db.query('select rolname from pg_roles where starts_with(rolname, $1)', [prefix]))
        .rows,
    ).toEqual([]);
    expect((await db.query('select * from public.untouched')).rows).toEqual([
      { payload: 'existing workspace sentinel' },
    ]);
    expect(
      (
        await db.query(
          "select extname from pg_extension where extname in ('pg_trgm', 'unaccent', 'pgcrypto')",
        )
      ).rows,
    ).toEqual([]);
    expect(checks.find((c) => c.check === 'cleanup')?.ok).toBe(true);
  }

  it('passes every required check as superuser, and leaves no objects or data changes', async () => {
    const checks = await runDatabaseDrill(superUrl);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.find((c) => c.check === 'server_version')?.detail).toContain('Postgres 17');
    expect(checks.find((c) => c.check === 'owner_role')?.detail).toContain('superuser=true');
    expect(checks.find((c) => c.check === 'doctor_backup_role')?.detail).toContain('would pass');
    await unchanged(checks);
  });

  it('exposes precisely the missing backup privileges of a CREATEROLE-only database owner', async () => {
    const checks = await runDatabaseDrill(ownerUrl, ownerUrl);
    expect(checks.filter((c) => !c.ok).map((c) => c.check)).toEqual([
      'backup_bypassrls',
      'backup_read_all_data',
      'doctor_backup_role',
    ]);
    expect(checks.find((c) => c.check === 'owner_role')?.detail).toContain(
      'superuser=false; CREATEROLE=true; BYPASSRLS=false',
    );
    expect(checks.find((c) => c.check === 'backup_bypassrls')?.detail).toContain('42501');
    expect(checks.find((c) => c.check === 'backup_bypassrls')?.hint).toContain('administrator');
    expect(checks.find((c) => c.check === 'backup_read_all_data')?.hint).toContain(
      'WITH INHERIT TRUE',
    );
    expect(checks.find((c) => c.check === 'doctor_backup_role')?.detail).toContain(
      'no backup can be taken',
    );
    expect(checks.find((c) => c.check === 'forced_rls')?.detail).toContain(
      'cross-tenant INSERT refused',
    );
    expect(checks.find((c) => c.check === 'pooled_session_safety')?.detail).toContain('UNSAFE');
    expect(checks.find((c) => c.check === 'pooled_session_safety')?.hint).toContain(
      'cannot prove session affinity',
    );
    await unchanged(checks);
  });

  it('continues independent probes and cleans up when the owner cannot create roles', async () => {
    await admin.query(`alter role ${owner} nocreaterole`);
    try {
      const checks = await runDatabaseDrill(ownerUrl);
      for (const role of ['app', 'auth', 'sweeper', 'outpost', 'backup']) {
        expect(checks.find((c) => c.check === `role_${role}`)?.ok).toBe(false);
      }
      expect(checks.find((c) => c.check === 'doctor_backup_role')?.detail).toContain(
        'role does not exist',
      );
      for (const check of [
        'direct_advisory_lock',
        'direct_listen_notify',
        'exported_snapshot',
        'concurrent_index',
      ]) {
        expect(checks.find((c) => c.check === check)?.ok).toBe(true);
      }
      await unchanged(checks);
    } finally {
      await admin.query(`alter role ${owner} createrole`);
    }
  });

  it('leaves already-installed required extensions in place on repeated runs', async () => {
    for (const extension of ['pg_trgm', 'unaccent', 'pgcrypto'])
      await db.query(`create extension ${extension}`);
    try {
      for (let i = 0; i < 2; i++) {
        const checks = await runDatabaseDrill(ownerUrl);
        for (const extension of ['pg_trgm', 'unaccent', 'pgcrypto']) {
          expect(checks.find((c) => c.check === extension)?.detail).toBe(
            'already present; unchanged',
          );
        }
      }
      expect(
        (
          await db.query(
            "select extname from pg_extension where extname in ('pg_trgm', 'unaccent', 'pgcrypto')",
          )
        ).rowCount,
      ).toBe(3);
    } finally {
      for (const extension of ['pg_trgm', 'unaccent', 'pgcrypto'])
        await db.query(`drop extension ${extension}`);
    }
  });

  it('the operator entrypoint emits JSON and exit 1 for the managed-owner stand-in', async () => {
    let stdout = '';
    try {
      await exec(process.execPath, ['--import', 'tsx', 'scripts/db-drill.ts', '--json'], {
        cwd: fileURLToPath(new URL('../../..', import.meta.url)),
        env: { ...process.env, DATABASE_URL: ownerUrl, OCMGR_DRILL_POOLED_URL: '' },
      });
      expect.fail('restricted owner must exit 1');
    } catch (error) {
      const result = error as { code: number; stdout: string };
      expect(result.code).toBe(1);
      stdout = result.stdout;
    }
    const report = JSON.parse(stdout);
    expect(report.ok).toBe(false);
    expect(report.checks.filter((c: DrillCheck) => !c.ok).map((c: DrillCheck) => c.check)).toEqual([
      'backup_bypassrls',
      'backup_read_all_data',
      'doctor_backup_role',
    ]);
    expect(stdout).not.toContain('drill-test-only');
    await unchanged(report.checks);
  });

  it('reports malformed direct and pooled URLs without exposing credentials', async () => {
    const badUrl = 'postgres://secret-canary:secret-canary@[bad';
    const direct = await runDatabaseDrill(badUrl);
    expect(direct).toMatchObject([{ check: 'direct_connection', ok: false }]);
    const pooled = await runDatabaseDrill(superUrl, badUrl);
    expect(pooled.filter((c) => !c.ok).map((c) => c.check)).toEqual(['pooled_connection']);
    expect(JSON.stringify({ direct, pooled })).not.toContain('secret-canary');
    await unchanged(pooled);
  });
});
