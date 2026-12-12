import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { judgmentsForPairs } from '../src/judgment.js';

describe.skipIf(databaseUrl() === null)('latest requested pair judgments', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 300_000);
  afterAll(async () => t?.close());

  it('normalises pairs and selects the newest live same-person answer across providers', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'csv');
      const members = await tx.insert(schema.members).values([{}, {}, {}]).returning();
      const identities = await tx
        .insert(schema.identities)
        .values(
          members.map((m, i) => ({
            connectionId,
            memberId: m.id,
            sourceKind: 'csv' as const,
            externalId: String(i),
          })),
        )
        .returning();
      const [a, b, c] = identities.map((i) => i.id).sort();
      if (!a || !b || !c) throw new Error('missing identities');
      const base = {
        aIdentityId: a,
        bIdentityId: b,
        provider: 'fake',
        model: 'fake-0',
        question: 'same_person',
        probability: 0.2,
        stateHash: 'original',
        createdAt: new Date('2026-09-01T00:00:00Z'),
      };
      await tx.insert(schema.judgments).values([
        base,
        {
          ...base,
          provider: 'jev',
          model: 'jev-1',
          probability: 0.8,
          confidence: 0.9,
          stateHash: 'latest',
          createdAt: new Date('2026-09-02T00:00:00Z'),
        },
        {
          ...base,
          probability: 0.99,
          stateHash: null,
          redactedAt: new Date(),
          createdAt: new Date('2026-09-03T00:00:00Z'),
        },
        { ...base, question: 'same_employer', createdAt: new Date('2026-09-04T00:00:00Z') },
        { ...base, bIdentityId: c, createdAt: new Date('2026-09-05T00:00:00Z') },
      ]);
      const result = await judgmentsForPairs(tx, [
        { a: b, b: a },
        { a, b },
        { a: b, b: c },
      ]);
      expect([...result]).toEqual([
        [
          `${a}|${b}`,
          {
            provider: 'jev',
            model: 'jev-1',
            // Rows written without a request name carry null (migration 0095).
            requestedModel: null,
            question: 'same_person',
            probability: 0.8,
            confidence: 0.9,
            stateHash: 'latest',
            createdAt: '2026-09-02T00:00:00.000Z',
          },
        ],
      ]);
      expect(await judgmentsForPairs(tx, [])).toEqual(new Map());
    });
  });
});
