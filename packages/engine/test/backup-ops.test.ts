import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { backupOps } from '../src/ops.js';

it.skipIf(databaseUrl() === null)(
  'keeps the last restore proof and backup success through prolonged failures',
  async () => {
    const t = await freshDatabase();
    try {
      const tenant = await seedWorkspace(t.system);
      await t.superuser.query(`
        insert into ops.backup_runs (kind, status, finished_at) values
          ('full', 'ok', now() - interval '240 hours'),
          ('restore_test', 'failed', now() - interval '239 hours');
        insert into ops.backup_runs (kind, status, finished_at)
          select 'decisions', 'failed', now() - n * interval '1 hour'
            from generate_series(1, 201) as n;
      `);
      expect(await t.db.tenant(tenant, backupOps)).toMatchObject({
        known: true,
        ageHours: 240,
        last: { kind: 'decisions', status: 'failed' },
        lastRestoreTest: { kind: 'restore_test', status: 'failed' },
      });
    } finally {
      await t.close();
    }
  },
);
