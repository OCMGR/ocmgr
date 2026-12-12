import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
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
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';

const views = [
  'activity',
  'daily_activity',
  'member_months',
  'contribution_days',
  'thread_firsts',
] as const;
const stamps: Record<(typeof views)[number], string> = {
  activity: 'occurred_at',
  daily_activity: 'day',
  member_months: 'active_month',
  contribution_days: 'day',
  thread_firsts: 'first_at',
};
describe.skipIf(databaseUrl() === null)('analytics excludes erased twins on live holders', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it.each(views)('%s excludes erased facts before and after rollup refresh', async (view) => {
    const ws = await seedWorkspace(t.system);
    const otherWs = await seedWorkspace(t.system);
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
          externalId: 'erased-activity',
          threadRef: 'thread-erased-activity',
          type: 'issue',
          occurredAt: new Date('2026-01-10T12:00:00Z'),
          payload: { title: 'Private erased title' },
        },
        {
          connectionId: second,
          identityId: live.id,
          externalId: 'live-activity',
          threadRef: 'thread-live-activity',
          type: 'issue',
          occurredAt: new Date('2026-02-10T12:00:00Z'),
        },
        {
          connectionId: second,
          identityId: bystander.id,
          externalId: 'bystander-activity',
          threadRef: 'thread-bystander-activity',
          type: 'issue',
          occurredAt: new Date('2026-03-10T12:00:00Z'),
        },
      ]);
      await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: live.memberId,
        reason: 'Mixed holder for the erasure boundary',
      });
      return { original, twin, live, bystander, holder: await memberOf(tx, live.id) };
    });
    // Old enough for the rollups that leave the last ten minutes' ingest live.
    await t.superuser.query(
      "update activity_events set created_at = created_at - interval '1 hour' where workspace_id = $1",
      [ws],
    );
    await t.db.tenant(ws, refreshAnalytics);
    const query = `select member_id, ${stamps[view]}::text as stamp from analytics.${view} order by stamp`;
    expect((await runQuery(t.db, ws, { sql: query })).rows).toHaveLength(3);
    await redactMember(t.db, ws, {
      memberId: f.original.memberId,
      reason: 'Erase the account and its copy on the live holder',
    });
    for (const refreshed of [false, true]) {
      if (refreshed) await t.db.tenant(ws, refreshAnalytics);
      const result = await runQuery(t.db, ws, { sql: query });
      expect(result.rows.map((row) => row.member_id)).toEqual([f.holder, f.bystander.memberId]);
      expect(result.rows.map((row) => String(row.stamp).slice(0, 7))).toEqual([
        '2026-02',
        '2026-03',
      ]);
      expect((await runQuery(t.db, otherWs, { sql: query })).rows).toEqual([]);
    }
    // Erasure keeps the event rows as structural tombstones; the view owns exclusion.
    const retained = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select count(*)::int as n from activity_events`),
    );
    expect(retained.rows[0]?.n).toBe(3);
  });

  it('excludes erased thread roots while retaining live and unknown authors', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const original = await seedIdentity(tx, first, { externalId: '100' });
      const twin = await seedIdentity(tx, second, { externalId: '100' });
      const live = await seedIdentity(tx, second, { externalId: '200' });
      await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: live.memberId,
        reason: 'Mixed thread author holder',
      });
      await tx.insert(schema.threadFacts).values([
        {
          connectionId: second,
          threadRef: 'erased',
          title: 'Erased title',
          origin: 'site',
          source: 'tightknit',
          postedAt: new Date('2026-01-10'),
          rootIdentityId: twin.id,
        },
        {
          connectionId: second,
          threadRef: 'erased-external-root',
          title: 'Erased author known only by external id',
          origin: 'site',
          source: 'tightknit',
          postedAt: new Date('2026-01-11'),
          rootExternalId: '100',
        },
        {
          connectionId: second,
          threadRef: 'live',
          title: 'Live title',
          origin: 'site',
          source: 'tightknit',
          postedAt: new Date('2026-02-10'),
          rootIdentityId: live.id,
        },
        {
          connectionId: second,
          threadRef: 'unknown',
          title: 'Unknown author',
          origin: 'site',
          source: 'tightknit',
          postedAt: new Date('2026-03-10'),
        },
      ]);
      return { original };
    });
    const query = 'select title from analytics.threads order by posted_at';
    expect((await runQuery(t.db, ws, { sql: query })).rows).toHaveLength(4);
    await redactMember(t.db, ws, {
      memberId: f.original.memberId,
      reason: 'Erase the thread author everywhere',
    });
    expect((await runQuery(t.db, ws, { sql: query })).rows).toEqual([
      { title: 'Live title' },
      { title: 'Unknown author' },
    ]);
  });
});
