/** Refreshing an id whose representative left must not query every old merge. */
import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { memberAnchor } from '../src/member-anchor.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('member representative statement count', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('bounds refresh statements independently of unsuitable historical merges', async () => {
    const counts: number[] = [];
    for (const size of [20, 2000]) {
      const ws = await seedWorkspace(t.system);
      const current = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const old = await seedIdentity(tx, connection);
        const current = await seedIdentity(tx, connection);
        await tx
          .update(schema.members)
          .set({ anchorIdentityId: old.id })
          .where(eq(schema.members.id, current.memberId));
        // After an id swap all the old endpoints have left the surviving id.
        for (let offset = 0; offset < size; offset += 500) {
          const batch = Array.from({ length: Math.min(500, size - offset) }, () => ({
            identity: randomUUID(),
            member: randomUUID(),
            edge: randomUUID(),
          }));
          await tx.insert(schema.members).values(
            batch.map((v) => ({
              id: v.member,
              status: 'tombstone' as const,
              mergedInto: current.memberId,
            })),
          );
          await tx.insert(schema.identities).values(
            batch.map((v) => ({
              id: v.identity,
              memberId: old.memberId,
              connectionId: connection,
              sourceKind: 'github' as const,
              externalId: v.identity,
            })),
          );
          await tx.insert(schema.links).values(
            batch.map((v) => ({
              id: v.edge,
              aIdentityId: [old.id, v.identity].sort()[0] as string,
              bIdentityId: [old.id, v.identity].sort()[1] as string,
              method: 'manual',
              confidence: 1,
              createdByType: 'user' as const,
            })),
          );
          await tx.insert(schema.auditEvents).values(
            batch.map((v) => ({
              actorType: 'user' as const,
              action: 'member.merged',
              subjects: {
                linkId: v.edge,
                survivor: current.memberId,
                loser: v.member,
                moved: [v.identity],
              },
            })),
          );
        }
        return current;
      });
      const measured = measurePool(t.pool);
      await createDb(measured.pool).tenant(ws, async (tx) => {
        measured.statements.length = 0;
        expect(await memberAnchor(tx, current.memberId)).toBe(current.id);
        counts.push(measured.statements.length);
      });
    }
    expect(counts).toEqual([5, 5]);
  });
});
