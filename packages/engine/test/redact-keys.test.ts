import type { TenantTx } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import * as keysModule from '../src/keys.js';
import { rebuildKeys } from '../src/keys.js';
import { redactMember } from '../src/redact.js';
import { whileErasing } from './helpers/erasure.js';

describe.skipIf(databaseUrl() === null)('an erasure and its blocking keys', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('erases nothing when a broken key rebuild leaves keys behind', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const ingested = await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'old-account',
            field: 'email',
            value: 'old@example.test',
            verified: true,
            observedAt: new Date().toISOString(),
            ingestRunId,
          },
        ],
      });
      const id = ingested.touchedIdentityIds[0] as string;
      await rebuildKeys(tx, [id]);
      return memberOf(tx, id);
    });
    const broken = vi
      .spyOn(keysModule, 'rebuildKeys')
      .mockImplementationOnce(async () => ({ identities: 0, keys: 0, unkeyable: [], keyless: [] }));
    try {
      await expect(redactMember(t.db, ws, { memberId, reason: 'Erase' })).rejects.toThrow(
        'blocking keys on an erased identity',
      );
    } finally {
      broken.mockRestore();
    }
    const values = () =>
      t.db.tenant(ws, async (tx) =>
        (await tx.select().from(schema.observations)).map((row) => row.value),
      );
    expect(await values()).toEqual(['old@example.test']);
    await expect(
      redactMember(t.db, ws, { memberId, reason: 'Retry cleanup' }),
    ).resolves.toMatchObject({ memberId });
    expect(await values()).toEqual([null]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identityKeys))).toEqual([]);
  });

  it('drops facts that arrive while it runs and removes every blocking key', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const oldEmail = 'before-erasure@example.test';
    const freshEmail = 'after-erasure@example.test';
    const append = async (tx: TenantTx, value: string, observedAt: string) => {
      const ingestRunId = await seedIngestRun(tx, connectionId);
      return ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'returning-account',
            field: 'email',
            value,
            verified: false,
            observedAt,
            ingestRunId,
          },
        ],
        activities: [],
      });
    };
    const seeded = await t.db.tenant(ws, async (tx) => {
      const ingested = await append(tx, oldEmail, '2026-09-24T00:00:00Z');
      const identityId = ingested.touchedIdentityIds[0] as string;
      const keys = await rebuildKeys(tx, [identityId]);
      const observations = await tx
        .select({ id: schema.observations.id })
        .from(schema.observations)
        .where(eq(schema.observations.identityId, identityId));
      return {
        identityId,
        memberId: await memberOf(tx, identityId),
        keys: keys.keys,
        observations,
      };
    });
    expect(seeded.keys).toBeGreaterThan(0);
    // It is sent while the erasure holds its locks, so it waits for all of it.
    let fresh: Promise<Awaited<ReturnType<typeof append>>> | undefined;
    const result = await redactMember(
      whileErasing(t.db, {
        after: () => {
          fresh = t.db.tenant(ws, (tx) => append(tx, freshEmail, '2026-09-26T00:00:00Z'));
        },
      }),
      ws,
      { memberId: seeded.memberId, reason: 'Erase the facts present at the request' },
    );
    expect(await fresh).toMatchObject({
      touchedIdentityIds: [],
      erasedDropped: 1,
      observations: 0,
    });
    expect(result).toMatchObject({
      memberId: seeded.memberId,
      observations: 1,
      blockingKeys: seeded.keys,
    });
    await t.db.tenant(ws, async (tx) => {
      const observations = await tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.identityId, seeded.identityId));
      expect(observations).toHaveLength(1);
      for (const old of seeded.observations) {
        expect(observations.find((row) => row.id === old.id)).toMatchObject({
          value: null,
          valueNorm: null,
          redactedAt: expect.any(Date),
        });
      }
      expect(observations.some((row) => row.value === freshEmail)).toBe(false);
      const keys = await tx
        .select()
        .from(schema.identityKeys)
        .where(eq(schema.identityKeys.identityId, seeded.identityId));
      expect(keys).toEqual([]);
      const [audit] = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.id, result.auditId));
      expect(audit?.after).toMatchObject({ observations: 1, blockingKeys: seeded.keys });
      const events = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted'));
      expect(events).toHaveLength(1);
    });
  });
});
