import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getDigest } from '../src/digest.js';
import { listMembers } from '../src/members-list.js';
import { mergeMembers } from '../src/merge-members.js';
import { getMember } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { renderSinkSubjects } from '../src/sinks-render.js';

describe.skipIf(databaseUrl() === null)(
  'derived activity after erasing a twin on a live holder',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => t?.close());

    it.each([true, false])('counts only live activity, with own activity = %s', async (hasOwn) => {
      const ws = await seedWorkspace(t.system);
      const now = Date.now();
      const liveAt = new Date(now - 86_400_000);
      const f = await t.db.tenant(ws, async (tx) => {
        const first = await seedConnection(tx, 'github');
        const second = await seedConnection(tx, 'github');
        const original = await seedIdentity(tx, first, { externalId: '100' });
        const twin = await seedIdentity(tx, second, { externalId: '100' });
        const live = await seedIdentity(tx, second, { externalId: '200' });
        const bystander = await seedIdentity(tx, second, { externalId: '300' });
        await tx.insert(schema.activityEvents).values([
          {
            connectionId: second,
            identityId: twin.id,
            externalId: 'twin-old',
            type: 'issue',
            occurredAt: new Date(now - (hasOwn ? 40 : 2) * 86_400_000),
          },
          {
            connectionId: second,
            identityId: twin.id,
            externalId: 'twin-new',
            type: 'issue',
            occurredAt: new Date(now - 3_600_000),
          },
          ...(hasOwn
            ? [
                {
                  connectionId: second,
                  identityId: live.id,
                  externalId: 'live',
                  type: 'issue',
                  occurredAt: liveAt,
                },
              ]
            : []),
          {
            connectionId: second,
            identityId: bystander.id,
            externalId: 'bystander',
            type: 'issue',
            occurredAt: liveAt,
          },
        ]);
        await mergeMembers(tx, {
          memberId: twin.memberId,
          otherMemberId: live.memberId,
          reason: 'wrongly combined accounts',
        });
        return { original, twin, live, bystander };
      });
      await redactMember(t.db, ws, {
        memberId: f.original.memberId,
        reason: 'erase the original account everywhere',
      });
      const result = await t.db.tenant(ws, async (tx) => {
        const holder = await memberOf(tx, f.live.id);
        const [erasure] = await tx
          .select({ subjects: schema.auditEvents.subjects })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.redacted'));
        expect(erasure?.subjects.twinIdentityIds).toContain(f.twin.id);
        const detail = await getMember(tx, holder);
        expect.soft(detail.activityCount).toBe(hasOwn ? 1 : 0);
        for (const options of [
          { sort: 'last_seen' },
          { sort: 'most_active' },
          { sort: 'most_active', source: 'github' },
        ] as const) {
          const page = await listMembers(tx, { include: ['activity'], ...options });
          const row = page.members.find((member) => member.memberId === holder);
          expect.soft(row?.activityCount).toBe(hasOwn ? 1 : 0);
          expect.soft(row?.activity12w?.reduce((sum, n) => sum + n, 0)).toBe(hasOwn ? 1 : 0);
        }
        if (!hasOwn) {
          const first = await listMembers(tx, { sort: 'most_active', limit: 1 });
          expect.soft(first.members[0]?.memberId).toBe(f.bystander.memberId);
          // A filtered sort without the histogram takes the bounded lateral path.
          const scoped = await listMembers(tx, { sort: 'most_active', source: 'github', limit: 1 });
          expect.soft(scoped.members[0]?.memberId).toBe(f.bystander.memberId);
          if (first.nextCursor === undefined) throw new Error('Expected second member page');
          const second = await listMembers(tx, {
            sort: 'most_active',
            limit: 1,
            cursor: first.nextCursor,
            include: ['activity'],
          });
          expect(second.members).toHaveLength(1);
          expect(second.members[0]).toMatchObject({ memberId: holder, activityCount: 0 });
          expect(second.nextCursor).toBeUndefined();
        }
        const subjects = await renderSinkSubjects(tx, [holder, f.bystander.memberId]);
        expect(subjects.get(f.bystander.memberId)).toMatchObject({
          activity_90d: 1,
          first_seen: liveAt.toISOString(),
          last_seen: liveAt.toISOString(),
        });
        return subjects.get(holder);
      });
      const digest = await getDigest(
        {
          run: (read) => t.db.tenant(ws, read),
          connections: async () => [],
        },
        { period: '28d', sections: ['needs_you'] },
        new Date(now),
      );
      expect(digest.needs_you?.items.find((item) => item.kind === 'newcomers')).toMatchObject({
        count: hasOwn ? 2 : 1,
      });
      expect(result?.activity_90d).toBe(hasOwn ? 1 : 0);
      if (hasOwn)
        expect(result).toMatchObject({
          first_seen: liveAt.toISOString(),
          last_seen: liveAt.toISOString(),
        });
      else {
        expect(result).not.toHaveProperty('first_seen');
        expect(result).not.toHaveProperty('last_seen');
      }
    });
  },
);
