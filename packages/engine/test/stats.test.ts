import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { listOrganisations, mergeMembers, redactMember, stats, tagMember } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('workspace organisation headline', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('agrees with the community list while retaining empty companies and hiding aliases', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, (tx) =>
      tx.insert(schema.organisations).values({
        key: 'domain:foreign.test',
        kind: 'email_domain',
        name: 'Other workspace',
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const staff = await seedIdentity(tx, connection);
      const visitor = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      for (const [name, memberIds] of [
        ['staff', [staff.memberId]],
        ['mixed', [staff.memberId, visitor.memberId]],
        ['community', [visitor.memberId]],
        ['retained-empty', []],
        ['retained-alias', []],
      ] as const) {
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: `domain:${name}.test`,
            kind: 'email_domain',
            name,
            memberCount: memberIds.length,
          })
          .returning();
        if (!org) throw new Error('organisation insert returned no row');
        if (memberIds.length)
          await tx
            .insert(schema.organisationMembers)
            .values(memberIds.map((memberId) => ({ organisationId: org.id, memberId })));
      }
      await tx.insert(schema.organisationAliases).values({
        canonicalKey: 'domain:community.test',
        aliasKey: 'domain:retained-alias.test',
      });
      const page = await listOrganisations(tx, { team: false });
      expect(page.organisations.map((o) => o.name).sort()).toEqual([
        'community',
        'mixed',
        'retained-empty',
      ]);
      expect((await stats(tx)).organisations).toBe(page.total);
    });
  });

  it('leaves out what an erased member keeps stored', async () => {
    const ws = await seedWorkspace(t.system);
    const totals = () =>
      t.db.tenant(ws, async (tx) => {
        const { identities, activityEvents } = await stats(tx);
        return [identities.total, identities.accounts, identities.bySource.github, activityEvents];
      });
    const erased = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIdentity(tx, connection, { activity: 2 });
      return (await seedIdentity(tx, connection, { activity: 3 })).memberId;
    });
    expect(await totals()).toEqual([2, 2, 2, 5]);
    await redactMember(t.db, ws, { memberId: erased, reason: 'Erase' });
    expect(await totals()).toEqual([1, 1, 1, 2]);
  });

  it('never counts more than there was while people are erased and arrive', async () => {
    let statements = 1;
    for (let after = 0; after < statements; after++) {
      const ws = await seedWorkspace(t.system);
      const { connection, memberId } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        return {
          connection,
          memberId: (await seedIdentity(tx, connection, { activity: 1 })).memberId,
        };
      });
      const counted = await t.db.tenant(ws, async (tx) => {
        // Under the query builder too, so that no read goes past it.
        type Query = (...query: unknown[]) => Promise<unknown>;
        const { client } = (tx as unknown as { session: { client: { query: Query } } }).session;
        const { query } = client;
        statements = 0;
        client.query = async (...args) => {
          const result = await query.apply(client, args);
          if (statements++ === after) {
            await redactMember(t.db, ws, { memberId, reason: 'Erase' });
            await t.db.tenant(ws, (other) => seedIdentity(other, connection, { activity: 1 }));
          }
          return result;
        };
        try {
          return await stats(tx);
        } finally {
          client.query = query;
        }
      });
      expect([0, 1], `after statement ${after}`).toContain(counted.activityEvents);
      expect([0, 1], `after statement ${after}`).toContain(counted.members.active);
    }
    expect(statements).toBeGreaterThan(3);
  });

  it('leaves out what an erased person’s other account did, on a member who stays', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const { erased, twin } = await t.db.tenant(ws, async (tx) => {
      const [first, second, slack] = [
        await seedConnection(tx),
        await seedConnection(tx),
        await seedConnection(tx, 'slack'),
      ];
      const erased = await seedIdentity(tx, first, { externalId: 'X', activity: 1 });
      const twin = await seedIdentity(tx, second, { externalId: 'X', activity: 3 });
      const own = await seedIdentity(tx, slack, { externalId: 'U1', activity: 2 });
      await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: own.memberId,
        reason: 'wrongly joined',
        actor: userActor,
      });
      return { erased, twin };
    });
    const activity = () => t.db.tenant(ws, async (tx) => (await stats(tx)).activityEvents);
    expect(await activity()).toBe(6);
    const { twins } = await redactMember(t.db, ws, { memberId: erased.memberId, reason: 'Erase' });
    expect(twins.map((other) => other.identityId)).toEqual([twin.id]);
    expect(await activity()).toBe(2);
  });
});
