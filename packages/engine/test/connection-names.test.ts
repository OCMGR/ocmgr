/**
 * Connection names on accounts. Two generic webhooks are both
 * "Push API" by kind; every read that shows an account carries its
 * connection's name so they can be told apart, and the member list can be
 * narrowed to one connection as well as to a kind.
 */
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type SeededIdentity,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { explainMember, getMember, listMembers, loadReviewQueue } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('connection names on accounts (F-members-14)', () => {
  let t: TestDatabase;
  let ws: string;
  let signups: string;
  let meetup: string;
  let carrierConnection: string;
  let a: SeededIdentity;
  let b: SeededIdentity;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      signups = await seedConnection(tx, 'generic');
      meetup = await seedConnection(tx, 'generic');
      carrierConnection = await seedConnection(tx, 'generic');
      await tx.execute(sql`update connections set name = 'Product sign-ups (webhook)'
        where id = ${signups}::uuid`);
      await tx.execute(sql`update connections set name = 'Meetup RSVPs (webhook)'
        where id = ${meetup}::uuid`);
      // The Manual connection a hand-added activity uses: bookkeeping, not a source.
      await tx.execute(sql`update connections set name = 'Manual', config = '{"manual": true}'
        where id = ${carrierConnection}::uuid`);
      // Pushes, not the harness's GitHub accounts.
      const push = async (connectionId: string, externalId: string): Promise<SeededIdentity> => {
        const member = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows[0]?.id as string;
        const [row] = await tx
          .insert(schema.identities)
          .values({ connectionId, sourceKind: 'generic', externalId, memberId: member })
          .returning({ id: schema.identities.id });
        return { id: row?.id as string, memberId: member, connectionId };
      };
      a = await push(signups, 'app-101');
      b = await push(meetup, 'evt-008');
      // A carrier exists in storage but is absent from account projections.
      await tx.execute(sql`insert into identities (member_id, connection_id, source_kind, external_id)
        values (${a.memberId}::uuid, ${carrierConnection}::uuid, 'generic', ${`manual:${a.memberId}`})`);
      const [x, y] = [a.id, b.id].sort() as [string, string];
      await tx.insert(schema.reviewItems).values({
        aIdentityId: x,
        bIdentityId: y,
        score: 0.8,
        logit: 1.4,
        breakdown: {},
      });
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('get_member names each account’s connection, and no carrier’s', async () => {
    const member = await t.db.tenant(ws, (tx) => getMember(tx, a.memberId));
    const account = member.identities.find((i) => i.identityId === a.id);
    expect(account).toMatchObject({
      source: 'generic',
      connectionId: signups,
      connectionName: 'Product sign-ups (webhook)',
    });
    const carrier = member.identities.find((i) => i.carrier === true);
    expect(carrier).toBeUndefined();
  });

  it('explain_link names them too', async () => {
    const explained = await t.db.tenant(ws, (tx) => explainMember(tx, b.memberId));
    expect(explained.identities).toEqual([
      expect.objectContaining({ identityId: b.id, connectionName: 'Meetup RSVPs (webhook)' }),
    ]);
  });

  it('review cards name each side’s connection', async () => {
    const queue = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 10 }));
    const item = queue.items[0];
    const names = Object.fromEntries(
      [item?.a, item?.b].map((card) => [card?.identityId, card?.connectionName]),
    );
    expect(names).toEqual({
      [a.id]: 'Product sign-ups (webhook)',
      [b.id]: 'Meetup RSVPs (webhook)',
    });
  });

  it('the member list names accounts and narrows to one connection, not the whole kind', async () => {
    const byKind = await t.db.tenant(ws, (tx) =>
      listMembers(tx, { source: 'generic', include: ['accounts'] }),
    );
    expect(byKind.members.map((m) => m.memberId).sort()).toEqual([a.memberId, b.memberId].sort());
    const row = byKind.members.find((m) => m.memberId === a.memberId);
    expect(row?.accounts).toContainEqual(
      expect.objectContaining({ identityId: a.id, connectionName: 'Product sign-ups (webhook)' }),
    );
    const carrier = row?.accounts?.find((x) => x.identityId !== a.id);
    expect(carrier).toBeUndefined();

    const byConnection = await t.db.tenant(ws, (tx) =>
      listMembers(tx, { connection: meetup, include: ['accounts'] }),
    );
    expect(byConnection.members.map((m) => m.memberId)).toEqual([b.memberId]);
    expect(byConnection.total).toBe(1);
  });
});
