import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('scoped matcher review history', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('does not transfer unrelated retained review breakdowns for a scoped pair', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await t.db.tenant(ws, async (tx) => {
      for (const source of ['github', 'slack'] as const) {
        const connectionId = await seedConnection(tx, source),
          ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          historical: true,
          activities: [],
          fragments: [
            {
              source,
              connectionId,
              ingestRunId,
              externalId: 'current',
              field: 'name',
              value: 'Carol Danvers',
              verified: false,
              observedAt: '2026-09-01T00:00:00Z',
            },
            {
              source,
              connectionId,
              ingestRunId,
              externalId: 'current',
              field: 'location_city',
              value: 'Leeds',
              verified: false,
              observedAt: '2026-09-01T00:00:00Z',
            },
          ],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const [target] = await tx.select().from(schema.reviewItems);
      if (!target) throw Error('missingtarget');
      const connectionId = await seedConnection(tx);
      await tx.execute(sql`with seeded as(insert into members(id) select gen_random_uuid() from generate_series(1,5000) returning id)
    insert into identities(id,connection_id,source_kind,external_id,member_id)
    select ('ffffffff-ffff-4fff-8fff-'||lpad(row_number()over()::text,12,'0'))::uuid,${connectionId}::uuid,'github',id::text,id from seeded`);
      await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown,evidence,created_at,updated_at)
    select ${target.aIdentityId}::uuid,id,${target.score},${target.logit},${JSON.stringify(target.breakdown)}::jsonb,${JSON.stringify(target.evidence)}::jsonb,'2000-01-01'::timestamptz,'2000-01-01'::timestamptz
    from identities where connection_id=${connectionId}::uuid and id>${target.aIdentityId}::uuid`);
      return target;
    });
    await t.superuser.query('analyze review_items;analyze identities');
    const measured = measurePool(t.pool),
      db = createDb(measured.pool);
    const report = await db.tenant(ws, (tx) => matchIdentities(tx, [target.aIdentityId]));
    const reads = measured.statements.filter(
      (s) => s.text.includes('from "review_items"') && s.text.startsWith('select'),
    );
    expect(report.review).toMatchObject({ created: 0, updated: 1 });
    expect(reads).toHaveLength(1);
    expect(reads[0]?.rows).toBe(1);
    const historical = await t.db.tenant(ws, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int n from review_items
    where id<>${target.id}::uuid and status='open' and updated_at='2000-01-01'::timestamptz`),
    );
    expect(historical.rows[0]?.n).toBe(5000);
  });
});
