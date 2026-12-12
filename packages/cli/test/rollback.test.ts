import { createApp } from '@ocmgr/api';
import { createApiKey } from '@ocmgr/db';
import { createWorker, DEAD_LETTER_QUEUE } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { migrationJournal, migrationsCheck } from '../src/doctor/checks.js';

describe.skipIf(databaseUrl() === null)(
  'previous image on a newer expand-compatible schema',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });

    it('boots authenticated API reads and worker queue setup without migrating', async () => {
      const head = migrationJournal().at(-1);
      if (!head) throw new Error('empty migration journal');
      // Synthetic future migration, confined to this throwaway database.
      await t.pool.query('alter table members add column future_nullable text');
      await t.pool.query(
        'create table future_release_metadata (id integer primary key, note text)',
      );
      await t.pool.query(
        'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
        ['future-release', head.when + 1],
      );
      const workspaceId = await seedWorkspace(t.system, 'Rollback');
      const key = await t.db.tenant(workspaceId, (tx) =>
        createApiKey(tx, { name: 'rollback read', scopes: ['read'], createdBy: { type: 'user' } }),
      );
      const app = createApp({ db: t.db });
      expect((await app.request('/healthz')).status).toBe(200);
      const read = await app.request('/v1/members', {
        headers: { authorization: `Bearer ${key.token}` },
      });
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ members: [] });

      // The worker's actual pg-boss start/applyQueue path, without executing background jobs.
      const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: true });
      try {
        await worker.start();
        expect(await worker.boss.getQueue(DEAD_LETTER_QUEUE)).toBeTruthy();
      } finally {
        worker.beginStop();
        await worker.stop();
      }
      const strict = await migrationsCheck(t.pool, undefined, {});
      expect(strict.ok).toBe(false);
      expect(strict.hint).toContain('OCMGR_ROLLBACK_OK=1');
      const rollback = await migrationsCheck(t.pool, undefined, { OCMGR_ROLLBACK_OK: '1' });
      expect(rollback.ok).toBe(true);
      expect(rollback.hint).toContain('Intentional rollback');
      // The opt-in never excuses a missing migration from this build.
      await t.pool.query('delete from drizzle.__drizzle_migrations where created_at = $1', [
        head.when,
      ]);
      expect((await migrationsCheck(t.pool, undefined, { OCMGR_ROLLBACK_OK: '1' })).ok).toBe(false);
    });
  },
);
