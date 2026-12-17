import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createRoutingRule,
  createSegment,
  createTag,
  mergeMembers,
  sweepSegmentRoutes,
  tagMember,
} from '../src/index.js';
import { loadDeliverySubject } from '../src/routing/index.js';

/*
 * A segment delivery stores the member it was made for, and a merge does not
 * rewrite it. An activity card follows the merge through its identity; a
 * segment card has no identity, so the card must follow the tombstone to the
 * survivor itself. Without that, a card posted (or relabelled) after the merge
 * is drawn from a member with no accounts left and links to a page nobody can
 * open.
 */
describe.skipIf(databaseUrl() === null)('segment cards after a merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('renders the survivor, not the merged-away member', async () => {
    const ws = await seedWorkspace(t.system);
    const { slack, first, second } = await t.db.tenant(ws, async (tx) => {
      const slack = await seedConnection(tx, 'slack');
      const github = await seedConnection(tx, 'github');
      await createTag(tx, { name: 'champion' });
      await createSegment(tx, {
        name: 'Champions',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
      });
      const first = (await seedIdentity(tx, github)).memberId;
      const second = (await seedIdentity(tx, github)).memberId;
      return { slack, first, second };
    });
    await t.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: 'Champions → #community',
        eventTypes: ['segment.entered'],
        filter: { segment: 'Champions' },
        destinationConnectionId: slack,
        destinationChannelId: 'C0COMMUNITY',
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: first, tag: 'champion' });
      await tagMember(tx, { memberId: second, tag: 'champion' });
    });
    const made = await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx));
    expect(made).toHaveLength(2);

    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: first, otherMemberId: second, reason: 'same person' }),
    );
    const { tombstone, survivor } = await t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<{ id: string; status: string }>(
        sql`select id, status from members where id in (${first}::uuid, ${second}::uuid)`,
      );
      return {
        tombstone: rows.rows.find((r) => r.status !== 'active')?.id as string,
        survivor: rows.rows.find((r) => r.status === 'active')?.id as string,
      };
    });
    expect(tombstone).toBeDefined();
    expect(survivor).toBeDefined();

    const delivery = await t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select id from deliveries where member_id = ${tombstone}::uuid`,
      );
      return rows.rows[0]?.id as string;
    });
    expect(delivery, 'the delivery made before the merge names the tombstone').toBeDefined();

    const { subject } = await t.db.tenant(ws, (tx) =>
      loadDeliverySubject(tx, delivery, { publicUrl: 'https://ocmgr.example' }),
    );
    expect(subject.member.id).toBe(survivor);
    expect(subject.event.url).toMatch(/^https:\/\/ocmgr\.example\/segments\?open=[a-f0-9-]+$/);
    expect(subject.memberUrl).toBe(`https://ocmgr.example/members/${survivor}`);
    // Both accounts now belong to the survivor, and the card shows them.
    expect(subject.member.identities.length + (subject.member.moreIdentities ?? 0)).toBe(2);
  });
});
