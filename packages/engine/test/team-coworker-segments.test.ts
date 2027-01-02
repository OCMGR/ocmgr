import { schema } from '@ocmgr/db';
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
import { tagMember, tagMembers, untagMember } from '../src/labels.js';
import { INLINE_MEMBER_LIMIT, refreshSegment } from '../src/segment-membership.js';
import { createSegment } from '../src/segments.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('team changes refresh coworkers', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  for (const bulk of [false, true])
    it(`announces coworker departures and returns (${bulk ? 'bulk' : 'single'})`, async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection);
        const b = await seedIdentity(tx, connection);
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: 'domain:acme.io',
            kind: 'email_domain',
            domain: 'acme.io',
            name: 'Acme',
            memberCount: 2,
          })
          .returning();
        if (!org) throw new Error('missing organisation');
        await tx
          .insert(schema.organisationMembers)
          .values([a, b].map((m) => ({ organisationId: org.id, memberId: m.memberId })));
        const base = await createSegment(tx, {
          name: 'Pairs',
          definition: {
            filter: {
              all: [
                { field: 'contact.is_team', op: 'is', value: false },
                { field: 'organisation.member_count', op: 'gte', value: 2 },
              ],
            },
          },
        });
        const nested = await createSegment(tx, {
          name: 'Nested',
          definition: { filter: { field: 'contact.segments', op: 'any_of', value: ['Pairs'] } },
        });
        const open = async (id: string) =>
          (
            await tx.execute<{ member_id: string }>(
              sql`select member_id from segment_memberships where segment_id = ${id}::uuid and left_at is null order by member_id`,
            )
          ).rows.map((r) => r.member_id);
        expect(await open(nested.id)).toEqual([a.memberId, b.memberId].sort());
        if (bulk) await tagMembers(tx, { memberIds: [a.memberId], tag: 'team' });
        else await tagMember(tx, { memberId: a.memberId, tag: 'team' });
        expect(await open(base.id)).toEqual([]);
        expect(await open(nested.id)).toEqual([]);
        expect(
          (
            await tx.execute(
              sql`select 1 from outbound_events where topic = 'segment.member_left' and payload->>'segment_id' = ${base.id} and payload->>'member_id' = ${b.memberId}`,
            )
          ).rows,
        ).toHaveLength(1);
        if (bulk) await tagMembers(tx, { memberIds: [a.memberId], tag: 'team', remove: true });
        else await untagMember(tx, { memberId: a.memberId, tag: 'team' });
        expect(await open(nested.id)).toEqual([a.memberId, b.memberId].sort());
        await setWorkspaceSettings(tx, { teamDomains: ['acme.io'] });
        expect(
          (
            await tx.execute(
              sql`select 1 from segments where id = ${nested.id}::uuid and refresh_queued_at is not null`,
            )
          ).rows,
        ).toHaveLength(1);
      });
    });

  it('defers only organisation readers past the coworker bound', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:large.io',
          kind: 'email_domain',
          name: 'Large',
          memberCount: INLINE_MEMBER_LIMIT + 2,
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: a.memberId });
      await tx.execute(
        sql`with people as (insert into members(workspace_id) select ${ws}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT + 1}) returning id) insert into organisation_members(organisation_id, member_id) select ${org.id}::uuid, id from people`,
      );
      const sized = await createSegment(tx, {
        name: 'Sized',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      const contact = await createSegment(tx, {
        name: 'Community',
        definition: { filter: { field: 'contact.is_team', op: 'is', value: false } },
      });
      await refreshSegment(tx, sized.id);
      await refreshSegment(tx, contact.id);
      await tagMember(tx, { memberId: a.memberId, tag: 'team' });
      const stale = (
        await tx.execute<{ id: string }>(
          sql`select id from segments where refresh_queued_at is not null`,
        )
      ).rows.map((r) => r.id);
      expect(stale).toEqual([sized.id]);
    });
  });
});
