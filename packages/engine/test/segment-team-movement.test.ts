/**
 * A segment's movement as the community sees it (launch QA, 2026-12-13).
 *
 * Membership is materialised for everybody a filter matches, staff included:
 * `contact.is_team` is a filter field, and a segment routing rule may opt into
 * the team with `not_team: false`, so both the rows and the
 * `segment.member_*` events carry them. What a person reads — the Movement
 * list, its totals, a refresh's "entered/left" — is a headline count, and
 * every headline count leaves the team out. QA found the list and the
 * refresh counts did not (85 "left" rows beside a chip of 11; 74 were staff).
 *
 * The second half is the case the fix must not break: somebody who becomes
 * staff while in a segment. Their earlier arrival is already in the event log,
 * so their departure must be too, or a consumer holding "entered" never hears
 * "left". The read side follows their standing now, so the list and its
 * totals drop them together and bring them back together.
 */
import type { SegmentFilter } from '@ocmgr/core';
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
import { createTag, tagMember, untagMember } from '../src/labels.js';
import {
  communityMoveCounts,
  deferredSegments,
  INLINE_MEMBER_LIMIT,
  refreshSegment,
  segmentHistory,
  segmentMembershipCounts,
} from '../src/segment-membership.js';
import { createSegment, updateSegment } from '../src/segments.js';
import { setWorkspaceSettings } from '../src/team.js';

const CHAMPIONS: SegmentFilter = { field: 'contact.tags', op: 'any_of', value: ['champion'] };

describe.skipIf(databaseUrl() === null)('segment movement leaves the team out', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('lists, totals and refresh counts agree, while events stay paired', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await createTag(tx, { name: 'champion' });
      const ada = (await seedIdentity(tx, connection)).memberId;
      const sam = (await seedIdentity(tx, connection)).memberId;
      await tagMember(tx, { memberId: sam, tag: 'team' });
      const segment = await createSegment(tx, {
        name: 'Champions',
        definition: { filter: CHAMPIONS },
      });

      // Arrivals through the hooks: both rows open, only Ada is the community.
      await tagMember(tx, { memberId: ada, tag: 'champion' });
      await tagMember(tx, { memberId: sam, tag: 'champion' });
      // Departures through a whole walk: the champion rows go without a hook.
      await tx.execute(sql`delete from member_tags where tag_id in (
        select id from tags where lower(name) = 'champion')`);
      const walked = await refreshSegment(tx, segment.id);
      expect(walked.left.map((m) => m.memberId).sort()).toEqual([ada, sam].sort());
      expect(await communityMoveCounts(tx, walked)).toEqual({ entered: 0, left: 1 });

      const history = await segmentHistory(tx, segment.id);
      expect(history.totals).toEqual({ entered: 1, left: 1 });
      expect(history.transitions.map((r) => [r.memberId, r.direction])).toEqual([
        [ada, 'left'],
        [ada, 'entered'],
      ]);
      // The raw log keeps both people's pairs: routing filters the team per rule.
      const events = (
        await tx.execute<{ topic: string; member: string }>(sql`
          select topic, payload->>'member_id' as member from outbound_events
          where topic like 'segment.member_%' and payload->>'segment_id' = ${segment.id}`)
      ).rows;
      const key = (e: { topic: string; member: string }) => `${e.topic} ${e.member}`;
      expect(events.map(key).sort()).toEqual(
        [
          { topic: 'segment.member_entered', member: ada },
          { topic: 'segment.member_entered', member: sam },
          { topic: 'segment.member_left', member: ada },
          { topic: 'segment.member_left', member: sam },
        ]
          .map(key)
          .sort(),
      );
    });
  });

  it('somebody who becomes staff leaves the list and the totals together, and their departure is still announced', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await createTag(tx, { name: 'champion' });
      const kim = (await seedIdentity(tx, connection)).memberId;
      const segment = await createSegment(tx, {
        name: 'Champions',
        definition: { filter: CHAMPIONS },
      });
      await tagMember(tx, { memberId: kim, tag: 'champion' });
      expect((await segmentHistory(tx, segment.id)).totals).toEqual({ entered: 1, left: 0 });

      // Kim joins the team while in the segment.
      await tagMember(tx, { memberId: kim, tag: 'team' });
      const asStaff = await segmentHistory(tx, segment.id);
      expect(asStaff.totals).toEqual({ entered: 0, left: 0 });
      expect(asStaff.transitions).toEqual([]);
      const counts = await segmentMembershipCounts(tx, segment.id);
      expect(counts).toMatchObject({ memberCount: 0, teamExcluded: 1 });

      // Kim stops matching as staff: the row closes and the departure is
      // recorded, pairing the arrival a consumer already holds.
      await untagMember(tx, { memberId: kim, tag: 'champion' });
      const left = (
        await tx.execute(sql`select 1 from outbound_events
          where topic = 'segment.member_left' and payload->>'member_id' = ${kim}
            and payload->>'segment_id' = ${segment.id}`)
      ).rows;
      expect(left).toHaveLength(1);
      expect((await segmentHistory(tx, segment.id)).transitions).toEqual([]);

      // And back in the community, both halves are counted and listed again.
      await untagMember(tx, { memberId: kim, tag: 'team' });
      const back = await segmentHistory(tx, segment.id);
      expect(back.totals).toEqual({ entered: 1, left: 1 });
      expect(back.transitions.map((r) => r.direction)).toEqual(['left', 'entered']);
    });
  });

  it('reports what a save or a team-domain change deferred, and nothing merely due', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into members (workspace_id) select ${ws}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT + 1})`,
      );
      for (const name of ['champion', 'speaker']) await createTag(tx, { name });
      const large = await createSegment(tx, {
        name: 'Large',
        definition: { filter: CHAMPIONS },
      });
      expect((await segmentMembershipCounts(tx, large.id)).evaluatedAt).toBeUndefined();
      expect(await deferredSegments(tx)).toEqual([large.id]);
      await refreshSegment(tx, large.id);
      // Walked, and only due an hourly tick later: not deferred.
      expect(await deferredSegments(tx)).toEqual([]);
      await updateSegment(tx, {
        segment: large.id,
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['speaker'] } },
      });
      expect(await deferredSegments(tx)).toEqual([large.id]);
      await refreshSegment(tx, large.id);
      await setWorkspaceSettings(tx, { teamDomains: ['staff.example'] });
      expect(await deferredSegments(tx)).toEqual([large.id]);
      // Owed departures come first in a sweep. They must not crowd a newly
      // edited segment out of its own refresh, or truncate a team change.
      await tx.execute(sql`insert into segments (workspace_id, name, definition, announce_left_at)
        select ${ws}::uuid, 'Owed ' || n, '{}'::jsonb, now() from generate_series(1,201) n`);
      expect(await deferredSegments(tx, large.id)).toEqual([large.id]);
      expect(await deferredSegments(tx)).toHaveLength(202);
    });
  });
});
