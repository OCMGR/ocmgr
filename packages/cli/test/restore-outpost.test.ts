import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUTPOST_ROLE } from '@ocmgr/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { pgDumpConnection, runBackup } from '../src/commands/backup.js';
import {
  checkOutpostOwnership,
  outpostTableOwners,
  restoreOutpostOwners,
} from '../src/commands/backup-outpost.js';
import { runRestoreTest } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

describe.skipIf(databaseUrl() === null || !backupTools().all)(
  'full recovery with Outpost delivery history',
  () => {
    const custom = `outpost_${randomUUID().replaceAll('-', '')}`;
    const group = `${custom}_group`;
    let dbaSql: string;
    let t: TestDatabase;
    let dir: string;
    let source: URL;
    beforeAll(async () => {
      const guide = await readFile(
        new URL('../../../test/fixtures/site/events.md', import.meta.url),
        'utf8',
      );
      dbaSql = /^PGSERVICE=restore-dba psql .*<<'SQL'\n([\s\S]*?)\nSQL$/m.exec(guide)?.[1] ?? '';
      expect(dbaSql).toBeTruthy();
      t = await freshDatabase();
      dir = await mkdtemp(join(tmpdir(), 'ocmgr-outpost-backup-'));
      source = new URL(databaseUrl() as string);
      source.pathname = `/${t.name}`;
      // Hosted databases have pg_stat_statements, whose views everybody may read.
      await t.superuser.query(`
      create extension if not exists pg_stat_statements;
      create role ${custom} nologin;
      create role ${group} nologin;
      grant usage, create on schema outpost to ${custom};
      create table outpost.operator_notes(id integer);
      set local role ${OUTPOST_ROLE};
      create table outpost.events(id integer) partition by range(id);
      create table outpost.events_p20261210 partition of outpost.events for values from (10) to (20);
      create table outpost."past events" partition of outpost.events default;
      create table outpost.attempts(id integer);
      create table outpost.schema_migrations(version integer);
      insert into outpost.events values (17), (27);
      insert into outpost.attempts values (19);
    `);
    }, 300_000);
    afterAll(async () => {
      await t?.close();
      const admin = new pg.Client({ connectionString: databaseUrl() as string });
      await admin.connect();
      try {
        await admin.query(`drop role if exists ${custom}, ${group}`);
      } finally {
        await admin.end();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    });

    function dbaRepair(owner: string) {
      const connection = pgDumpConnection(source.toString());
      return spawnSync(
        'psql',
        [...connection.args, '-X', '-v', 'ON_ERROR_STOP=1', '-v', `owner=${owner}`],
        { env: { ...process.env, ...connection.env }, input: dbaSql, encoding: 'utf8' },
      );
    }

    it.each([OUTPOST_ROLE, custom])(
      'restores the recorded vendor owner %s, rows and write access',
      async (owner) => {
        // The source role owns the migration table and both partition levels.
        for (const table of Object.keys(await outpostTableOwners(t.superuser)))
          await t.superuser.query(
            `alter table only outpost.${pg.escapeIdentifier(table)} owner to ${owner}`,
          );
        const backup = await runBackup(source.toString(), { dir, recipient: null, s3: null });
        expect(backup.manifest.outpostTables).toEqual({
          events: owner,
          'past events': owner,
          events_p20261210: owner,
          attempts: owner,
          schema_migrations: owner,
        });
        const report = await runRestoreTest(
          source.toString(),
          { spec: backup.path, keepScratch: true },
          {},
        );
        const target = new URL(source);
        target.pathname = `/${report.scratch}`;
        const client = new pg.Client({ connectionString: target.toString() });
        try {
          expect(report.ok).toBe(true);
          await client.connect();
          expect(await outpostTableOwners(client)).toEqual(backup.manifest.outpostTables);
          expect(
            (
              await client.query(`select n.nspowner = c.relowner as ordinary_owners
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'outpost' and c.relname = 'operator_notes'`)
            ).rows,
          ).toEqual([{ ordinary_owners: true }]);
          await client.query('begin');
          await client.query(`set local role ${owner}`);
          expect((await client.query('select id from outpost.events order by id')).rows).toEqual([
            { id: 17 },
            { id: 27 },
          ]);
          expect((await client.query('select id from outpost.events_p20261210')).rows).toEqual([
            { id: 17 },
          ]);
          await client.query('insert into outpost.events values (18)');
          await client.query('insert into outpost.attempts values (20)');
          await client.query('rollback');
        } finally {
          await client.end().catch(() => undefined);
          await t.superuser.query(`drop database if exists "${report.scratch}" with (force)`);
        }
      },
      300_000,
    );

    it.each([
      ['analytics.members', false],
      ['analytics_private.daily_activity', false],
      ['public.members', true],
    ] as const)(
      'rejects a protected relation grant (%s, assumed role = %s)',
      async (relation, assumed) => {
        // Only inspect ACLs for NOLOGIN fixture roles. An ordinary group can be
        // assumed independently of whether its grants are inherited at login.
        const grantee = assumed ? group : custom;
        if (assumed)
          await t.superuser.query(`grant ${group} to ${custom} with inherit false, set true`);
        try {
          await t.superuser.query(`grant select on ${relation} to ${grantee}`);
          await expect(checkOutpostOwnership(t.pool, null, custom, false)).rejects.toThrow(
            'restricted local role',
          );
          const denied = dbaRepair(custom);
          expect(denied.status).not.toBe(0);
          expect(denied.stderr).toContain('Choose a restricted Outpost owner');
        } finally {
          await t.superuser.query(`revoke select on ${relation} from ${grantee}`);
          if (assumed) await t.superuser.query(`revoke ${group} from ${custom}`);
        }
      },
    );

    it('requires an explicit role for legacy recovery, and cannot transfer tables to an unsafe or inaccessible role', async () => {
      await expect(restoreOutpostOwners(source.toString(), null)).rejects.toThrow('--outpost-role');
      await expect(checkOutpostOwnership(t.pool, null, 'pg_read_all_data', false)).rejects.toThrow(
        'restricted local role',
      );
      await t.superuser.query(`grant select(id) on public.members to ${custom}`);
      try {
        await expect(checkOutpostOwnership(t.pool, null, custom, false)).rejects.toThrow(
          'restricted local role',
        );
      } finally {
        await t.superuser.query(`revoke select(id) on public.members from ${custom}`);
      }
      await t.superuser.query(`alter table only outpost.attempts owner to ${OUTPOST_ROLE}`);
      await expect(restoreOutpostOwners(t.url, null, custom)).rejects.toThrow(
        'authorized database role',
      );
      expect((await outpostTableOwners(t.pool)).attempts).toBe(OUTPOST_ROLE);
      // Run the DBA procedure exactly as published on the retained database.
      expect(dbaRepair('pg_read_all_data').status).not.toBe(0);
      const repaired = dbaRepair(custom);
      expect([repaired.status, repaired.stderr]).toEqual([0, '']);
      expect((await outpostTableOwners(t.pool)).attempts).toBe(custom);
    });
  },
);
