import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type BackupManifest, tableRowCounts } from '../src/commands/backup.js';
import { verifyRestore } from '../src/commands/restore.js';
import {
  restoreAnalyticsOwners,
  verifyAnalyticsOwners,
} from '../src/commands/restore-analytics.js';
import { legacyManifest } from './backup-tools.js';

// Roles are cluster-wide. Exercise the production grants and role lookup
// under a unique name so parallel tests retain their own backup-role setup.
const { backupRole } = vi.hoisted(() => ({
  backupRole: `cf_verify_${crypto.randomUUID().replaceAll('-', '')}`,
}));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  BACKUP_ROLE: backupRole,
}));

describe.skipIf(databaseUrl() === null)('restore verification as the restricted migrator', () => {
  let t: TestDatabase;
  let manifest: BackupManifest;

  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(`
      create role ${backupRole} nologin noinherit bypassrls;
      grant pg_read_all_data to ${backupRole} with inherit true;
      grant ${backupRole} to ${MIGRATOR} with inherit false, set true;
    `);
    for (const handles of [['ada', 'grace'], ['linus']]) {
      const workspaceId = await seedWorkspace(t.system);
      await t.db.tenant(workspaceId, async (tx) => {
        const connection = await seedConnection(tx);
        for (const externalId of handles) await seedIdentity(tx, connection, { externalId });
      });
    }
    manifest = {
      ...legacyManifest(Buffer.alloc(0)),
      version: 2,
      migrations: (
        await t.superuser.query('select count(*)::int as n from drizzle.__drizzle_migrations')
      ).rows[0].n,
      rows: await tableRowCounts(t.superuser),
      snapshot: true,
      onlyTables: null,
      remote: null,
    };
  }, 300_000);
  afterAll(async () => {
    if (!t) return;
    try {
      await t.superuser.query(`drop role if exists ${backupRole}`);
    } finally {
      await t.close();
    }
  });

  it('counts all restored members and checks one workspace using the app role', async () => {
    expect((await t.pool.query('select count(*)::int as n from members')).rows[0].n).toBe(0);
    expect(manifest.rows.members).toBe(3);
    const report = await verifyRestore(t.url, manifest, {});
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks.find((check) => check.name === 'tenant_read')?.detail).toContain(
      'reads 2 members with the GUC and 0 without',
    );
  });

  it('repairs a restored function as its non-superuser owner and releases schema CREATE', async () => {
    await t.superuser.query(`alter function analytics.mask_metadata(text) owner to ${MIGRATOR}`);
    await t.superuser.query(
      `alter function public.member_search_candidates(text,text,text,text,text) owner to ${MIGRATOR}`,
    );
    await t.superuser.query(
      `alter function public.team_email_candidates(text[]) owner to ${MIGRATOR}`,
    );
    const report = await verifyRestore(t.url, manifest, {});
    expect(report.checks.find((check) => check.name === 'rls')?.detail).toContain(
      'member_search_candidates',
    );
    expect(report.checks.find((check) => check.name === 'rls')?.detail).toContain(
      'team_email_candidates',
    );
    expect(report.checks.find((check) => check.name === 'rls')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('mask_metadata'),
    });
    await restoreAnalyticsOwners(t.url);
    expect(await verifyAnalyticsOwners(t.pool)).toEqual([]);
    const grant = await t.pool.query(
      "select has_schema_privilege('ocmgr_analytics','analytics','CREATE') as allowed",
    );
    expect(grant.rows).toEqual([{ allowed: false }]);
    const searchGrant = await t.pool.query(
      "select has_schema_privilege('ocmgr_member_search','public','CREATE') as allowed",
    );
    expect(searchGrant.rows).toEqual([{ allowed: false }]);
  });

  it('repairs the contribution rollup tables and their trigger functions', async () => {
    await t.superuser.query(
      `alter table analytics_private.contribution_days_dirty owner to ${MIGRATOR}`,
    );
    await t.superuser.query(
      `alter function analytics_private.activity_rollups_updated() owner to ${MIGRATOR}`,
    );
    // The refresh runs as the sweeper, which can call this only as its owner.
    await t.superuser.query(
      `alter function analytics_private.is_thread_post(text) owner to ${MIGRATOR}`,
    );
    expect((await verifyAnalyticsOwners(t.pool)).sort()).toEqual([
      'analytics_private.activity_rollups_updated()',
      'analytics_private.contribution_days_dirty',
      'analytics_private.is_thread_post(text)',
    ]);
    await restoreAnalyticsOwners(t.url);
    expect(await verifyAnalyticsOwners(t.pool)).toEqual([]);
    const grant = await t.pool.query(
      "select has_schema_privilege('ocmgr_sweeper','analytics_private','CREATE') as allowed",
    );
    expect(grant.rows).toEqual([{ allowed: false }]);
  });
});
