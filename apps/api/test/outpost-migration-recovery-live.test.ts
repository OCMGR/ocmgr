/** Opt in with OCMGR_OUTPOST_UPGRADE_LIVE=1; only disposable dependencies. */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, type TestDatabase } from '../../../packages/db/test/harness.js';
import { liveStack, NEW_OUTPOST, OLD_OUTPOST } from './outpost-live-stack.js';

const preflight = readFileSync(
  new URL('../../../deploy/events/check-migration-blockers.sql', import.meta.url),
  'utf8',
);
const recovery = readFileSync(
  new URL('../../../deploy/events/recover-latency-migration.sql', import.meta.url),
  'utf8',
);
describe.skipIf(process.env.OCMGR_OUTPOST_UPGRADE_LIVE !== '1')(
  'blocked Outpost migration recovery',
  () => {
    let t: TestDatabase;
    let stack: ReturnType<typeof liveStack>;
    beforeAll(async () => {
      t = await freshDatabase();
      stack = liveStack();
      await stack.prepare(t);
      stack.migrate(OLD_OUTPOST);
      await t.superuser.query(`SET ROLE ocmgr_outpost;
        CREATE TABLE outpost.attempts_p20000101 PARTITION OF outpost.attempts
          FOR VALUES FROM ('2000-01-01') TO ('2000-01-02');
        RESET ROLE;`);
    });
    afterAll(async () => {
      stack?.close();
      await t?.close();
    });
    it('times out on a child reader, leaves dirty 11 without latency, and safely re-runs 11', async () => {
      const blocker = await t.superuser.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT count(*) FROM outpost.attempts_p20000101');
        await expect(t.superuser.query(preflight)).rejects.toThrow('Stop Outpost readers/writers');
        const started = Date.now();
        expect(() => stack.migrate(NEW_OUTPOST)).toThrow('Disposable Docker operation failed');
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(29_000);
        expect(elapsed).toBeLessThan(60_000);
        await blocker.query('ROLLBACK');
        console.info(
          `Blocked child partition: migration failed after ${elapsed}ms including container startup.`,
        );
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      expect(
        (await t.superuser.query('SELECT version, dirty FROM outpost.schema_migrations')).rows,
      ).toEqual([{ version: '11', dirty: true }]);
      expect(
        (
          await t.superuser.query(`SELECT a.attname
      FROM pg_partition_tree('outpost.attempts') t JOIN pg_attribute a ON a.attrelid=t.relid
      WHERE a.attname='latency_ms' AND NOT a.attisdropped`)
        ).rows,
      ).toEqual([]);
      await t.superuser.query(preflight);
      const operator = await t.superuser.connect();
      try {
        await operator.query('SET ROLE ocmgr_outpost');
        await operator.query(recovery);
        expect(
          (await operator.query('SELECT version, dirty FROM outpost.schema_migrations')).rows,
        ).toEqual([{ version: '10', dirty: false }]);
        stack.migrate(NEW_OUTPOST);
        expect(
          (await operator.query('SELECT version, dirty FROM outpost.schema_migrations')).rows,
        ).toEqual([{ version: '11', dirty: false }]);
        expect(
          (
            await operator.query(`SELECT count(*)::int AS n
        FROM pg_partition_tree('outpost.attempts') t JOIN pg_attribute a ON a.attrelid=t.relid
        WHERE a.attname='latency_ms' AND NOT a.attisdropped
          AND a.atttypid='integer'::regtype AND NOT a.attnotnull AND NOT a.atthasdef`)
          ).rows,
        ).toEqual([{ n: 3 }]);
        await expect(operator.query(recovery)).rejects.toThrow('Expected exactly dirty version 11');
        await operator.query('ROLLBACK');
        // Even with a dirty marker, an existing column must refuse the reset.
        await operator.query('UPDATE outpost.schema_migrations SET dirty=true');
        await expect(operator.query(recovery)).rejects.toThrow('latency_ms exists');
        await operator.query('ROLLBACK');
        await operator.query('UPDATE outpost.schema_migrations SET dirty=false');
      } finally {
        await operator.query('ROLLBACK');
        await operator.query('RESET ROLE');
        operator.release();
      }
    });
  },
);
