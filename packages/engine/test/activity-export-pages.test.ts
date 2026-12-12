/**
 * `export_activity` commits one transaction per page, matching the bounded
 * member and organisation exports. No page exceeds the export's page size.
 */
import type { TenantTx } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ACTIVITY_EXPORT_PAGE, exportActivityPages } from '../src/activity-export.js';

describe.skipIf(databaseUrl() === null)('paged activity export', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 300_000);
  afterAll(async () => t?.close());

  it('commits one transaction per bounded page and loses no row', async () => {
    const ws = await seedWorkspace(t.system);
    const total = ACTIVITY_EXPORT_PAGE * 2 + 7;
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIdentity(tx, connection, { activity: total });
    });
    let transactions = 0;
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => {
      transactions += 1;
      return t.db.tenant(ws, fn);
    };
    const sizes: number[] = [];
    const ids: string[] = [];
    for await (const page of exportActivityPages(run)) {
      sizes.push(page.length);
      ids.push(...page.map((e) => e.id));
    }
    expect(sizes).toEqual([ACTIVITY_EXPORT_PAGE, ACTIVITY_EXPORT_PAGE, 7]);
    expect(transactions).toBe(3);
    expect(new Set(ids).size).toBe(total);
  });
});
