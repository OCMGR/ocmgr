import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { mergeMembers, redactMember, unmergeLink } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('manual unmerge and erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each([3, 5])('undoes Ada–Bob and erases only Ada with activity %i', async (activity) => {
    const ws = await seedWorkspace(t.system);
    const { adaNow, bob, cy } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      // All accounts share first_seen; Ada sorts first, so choosing a merge
      // endpoint by timestamp and id would attach Cy to the wrong account.
      const ada = await seedIdentity(tx, connection, {
        activity,
        id: `00000000-0000-4000-8000-0000000000${activity}1`,
      });
      const bob = await seedIdentity(tx, connection, {
        activity: 2,
        id: `00000000-0000-4000-8000-0000000000${activity}2`,
      });
      const cy = await seedIdentity(tx, connection, {
        activity: 2,
        id: `00000000-0000-4000-8000-0000000000${activity}3`,
      });
      await tx.insert(schema.observations).values({
        identityId: cy.id,
        ingestRunId: await seedIngestRun(tx, connection),
        field: 'name',
        value: 'Cy survives',
        valueNorm: 'cy survives',
        observedAt: new Date(),
      });
      const first = await mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bob.memberId,
        reason: 'Ada–Bob',
        actor: userActor,
      });
      const second = await mergeMembers(tx, {
        memberId: cy.memberId,
        otherMemberId: bob.memberId,
        reason: 'Cy–Bob',
        actor: userActor,
      });
      expect(second.memberId).toBe(ada.memberId);
      const before = await tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, second.linkId as string));
      expect([before[0]?.aIdentityId, before[0]?.bIdentityId].sort()).toEqual(
        [bob.id, cy.id].sort(),
      );
      await unmergeLink(tx, first.linkId as string, {
        by: userActor,
        allowPinned: true,
        reason: 'Ada is not Bob',
      });
      const rows = await tx.select().from(schema.identities);
      const adaNow = rows.find((i) => i.id === ada.id)?.memberId as string;
      expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
      expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
        rows.find((i) => i.id === bob.id)?.memberId,
      );
      expect(rows.find((i) => i.id === cy.id)?.memberId).not.toBe(adaNow);
      expect(
        await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, second.linkId as string)),
      ).toEqual(before);
      return { adaNow, bob, cy };
    });
    await redactMember(t.db, ws, { memberId: adaNow, reason: 'Erase Ada only' });
    await t.db.tenant(ws, async (tx) => {
      const observations = await tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.identityId, cy.id));
      expect(observations[0]?.value).toBe('Cy survives');
      const accounts = await tx.select().from(schema.identities);
      expect(accounts.find((i) => i.id === cy.id)?.memberId).toBe(
        accounts.find((i) => i.id === bob.id)?.memberId,
      );
    });
  });
});
