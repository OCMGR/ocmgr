import { schema } from '@ocmgr/db';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listJudgments } from '../src/judgment.js';

it.skipIf(databaseUrl() === null)(
  'lists a judgment regardless of pair order or UUID case',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection, {
          id: 'aaaaaaaa-0000-4000-8000-000000000001',
        });
        const b = await seedIdentity(tx, connection, {
          id: 'bbbbbbbb-0000-4000-8000-000000000002',
        });
        await tx.insert(schema.judgments).values({
          aIdentityId: a.id,
          bIdentityId: b.id,
          provider: 'jev',
          model: 'jev-1.13.0',
          question: 'same_person',
          probability: 0.7,
          stateHash: 'pair-case',
        });
        const expected = await listJudgments(tx, { pair: [a.id, b.id] });
        expect(expected.judgments).toHaveLength(1);
        for (const pair of [
          [a.id, b.id.toUpperCase()],
          [b.id.toUpperCase(), a.id],
          [a.id.toUpperCase(), b.id.toUpperCase()],
        ] as const)
          expect(await listJudgments(tx, { pair })).toEqual(expected);
      });
    } finally {
      await t.close();
    }
  },
);
