import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../../db/src/migrate.js';
import { databaseUrl, freshDatabase, MIGRATOR } from '../../db/test/harness.js';
import { BACKUP_ROLE, pgDumpConnection } from '../src/commands/backup.js';
import { backupTools } from './backup-tools.js';

const exec = promisify(execFile);
const tools = backupTools();

describe.skipIf(databaseUrl() === null || !tools.pgDump || !tools.pgRestore)(
  'backup access to schemas created after migrations',
  () => {
    it('repairs a non-inheriting membership without widening the login, then dumps and restores future schemas', async () => {
      const t = await freshDatabase();
      // Roles are cluster-wide: never change the real backup role while other
      // suites use it. Execute the shipped migration with only its role name
      // replaced by a unique fixture role, retaining the actual SQL behavior.
      const suffix = randomUUID().replaceAll('-', '');
      const backupRole = `cf_backup_${suffix}`;
      const restoreName = `cf_restore_${suffix}`;
      const dir = await mkdtemp(join(tmpdir(), 'ocmgr-backup-future-schema-'));
      const dump = join(dir, 'synthetic.dump');
      const admin = new pg.Pool({ connectionString: databaseUrl() as string, max: 1 });
      let restored: pg.Client | undefined;
      try {
        await t.superuser.query(`
          create role ${backupRole} nologin noinherit bypassrls nosuperuser nocreatedb nocreaterole;
          grant pg_read_all_data to ${backupRole} with inherit false;
          grant ${backupRole} to ${MIGRATOR} with inherit false, set true;
          do $$ declare s text; begin
            for s in select nspname from pg_namespace
              where nspname not like 'pg\\_%' and nspname <> 'information_schema'
            loop
              execute format('grant usage on schema %I to ${backupRole}', s);
              execute format('grant select on all tables in schema %I to ${backupRole}', s);
              execute format('grant select on all sequences in schema %I to ${backupRole}', s);
            end loop;
          end $$;
          create schema late_queue;
          create table late_queue.jobs (id integer primary key, marker text not null);
          insert into late_queue.jobs values (1, 'synthetic before repair');
          alter table late_queue.jobs enable row level security;
          alter table late_queue.jobs force row level security;
        `);
        const migration = (
          await readFile(join(MIGRATIONS_FOLDER, '0226_backup_read_all_inheritance.sql'), 'utf8')
        ).replaceAll(BACKUP_ROLE, backupRole);

        // A managed-Postgres migrator cannot grant this predefined role. It
        // must finish safely without pretending that the access was repaired.
        await t.pool.query(migration);
        expect(
          (
            await t.superuser.query(`select pg_has_role($1, 'pg_read_all_data', 'USAGE') as ok`, [
              backupRole,
            ])
          ).rows[0]?.ok,
        ).toBe(false);
        const source = pgDumpConnection(t.url);
        const dumpArgs = [
          ...source.args,
          '--format=custom',
          `--role=${backupRole}`,
          `--file=${dump}`,
        ];
        await expect(
          exec('pg_dump', dumpArgs, { env: { ...process.env, ...source.env } }),
        ).rejects.toThrow(/permission denied for schema late_queue/);

        await t.superuser.query(migration);
        await t.superuser.query(migration); // Safe when applied again on another database.
        await t.superuser.query(`
          create schema later_queue;
          create table later_queue.jobs (id integer primary key, marker text not null);
          insert into later_queue.jobs values (2, 'synthetic after repair');
          alter table later_queue.jobs enable row level security;
          alter table later_queue.jobs force row level security;
        `);
        const permissions = await t.superuser.query(
          `select pg_has_role($1, 'pg_read_all_data', 'USAGE') as reads_all,
                  pg_has_role($2, $1, 'USAGE') as login_inherits,
                  pg_has_role($2, $1, 'SET') as login_can_set,
                  has_schema_privilege($1, 'later_queue', 'USAGE') as future_schema,
                  has_table_privilege($1, 'later_queue.jobs', 'SELECT') as future_read,
                  has_table_privilege($1, 'later_queue.jobs', 'INSERT') as future_write,
                  (select rolinherit from pg_roles where rolname=$1) as role_inherits,
                  (select rolbypassrls from pg_roles where rolname=$2) as login_bypasses`,
          [backupRole, MIGRATOR],
        );
        expect(permissions.rows[0]).toEqual({
          reads_all: true,
          login_inherits: false,
          login_can_set: true,
          future_schema: true,
          future_read: true,
          future_write: false,
          role_inherits: false,
          login_bypasses: false,
        });
        await expect(t.pool.query('select * from later_queue.jobs')).rejects.toThrow(
          /permission denied for schema later_queue/,
        );

        // The real non-superuser dump must contain the forced-RLS rows from
        // both schemas, not merely exit successfully with empty tenant data.
        await exec('pg_dump', dumpArgs, { env: { ...process.env, ...source.env } });
        await admin.query(`create database ${restoreName}`);
        const restoreUrl = new URL(databaseUrl() as string);
        restoreUrl.pathname = `/${restoreName}`;
        const destination = pgDumpConnection(restoreUrl.toString());
        await exec(
          'pg_restore',
          [...destination.args, '--exit-on-error', '--no-owner', '--no-acl', dump],
          {
            env: { ...process.env, ...destination.env },
          },
        );
        // A Client, not a Pool: Pool.end() resolves before its sockets close,
        // so the `drop database … with (force)` below could terminate a
        // connection still closing and raise an unhandled 57P01. Client.end()
        // resolves only once the server has closed the connection.
        restored = new pg.Client({ connectionString: restoreUrl.toString() });
        await restored.connect();
        expect((await restored.query('select * from late_queue.jobs')).rows).toEqual([
          { id: 1, marker: 'synthetic before repair' },
        ]);
        expect((await restored.query('select * from later_queue.jobs')).rows).toEqual([
          { id: 2, marker: 'synthetic after repair' },
        ]);
      } finally {
        await restored?.end();
        await admin.query(`drop database if exists ${restoreName} with (force)`);
        await t.close();
        await admin.query(`drop role if exists ${backupRole}`);
        await admin.end();
        await rm(dir, { recursive: true, force: true });
      }
    }, 300_000);
  },
);
