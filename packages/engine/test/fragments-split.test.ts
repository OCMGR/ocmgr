import { link, schema } from '@ocmgr/db';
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
import { addIdentityFragment, addIdentityFragments } from '../src/fragments.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('fragment attribution after a split', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['manual', 'api:clay', 'enrichment:pdl'])(
    'keeps new %s facts on their explicit member without moving the split identity',
    async (source) => {
      const ws = await seedWorkspace(t.system);
      const original = await t.db.tenant(ws, async (tx) =>
        seedIdentity(tx, await seedConnection(tx), {
          memberCreatedAt: new Date('2020-01-01T00:00:00Z'),
          activity: 1,
        }),
      );
      const append = (memberId: string, value: string) =>
        t.db.tenant(ws, (tx) =>
          addIdentityFragment(tx, { memberId, source, field: 'title', value }),
        );
      const first = await append(original.memberId, 'First fact');
      expect(first.memberId).toBe(original.memberId);
      const split = await t.db.tenant(ws, (tx) =>
        splitMemberIdentity(tx, first.identityId, {
          by: { type: 'user' },
          allowPinned: true,
          reason: 'This source account belongs to somebody else',
          expectMemberId: original.memberId,
        }),
      );
      expect(split.toMemberId).not.toBe(original.memberId);

      const batchInput = {
        memberId: original.memberId.toUpperCase(),
        source,
        field: 'title' as const,
        value: 'Original member fact',
      };
      const [added, duplicate] = await t.db.tenant(ws, (tx) =>
        addIdentityFragments(tx, [batchInput, batchInput]),
      );
      if (!added) throw new Error('Missing fragment result');
      expect(added.memberId).toBe(original.memberId);
      expect(added.identityId).not.toBe(first.identityId);
      expect(added.linked).toBe(true);
      expect(duplicate).toMatchObject({
        memberId: original.memberId,
        identityId: added.identityId,
        observationsWritten: 0,
        linked: false,
      });
      expect(await append(original.memberId, 'Original member fact')).toMatchObject({
        memberId: original.memberId,
        identityId: added.identityId,
        observationsWritten: 0,
        linked: false,
      });
      // A current source account is reused even when its key names the old member.
      expect(await append(split.toMemberId, 'Split member fact')).toMatchObject({
        memberId: split.toMemberId,
        identityId: first.identityId,
        linked: false,
      });
      await t.db.tenant(ws, async (tx) => {
        const actors = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, first.connectionId));
        expect(actors).toHaveLength(2);
        // Adding a fact about somebody does not mean they were seen.
        expect(actors.map((actor) => [actor.firstSeen, actor.lastSeen])).toEqual([
          [null, null],
          [null, null],
        ]);
        expect(actors.find((actor) => actor.id === first.identityId)?.memberId).toBe(
          split.toMemberId,
        );
        expect(actors.find((actor) => actor.id === added.identityId)?.memberId).toBe(
          original.memberId,
        );
        const facts = await tx
          .select({ memberId: schema.identities.memberId, value: schema.observations.value })
          .from(schema.observations)
          .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
          .where(eq(schema.identities.connectionId, first.connectionId));
        expect(facts).toHaveLength(3);
        expect(facts).toEqual(
          expect.arrayContaining([
            { memberId: split.toMemberId, value: 'First fact' },
            { memberId: split.toMemberId, value: 'Split member fact' },
            { memberId: original.memberId, value: 'Original member fact' },
          ]),
        );
      });
    },
  );

  it('keeps a member’s facts with the accounts that stay when their anchor is split out', async () => {
    const ws = await seedWorkspace(t.system);
    const { github, slack } = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const github = await seedIdentity(tx, conn, {
        // Carrier links sort their ends. Put the split account on side A.
        id: '00000000-0000-4000-8000-00000000000a',
        externalId: 'oldest',
        memberCreatedAt: new Date('2020-01-01T00:00:00Z'),
      });
      const slack = await seedIdentity(tx, conn, { externalId: 'newer' });
      // An automatic merge, not a person's decision: nothing is pinned.
      await link(tx, github.id, slack.id, {
        confidence: 0.99,
        method: 'deterministic:email',
        createdBy: { type: 'system' },
      });
      return { github, slack };
    });
    const memberId = (
      await t.db.tenant(ws, (tx) =>
        tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, slack.id)),
      )
    )[0]?.memberId as string;
    const fact = await t.db.tenant(ws, (tx) =>
      addIdentityFragment(tx, { memberId, source: 'manual', field: 'title', value: 'Engineer' }),
    );
    expect(fact.linked).toBe(true);
    // Write scope, no pin override: the carrier's pin is not a person's merge.
    const split = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, github.id.toUpperCase(), { by: { type: 'user' } }),
    );
    expect(split.identityId).toBe(github.id);
    expect(split.linksRemoved).toBe(1);
    const holders = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities);
      return new Map(rows.map((row) => [row.id, row.memberId]));
    });
    expect(holders.get(fact.identityId)).toBe(holders.get(slack.id));
    expect(holders.get(github.id)).not.toBe(holders.get(slack.id));
    // The member whose only account was split out is left alone, too.
    const alone = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, slack.id, { by: { type: 'user' } }),
    );
    expect(alone.linksRemoved).toBe(0);
    expect(alone.toMemberId).toBe(holders.get(slack.id));
    const supplied = github.id.toUpperCase();
    await expect(
      t.db.tenant(ws, (tx) =>
        splitMemberIdentity(tx, supplied, {
          by: { type: 'user' },
          expectMemberId: alone.toMemberId,
        }),
      ),
    ).rejects.toMatchObject({
      identityId: supplied,
      message: `no identity ${supplied} in this workspace`,
    });
    const after = await t.db.tenant(ws, (tx) =>
      tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, fact.identityId)),
    );
    expect(after[0]?.memberId).toBe(holders.get(slack.id));
  });

  it('does not reuse a non-fragment account on a connection with the same source name', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'generic', name: 'api:clay', config: {} })
        .returning();
      if (!connection) throw new Error('Missing source connection');
      const original = await seedIdentity(tx, connection.id, {
        externalId: 'external-contact',
        activity: 1,
      });
      const added = await addIdentityFragment(tx, {
        memberId: original.memberId,
        source: 'api:clay',
        field: 'title',
        value: 'A fact from the API',
      });
      expect(added.memberId).toBe(original.memberId);
      expect(added.connectionId).toBe(connection.id);
      expect(added.identityId).not.toBe(original.id);
      expect(added.linked).toBe(true);
      expect(
        await tx
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.identityId, original.id)),
      ).toEqual([]);
    });
  });
});
