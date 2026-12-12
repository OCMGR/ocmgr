import { schema } from '@ocmgr/db';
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
import { runShadowJudgments, type ShadowPair } from '../src/judgment.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('shadow judgment erasure concurrency', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('discards an answer obtained before erasure while retaining unrelated paid answers', async () => {
    const ws = await seedWorkspace(t.system);
    const { target, pairs, liveIds } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connection);
      const target = await seedIdentity(tx, connection);
      const other = await seedIdentity(tx, connection);
      const liveA = await seedIdentity(tx, connection);
      const liveB = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: target.id,
        ingestRunId,
        field: 'name',
        value: 'Private erased name',
        observedAt: new Date(),
      });
      const pairs: ShadowPair[] = [
        { a: target.id, b: other.id, breakdown: { signals: [] } },
        { a: liveA.id, b: liveB.id, breakdown: { signals: [] } },
      ];
      return { target, pairs, liveIds: [liveA.id, liveB.id].sort() };
    });
    let entered!: () => void;
    const asking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    let providerState: unknown;
    const pending = runShadowJudgments(t.db, ws, pairs, {
      provider: {
        id: 'jev',
        capCalls: 10,
        provider: {
          id: 'jev',
          model: 'jev-1.13.0',
          verify: async () => true,
          ask: async (state, questions) => {
            providerState = state;
            entered();
            await answer;
            return {
              model: 'jev-1.13.0',
              answers: Object.fromEntries(
                questions.map((question) => [
                  question.id,
                  { type: 'noul' as const, probability: 0.7, confidence: null },
                ]),
              ),
            };
          },
        },
      },
    });
    try {
      await Promise.race([
        asking,
        pending.then(() => {
          throw new Error('shadow pass ended without asking the provider');
        }),
      ]);
      expect(JSON.stringify(providerState)).toContain('Private erased name');
      const erased = await redactMember(t.db, ws, {
        memberId: target.memberId,
        reason: 'erase while the provider holds a pre-erasure snapshot',
      });
      expect(erased.observations).toBe(1);
    } finally {
      release();
    }
    const report = await pending;
    expect(report).toMatchObject({ pairs: 2, judged: 1, reused: 0, unasked: 1, calls: 1 });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.judgments);
      expect(rows).toHaveLength(1);
      expect([rows[0]?.aIdentityId, rows[0]?.bIdentityId]).toEqual(liveIds);
      const usage = await tx.select().from(schema.judgmentUsage);
      expect(usage[0]?.calls).toBe(1);
    });
  });
});
