import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { explainMember } from '../src/query.js';

describe.skipIf(databaseUrl() === null)('member explanations across account chunks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('returns each retained link and unresolved review once, including links outside the member', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const memberId = randomUUID();
      await tx.insert(schema.members).values({ id: memberId });
      const ids = Array.from({ length: 503 }, () => randomUUID());
      await tx.insert(schema.identities).values(
        ids.map((id, index) => ({
          id,
          connectionId,
          memberId,
          sourceKind: 'github' as const,
          externalId: `account-${String(index).padStart(4, '0')}`,
        })),
      );
      const outsider = await seedIdentity(tx, connectionId, { externalId: 'outside' });
      const pair = (a: string, b: string) => ({
        aIdentityId: a < b ? a : b,
        bIdentityId: a < b ? b : a,
      });
      const crossing = pair(ids[0] as string, ids[500] as string);
      const removedAt = new Date('2026-01-01T00:00:00Z');
      const retained = await tx
        .insert(schema.links)
        .values([
          { ...crossing, confidence: 1, method: 'manual', createdByType: 'system' },
          {
            ...crossing,
            confidence: 1,
            method: 'manual',
            createdByType: 'system',
            removedAt,
            removedByType: 'system',
          },
          {
            ...pair(ids[1] as string, outsider.id),
            confidence: 1,
            method: 'manual',
            createdByType: 'system',
            removedAt,
            removedByType: 'system',
          },
        ])
        .returning();
      const reviews = await tx
        .insert(schema.reviewItems)
        .values(
          (['open', 'skipped', 'accepted'] as const).map((status, index) => ({
            ...pair(ids[index] as string, ids[500 + index] as string),
            score: 0.9,
            logit: 2,
            breakdown: {},
            status,
          })),
        )
        .returning();

      const result = await explainMember(tx, memberId);
      expect(result.identities).toHaveLength(503);
      expect(result.links.map((l) => l.linkId).sort()).toEqual(retained.map((l) => l.id).sort());
      expect(result.links.filter((l) => l.removedAt)).toHaveLength(2);
      expect(result.openReviewItems.map((r) => r.id).sort()).toEqual(
        reviews
          .filter((r) => r.status !== 'accepted')
          .map((r) => r.id)
          .sort(),
      );
    });
  });
});
