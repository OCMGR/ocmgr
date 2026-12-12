/** The contact lookup and erasure checks belong to the page, not each assertion. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CrmAssertion } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { recordCrmAssertions } from '../src/crm.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)('looks up CRM page contacts together', async () => {
  const t = await freshDatabase();
  const measured = measurePool(t.pool);
  const db = createDb(measured.pool);
  try {
    await t.superuser.query(
      'alter table crm_assertions set(autovacuum_enabled=false); analyze crm_assertions',
    );
    const ws = await seedWorkspace(t.system);
    const connection = await db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot' } })
        .where(eq(schema.connections.id, c));
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1,200)`,
      );
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid,'generic','id:' || row_number()over(order by id),id from members`);
      return c;
    });
    const page = Array.from({ length: 200 }, (_, i) =>
      CrmAssertion.parse({
        source: 'hubspot',
        objectType: 'contact',
        externalId: String(i + 1),
        sourceUpdatedAt: '2026-09-01T12:00:00Z',
        fetchedAt: '2026-09-12T12:00:00Z',
        properties: { role: 'engineering' },
        propertySources: {},
        companyIds: [],
      }),
    );
    const result: Record<string, { ms: number; statements: number; identityReads: number }> = {};
    for (const mode of ['new', 'replay', 'healthy-replay']) {
      if (mode === 'healthy-replay') await t.superuser.query('analyze crm_assertions');
      measured.statements.length = 0;
      const started = performance.now();
      await db.tenant(ws, (tx) => recordCrmAssertions(tx, connection, page));
      result[mode] = {
        ms: performance.now() - started,
        statements: measured.statements.length,
        identityReads: measured.statements.filter((s) =>
          /select .* from "identities"/s.test(s.text),
        ).length,
      };
    }
    writeFileSync(join(tmpdir(), 'ocmgr-crm-write-performance.json'), JSON.stringify(result));
    expect(await db.tenant(ws, (tx) => tx.select().from(schema.crmAssertions))).toHaveLength(200);
    for (const measurement of Object.values(result)) {
      // ADR 0053: shared matching requires an ownership re-read after member locks.
      expect(measurement.identityReads).toBe(2);
      // 11 plus two per-page row locks and the ownership re-read (ADR 0053):
      // member and connection locks replace exclusive-fence serialization.
      expect(measurement.statements).toBeLessThanOrEqual(14);
    }
  } finally {
    await t.close();
  }
});
