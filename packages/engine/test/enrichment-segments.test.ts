import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { EnrichmentAdapter } from '@ocmgr/enrichment-core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { setCredentials } from '../src/connections.js';
import { enrichMember } from '../src/enrichment.js';
import { recordOrganisationEnrichment } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { createSegment } from '../src/segments.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('enriched employer segment propagation', () => {
  let t: TestDatabase;
  let previousKey: string | undefined;
  beforeAll(async () => {
    previousKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    if (previousKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = previousKey;
    await t?.close();
  });

  it('refreshes the enriched member and coworkers after company size changes', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const ids: string[] = [];
      for (const name of ['ada', 'grace']) {
        const identity = await seedIdentity(tx, connection);
        ids.push(identity.memberId);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: `${name}@employer.test`,
          valueNorm: `${name}@employer.test`,
          verified: true,
          observedAt: new Date(),
        });
      }
      const [provider] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'PDL',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning();
      if (!provider) throw new Error('Missing enrichment provider');
      await setCredentials(tx, provider.id, { apiKey: 'test-key' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
      await recomputeProfiles(tx, ids);
      const segment = await createSegment(tx, {
        name: 'Large employers',
        definition: { filter: { field: 'organisation.employees', op: 'gte', value: 100 } },
      });
      return { ids, segment: segment.id };
    });
    const adapter: EnrichmentAdapter = {
      id: 'pdl',
      costRank: 10,
      keyKinds: ['email'],
      rateLimit: 100000,
      fieldsReturned: ['employees'],
      supports: (kind) => kind === 'email',
      verify: async () => true,
      lookup: async () => ({
        fragments: [{ field: 'employees', value: '1000' }],
        organisationDomain: 'employer.test',
      }),
    };
    const memberId = seeded.ids[0];
    if (!memberId) throw new Error('Missing enriched member');
    expect(
      (await enrichMember(t.db, ws, memberId, { manual: true, providers: [adapter] })).status,
    ).toBe('enriched');
    await t.db.tenant(ws, async (tx) => {
      expect((await tx.select().from(schema.organisations))[0]?.employees).toBe(1000);
      const open = async () =>
        (
          await tx.execute<{ member_id: string }>(sql`
        select member_id from segment_memberships
        where segment_id = ${seeded.segment}::uuid and left_at is null order by member_id
      `)
        ).rows.map((row) => row.member_id);
      expect(await open()).toEqual([...seeded.ids].sort());
      const transitions = async () =>
        (
          await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from outbound_events
        where topic in ('segment.member_entered', 'segment.member_left')
          and payload->>'segment_id' = ${seeded.segment}
      `)
        ).rows[0]?.n;
      expect(await transitions()).toBe(2);
      const input = { memberId, domain: 'employer.test', employees: 1000 };
      await recordOrganisationEnrichment(tx, input);
      await recordOrganisationEnrichment(tx, { ...input, domain: 'other.test', employees: 1 });
      expect(await transitions()).toBe(2);
      expect(await open()).toEqual([...seeded.ids].sort());
      await recordOrganisationEnrichment(tx, { ...input, employees: 1 });
      expect(await open()).toEqual([]);
      expect(await transitions()).toBe(4);
    });
  });
});
