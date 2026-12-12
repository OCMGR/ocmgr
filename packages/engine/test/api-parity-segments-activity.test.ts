import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import {
  addToSegment,
  createSegment,
  getSegmentMemberStatus,
  listActivity,
  listCustomFields,
  removeFromSegment,
  segmentHistoryFor,
  segmentPredicate,
  setSegmentMemberStatus,
  untagOrganisation,
  updateSegment,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('segments and activity API parity regressions', () => {
  let t: TestDatabase, ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('announces only actual manual transitions and retains manual status across both reasons', async () => {
    await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const segment = await createSegment(tx, {
        name: 'Reasons',
        definition: {
          filter: {
            field: 'contact.identity_count',
            op: 'gte',
            value: 1,
          },
        },
        statuses: [
          {
            key: 'automatic',
            label: 'Automatic',
            tone: 'healthy',
            filter: {
              field: 'contact.identity_count',
              op: 'gte',
              value: 1,
            },
          },
          { key: 'invited', label: 'Invited', tone: 'accent' },
        ],
      });
      const input = { segment: segment.id, memberId: member.memberId };
      await setSegmentMemberStatus(tx, { ...input, status: 'invited' }, { type: 'api', id: 'key' });
      const before = await getSegmentMemberStatus(tx, input);
      await addToSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
      expect(await getSegmentMemberStatus(tx, input)).toEqual({ ...before, kind: 'both' });
      await removeFromSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
      expect(await getSegmentMemberStatus(tx, input)).toEqual(before);
      expect((await segmentHistoryFor(tx, segment.id)).totals).toEqual({ entered: 1, left: 0 });
      const manual = await createSegment(tx, { name: 'Manual' });
      for (let n = 0; n < 2; n++)
        await addToSegment(tx, { segment: manual.id, memberIds: [member.memberId] });
      for (let n = 0; n < 2; n++)
        await removeFromSegment(tx, { segment: manual.id, memberIds: [member.memberId] });
      const events = (
        await tx.execute<{ topic: string; kind: string }>(sql`
        select topic, payload->>'kind' as kind from outbound_events
        where payload->>'segment_id' = ${manual.id} and topic like 'segment.%' order by topic
      `)
      ).rows;
      expect(events).toEqual([
        { topic: 'segment.member_entered', kind: 'explicit' },
        { topic: 'segment.member_left', kind: 'explicit' },
      ]);
    });
  });

  it('appends statuses without losing filters and accepts midnight UTC snoozes', async () => {
    await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const first = {
        key: 'active',
        label: 'Active',
        tone: 'accent' as const,
        filter: {
          field: 'contact.identity_count',
          op: 'gte' as const,
          value: 1,
        },
      };
      const segment = await createSegment(tx, { name: 'Statuses', statuses: [first] });
      const result = await updateSegment(tx, {
        segment: segment.id,
        appendStatus: {
          key: 'done',
          label: 'Done',
          tone: 'healthy',
        },
      });
      expect(result.statuses).toEqual([first, { key: 'done', label: 'Done', tone: 'healthy' }]);
      await addToSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
      expect(
        await setSegmentMemberStatus(tx, {
          segment: segment.id,
          memberId: member.memberId,
          snooze_until: '2027-01-01',
        }),
      ).toMatchObject({ snoozedUntil: '2027-01-01T00:00:00.000Z' });
    });
  });

  it('excludes sign-ups and sign-ins from contributions in filters and analytics', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      for (const type of ['signed_up', 'signed_in', 'joined', 'reaction']) {
        const member = await seedIdentity(tx, connection);
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: member.id,
          externalId: type,
          type,
          occurredAt: new Date(),
        });
      }
      const predicate = await segmentPredicate(tx, {
        filter: { field: 'activity.count', op: 'gte', value: 1, where: { is_contribution: true } },
      });
      expect(
        (
          await tx.execute(
            sql`select m.id from members m left join member_profiles p on p.member_id = m.id where ${predicate}`,
          )
        ).rows,
      ).toHaveLength(1);
    });
    const result = await runQuery(t.db, ws, {
      sql: 'select type from analytics.activity where is_contribution',
    });
    expect(result.rows).toEqual([{ type: 'reaction' }]);
  });

  it('names organisation-only fields and all custom operators in refusals', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.customFields).values([
        { key: 'company_tier', name: 'Company tier', subject: 'organisation', valueType: 'int' },
        { key: 'member_score', name: 'Member score', subject: 'member', valueType: 'int' },
      ]);
      const fields = await listCustomFields(tx);
      expect(fields.fields.find((f) => f.key === 'company_tier')?.entityTypes).toEqual([
        'organization',
      ]);
      await expect(
        segmentPredicate(tx, {
          filter: { field: 'contact.custom.company_tier', op: 'gte', value: 1 },
        }),
      ).rejects.toThrow(/organisation-only field/);
      await expect(
        segmentPredicate(tx, {
          filter: { field: 'contact.custom.member_score', op: 'contains', value: '5' },
        }),
      ).rejects.toThrow(/is_empty, is_not_empty/);
      await expect(
        segmentPredicate(tx, {
          filter: { field: 'organisation.key', op: 'any_of', value: ['example.com'] },
        }),
      ).rejects.toThrow(/domain:/);
    });
  });

  it('returns a null tag id when no organisation tag exists', async () => {
    await t.db.tenant(ws, async (tx) => {
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:tag-parity.example',
          kind: 'email_domain',
          name: 'Tag parity',
        })
        .returning();
      if (!organisation) throw new Error('organisation missing');
      expect(
        await untagOrganisation(tx, { organisation: organisation.id, tag: 'missing' }),
      ).toMatchObject({ tagId: null, removed: false });
    });
  });

  it('shares a root title with replies, without crossing connection boundaries', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      for (let n = 0; n < 3; n++)
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: member.id,
          externalId: `thread-${n}`,
          type: 'comment',
          occurredAt: new Date(Date.now() - (3 - n) * 1000),
          threadRef: 'thread:one',
          payload: n === 0 ? { title: 'Lagos meetup' } : {},
        });
      const other = await seedConnection(tx);
      const outsider = await seedIdentity(tx, other);
      await tx.insert(schema.activityEvents).values({
        connectionId: other,
        identityId: outsider.id,
        externalId: 'unrelated',
        type: 'comment',
        occurredAt: new Date(),
        threadRef: 'thread:one',
      });
      const result = await listActivity(tx, { title: 'Lagos' });
      expect(result.events).toHaveLength(3);
      expect(result.events.every((e) => e.title === 'Lagos meetup')).toBe(true);
      const filtered = await listActivity(tx, { needsReply: false });
      expect(filtered.events.length).toBeGreaterThan(0);
      expect(filtered.events.every((e) => e.needsReply === false)).toBe(true);
    });
  });

  it('returns ISO timestamps without converting text columns', async () => {
    const result = await runQuery(t.db, ws, {
      sql: "select '2026-11-08 10:00:00+00'::timestamptz as zoned, '2026-11-08 10:00:00'::timestamp as naive, '2026-11-08 10:00:00'::text as label",
    });
    expect(result.rows).toEqual([
      {
        zoned: '2026-11-08T10:00:00.000Z',
        naive: '2026-11-08T10:00:00.000Z',
        label: '2026-11-08 10:00:00',
      },
    ]);
  });
});
