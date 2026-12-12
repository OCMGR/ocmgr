/**
 * An enrichment answer's account joins its member at the write, not at the
 * provider's fetch (ADR 0016 write stamps).
 *
 * A provider's answer is stored on a fresh provenance identity created on the
 * member it was asked about. Its creation opens the membership window. It is
 * stamped at the write, never the cached answer's original fetch. `fetchedAt`
 * stays the observations' `observed_at`; a correction is not a member merge.
 */
import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { EnrichmentAdapter, EnrichmentResult } from '@ocmgr/enrichment-core';
import { and, eq, sql } from 'drizzle-orm';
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
import { recomputeProfiles } from '../src/profiles.js';
import { setWorkspaceSettings } from '../src/team.js';

const DAY = 86_400_000;

describe.skipIf(databaseUrl() === null)('enrichment link stamp', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });

  const hit: EnrichmentResult = { fragments: [{ field: 'title', value: 'Provider title' }] };
  const adapter = (lookup: EnrichmentAdapter['lookup']): EnrichmentAdapter => ({
    id: 'pdl',
    costRank: 10,
    keyKinds: ['email'],
    rateLimit: 100000,
    fieldsReturned: ['title'],
    supports: (kind) => kind === 'email',
    lookup,
    verify: async () => true,
  });

  /** A member whose verified address is the cache key. */
  const person = (ws: string, connection: string) =>
    t.db.tenant(ws, async (tx) => {
      const m = await seedIdentity(tx, connection, { activity: 3 });
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: m.id,
        field: 'email',
        value: 'ada@acme.test',
        valueNorm: 'ada@acme.test',
        verified: true,
        observedAt: new Date(),
        ingestRunId: run,
      });
      await recomputeProfiles(tx, [m.memberId]);
      return m.memberId;
    });

  it('a cache hit’s account joins its member no earlier than the account was created', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const [provider] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'PDL credentials',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning({ id: schema.connections.id });
      if (!provider) throw new Error('Missing provider connection');
      await setCredentials(tx, provider.id, { apiKey: 'fake-provider-key' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
      return c;
    });
    let calls = 0;
    const providers = [
      adapter(async () => {
        calls++;
        return hit;
      }),
    ];
    const first = await person(ws, connection);
    expect((await enrichMember(t.db, ws, first, { providers })).status).toBe('enriched');
    // The cached answer was fetched three days ago (inside the cache's life).
    const fetchedAt = new Date(Date.now() - 3 * DAY);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.enrichmentCache).set({ fetchedAt }).where(sql`true`),
    );

    const second = await person(ws, connection);
    const result = await enrichMember(t.db, ws, second, { providers, manual: true });
    expect(result.cached).toBe(true);
    expect(calls).toBe(1);

    await t.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select({ id: schema.identities.id, createdAt: schema.identities.createdAt })
        .from(schema.identities)
        .innerJoin(schema.observations, eq(schema.observations.identityId, schema.identities.id))
        .where(
          and(
            eq(schema.identities.memberId, second),
            eq(schema.observations.value, 'Provider title'),
          ),
        );
      expect(identity).toBeDefined();
      const corrections = (
        await tx
          .select({
            createdAt: schema.auditEvents.createdAt,
            subjects: schema.auditEvents.subjects,
          })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'profile.corrected'))
      ).filter((r) => JSON.stringify(r.subjects).includes(identity?.id as string));
      expect(corrections).toHaveLength(1);
      expect(identity?.createdAt.getTime()).toBeGreaterThan(fetchedAt.getTime());
      // The join is dated at the write, not three days before the account.
      expect(corrections[0]?.createdAt.getTime()).toBeGreaterThanOrEqual(
        identity?.createdAt.getTime() as number,
      );
      // The fact itself keeps the provider's time.
      const [fact] = await tx
        .select({ observedAt: schema.observations.observedAt })
        .from(schema.observations)
        .where(eq(schema.observations.identityId, identity?.id as string));
      expect(fact?.observedAt.getTime()).toBe(fetchedAt.getTime());
    });
  });
});
