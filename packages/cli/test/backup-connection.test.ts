import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { describeDatabase, pgDumpConnection } from '../src/commands/backup.js';
import { _internals } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();

describe('backup and restore connection parity', () => {
  it.each([
    ['ssl=true', 'verify-full'],
    ['sslmode=prefer', 'verify-full'],
    ['sslmode=no-verify', 'require'],
    ['sslmode=require&uselibpqcompat=true', 'require'],
    ['sslmode=disable', 'disable'],
    ['sslmode=disable&sslmode=verify-full', 'verify-full'],
  ])('carries the effective TLS policy for %s into libpq', (query, mode) => {
    const { env } = pgDumpConnection(`postgres://db.example/ocmgr?${query}`);
    expect(env.PGSSLMODE).toBe(mode);
    if (mode === 'verify-full') {
      expect(env.PGSSLROOTCERT).toBe(process.env.PGSSLROOTCERT || 'system');
      expect(env.PGGSSENCMODE).toBe('disable');
    }
  });

  it('passes the explicit certificate paths via the child environment', () => {
    // Connection parsing reads paths, but needs no certificate or private key material.
    const sample = new URL('./backup-connection.test.ts', import.meta.url).pathname;
    const query = new URLSearchParams({ sslrootcert: sample, sslcert: sample, sslkey: sample });
    const { args, env } = pgDumpConnection(`postgres://db.example/ocmgr?${query}`);
    expect(env).toMatchObject({
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: sample,
      PGSSLCERT: sample,
      PGSSLKEY: sample,
    });
    expect(args.join(' ')).not.toContain(sample);
  });

  it.each([
    'postgres://operator@checked.example/host=other.example',
    'postgres://operator@checked.example/postgres://other.example/database',
    'postgres://operator@checked.example/postgresql://other.example/database',
  ])('refuses database names libpq would reinterpret as connection strings: %s', (url) => {
    expect(() => pgDumpConnection(url)).toThrow('Database name cannot be interpreted safely');
  });

  it.each([
    'postgres://operator:authority-secret@production.example:5432/community?host=scratch.example&port=6432&user=restorer&password=query-secret',
    'postgres://operator@production.example/community?host=ignored.example&host=scratch.example',
    'postgres://operator@production.example/community?host=%2Ftmp%2Fpostgres',
    'postgres://operator@production.example/community%2Farchive',
  ])('uses the same destination as the node-postgres safety checks: %s', (url) => {
    // Construction resolves the connection settings without opening a socket.
    // Restore's nonempty/role checks and backup's snapshot use this same client.
    const checked = new pg.Client({ connectionString: url });
    const { args, env } = pgDumpConnection(url);
    expect(args).toContain(`--host=${checked.host}`);
    expect(args).toContain(`--port=${checked.port}`);
    expect(args).toContain(`--dbname=${checked.database}`);
    expect(args).toContain(`--username=${checked.user}`);
    expect(env.PGPASSWORD ?? null).toBe(checked.password ?? null);
    expect(_internals.describe(url)).toBe(`${checked.host}:${checked.port}/${checked.database}`);
    expect(describeDatabase(url)).toBe(`${checked.host}:${checked.port}/${checked.database}`);
    expect(args.join(' ')).not.toContain('authority-secret');
    expect(args.join(' ')).not.toContain('query-secret');
  });

  it('resolves omitted settings using the same environment as the safety checks', () => {
    vi.stubEnv('PGHOST', 'environment.example');
    vi.stubEnv('PGPORT', '6543');
    vi.stubEnv('PGUSER', 'environment_user');
    vi.stubEnv('PGDATABASE', 'environment_database');
    vi.stubEnv('PGPASSWORD', 'environment-secret');
    vi.stubEnv('PGHOSTADDR', '192.0.2.1');
    vi.stubEnv('PGSERVICE', 'other-target');
    try {
      const { args, env } = pgDumpConnection('postgres:///');
      expect(args).toEqual([
        '--host=environment.example',
        '--port=6543',
        '--dbname=environment_database',
        '--username=environment_user',
      ]);
      expect(env.PGPASSWORD).toBe('environment-secret');
      expect(env.PGHOSTADDR).toBeUndefined();
      expect(env.PGSERVICE).toBeUndefined();
      expect(describeDatabase('postgres:///')).toBe(
        'environment.example:6543/environment_database',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(!tools.pgDump)(
    'removes inherited libpq service settings before executing pg_dump',
    () => {
      const { args, env } = pgDumpConnection(
        'postgres://probe:probe@127.0.0.1:1/unreachable_probe',
      );
      const result = spawnSync('pg_dump', [...args, '--schema-only'], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          LC_ALL: 'C',
          PGSERVICE: 'ocmgr_nonexistent_service',
          PGHOSTADDR: '192.0.2.1',
          ...env,
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('127.0.0.1');
      expect(result.stderr).toContain('Connection refused');
      expect(result.stderr).not.toContain('definition of service');
    },
  );
});
