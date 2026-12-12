import { schema } from '@ocmgr/db';
import { ingest, matchIdentities, rebuildKeys, refreshKeyCounts } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('CSV role emails through ingest and match', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('retains role observations unverified, without keys or links, even if the caller claims verification', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // `csv` is the CSV importer *and* the `commonroom` migration connector;
      // `generic` is every pushed row, the Common Room compatibility routes on
      // a trusted connection included. ADR 0008 restricts the source kind, not
      // the connection kind, so the gate has to read the fragment.
      for (const source of ['csv', 'generic', 'github'] as const) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source,
              connectionId,
              ingestRunId,
              externalId: source,
              field: 'email',
              value: 'devrel@acme.test',
              verified: true,
              observedAt: '2026-09-14T00:00:00Z',
            },
          ],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const observations = await tx.select().from(schema.observations);
      expect(observations).toHaveLength(3);
      // Only the native source keeps the flag it claimed; neither restricted
      // source may store a shared mailbox as proof that one person owns it.
      expect(observations.filter((o) => o.verified)).toHaveLength(1);
      expect(await tx.select().from(schema.identityKeys)).toHaveLength(0);
      expect(await tx.select().from(schema.links)).toHaveLength(0);
    });
  });
});
