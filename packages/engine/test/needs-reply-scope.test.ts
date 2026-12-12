import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { tagActivity } from '../src/activity-tags.js';
import { listActivity, listBusyThreads } from '../src/query.js';
import { segmentPredicate } from '../src/segment-filter.js';

describe.skipIf(databaseUrl() === null)('needs-reply source instance (1)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([
    [
      'globally unique GitHub thread across connections',
      'github',
      { connector: 'github' },
      { connector: 'github' },
      false,
    ],
    [
      'globally unique Discord thread across connections',
      'discord',
      { connector: 'discord', guildId: '1' },
      { connector: 'discord', guildId: '2' },
      false,
    ],
    [
      'same Discord server',
      'discord',
      { connector: 'discord', guildId: '1' },
      { connector: 'discord', guildId: '1' },
      false,
    ],
    [
      'different forums',
      'discourse',
      { connector: 'discourse', baseUrl: 'https://a.example' },
      { connector: 'discourse', baseUrl: 'https://b.example' },
      true,
    ],
    [
      'same forum',
      'discourse',
      { connector: 'discourse', baseUrl: 'https://a.example' },
      { connector: 'discourse', baseUrl: 'http://www.a.example/' },
      false,
    ],
    [
      'Slack export and API on one team',
      'slack',
      { connector: 'slack-export', teamId: 'T1' },
      { connector: 'slack', teamId: 'T1' },
      false,
    ],
    [
      'different Slack teams',
      'slack',
      { connector: 'slack-export', teamId: 'T1' },
      { connector: 'slack', teamId: 'T2' },
      true,
    ],
    [
      'Slack without a pinned team',
      'slack',
      { connector: 'slack-export' },
      { connector: 'slack' },
      true,
    ],
  ] as const)('%s', async (_label, kind, first, second, needsReply) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connections = await tx
        .insert(schema.connections)
        .values([
          { kind, name: 'first', config: first },
          { kind, name: 'second', config: second },
        ])
        .returning();
      if (!connections[0] || !connections[1]) throw new Error('missing connections');
      const a = await seedIdentity(tx, connections[0].id);
      const b = await seedIdentity(tx, connections[1].id);
      const now = Date.now();
      const [root] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: a.connectionId,
          identityId: a.id,
          externalId: 'root',
          type: 'message',
          threadRef: 'topic:42',
          ref: '#support',
          occurredAt: new Date(now - 48 * 3600000),
        })
        .returning();
      if (!root) throw new Error('missing root');
      await tx.insert(schema.activityEvents).values({
        connectionId: b.connectionId,
        identityId: b.id,
        externalId: 'reply',
        type: 'message',
        threadRef: 'topic:42',
        ref: '#support',
        occurredAt: new Date(now - 30 * 3600000),
      });
      const filter = await segmentPredicate(tx, {
        filter: {
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { needs_reply: true },
        },
      });
      const rows = await tx.execute<{ id: string }>(sql`
        select m.id from members m left join member_profiles p on p.member_id=m.id
        where m.id=${a.memberId}::uuid and ${filter}
      `);
      expect(rows.rows.length > 0).toBe(needsReply);
      const feed = await listActivity(tx, { ids: [root.id], include: ['status'] });
      expect(feed.events[0]?.needsReply).toBe(needsReply);
      const busy = await listBusyThreads(tx, { memberId: a.memberId });
      expect(busy.threads).toMatchObject([
        { connectionId: a.connectionId, threadRef: root.threadRef, needsReply },
      ]);
      const filtered = await listActivity(tx, { ids: [root.id], needsReply: true });
      expect(filtered.events.length > 0).toBe(needsReply);
      // The later forum root is also independent of the earlier one.
      if (needsReply) {
        const other = await listActivity(tx, { memberId: b.memberId, include: ['status'] });
        expect(other.events[0]?.needsReply).toBe(true);
        expect((await listBusyThreads(tx, { memberId: b.memberId })).threads).toMatchObject([
          { connectionId: b.connectionId, needsReply: true },
        ]);
        await tagActivity(tx, { eventId: root.id, tag: 'Handled' });
        expect((await listActivity(tx, { ids: [root.id], needsReply: true })).events).toEqual([]);
        expect(
          (await listActivity(tx, { ids: [root.id], include: ['status'] })).events[0]?.needsReply,
        ).toBe(false);
        expect((await listBusyThreads(tx, { memberId: a.memberId })).threads).toMatchObject([
          { connectionId: a.connectionId, needsReply: false },
        ]);
        expect(
          (await listBusyThreads(tx, { memberId: a.memberId, needsReply: true })).threads,
        ).toEqual([]);
        await tagActivity(tx, { eventId: root.id, tag: 'handled', remove: true });
        expect((await listActivity(tx, { ids: [root.id], needsReply: true })).events).toHaveLength(
          1,
        );
      }
    });
  });
});
