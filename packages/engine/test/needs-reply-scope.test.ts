import { schema, type TenantTx } from '@ocmgr/db';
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
import { tagActivity } from '../src/activity-tags.js';
import { listActivity, listBusyThreads } from '../src/query.js';
import { segmentPredicate } from '../src/segment-filter.js';

async function actor(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'slack' | 'github' | 'discord',
  externalId: string,
  memberId?: string,
) {
  const holder = memberId ?? (await tx.insert(schema.members).values({}).returning())[0]?.id;
  if (!holder) throw new Error('missing member');
  const [identity] = await tx
    .insert(schema.identities)
    .values({ connectionId, sourceKind, externalId, memberId: holder })
    .returning();
  if (!identity) throw new Error('missing identity');
  return identity;
}

describe.skipIf(databaseUrl() === null)('needs-reply source instance (1)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['slack', 'github'] as const)(
    'keeps one opening across two %s imports until a real reply arrives',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [one, two] = await tx
          .insert(schema.connections)
          .values(
            ['first', 'second'].map((name) => ({
              kind,
              name,
              config:
                kind === 'slack'
                  ? { connector: name === 'first' ? 'slack' : 'slack-export', teamId: 'T1' }
                  : { connector: 'github' },
            })),
          )
          .returning();
        if (!one || !two) throw new Error('missing connections');
        const author = await actor(tx, one.id, kind, 'author');
        const copy = await actor(tx, two.id, kind, 'author', author.memberId);
        const opening = {
          externalId: kind === 'slack' ? 'msg:C1:100' : 'issue:Acme/App#1',
          threadRef: kind === 'slack' ? 'slack:C1:100' : 'github:Acme/App#1',
          type: kind === 'slack' ? 'message' : 'issue',
          ref: 'support',
          occurredAt: new Date('2025-01-01'),
        };
        await tx.insert(schema.activityEvents).values(
          [author, copy].map((person) => ({
            ...opening,
            connectionId: person.connectionId,
            identityId: person.id,
          })),
        );
        const check = async (count: number) => {
          const feed = await listActivity(tx, { include: ['status'] });
          expect(feed.events.filter((e) => e.needsReply)).toHaveLength(count);
          expect((await listActivity(tx, { needsReply: true })).events).toHaveLength(count);
          expect((await listBusyThreads(tx)).threads.filter((e) => e.needsReply)).toHaveLength(
            count,
          );
          const filter = await segmentPredicate(tx, {
            filter: { field: 'activity.count', op: 'gte', value: 1, where: { needs_reply: true } },
          });
          const matching = await tx.execute(
            sql`select m.id from members m left join member_profiles p on p.member_id=m.id where ${filter}`,
          );
          expect(matching.rows).toHaveLength(count);
        };
        await check(1);
        if (kind === 'github') {
          await tx.insert(schema.activityEvents).values({
            ...opening,
            connectionId: author.connectionId,
            identityId: author.id,
            threadRef: opening.threadRef.toLowerCase(),
            externalId: opening.externalId.toLowerCase(),
            occurredAt: new Date('2025-01-01T00:00:01Z'),
          });
          await check(1);
          expect((await listBusyThreads(tx)).threads.map((t) => t.replies)).toEqual([0, 0]);
        }
        const responder = await actor(tx, two.id, kind, 'responder');
        await tx.insert(schema.activityEvents).values({
          ...opening,
          connectionId: two.id,
          identityId: responder.id,
          externalId: kind === 'slack' ? 'msg:C1:200' : 'comment:Acme/App:2',
          type: kind === 'slack' ? 'message' : 'comment',
          occurredAt: new Date('2025-01-02'),
        });
        await check(0);
      });
    },
  );

  it.each(['slack', 'discord'] as const)(
    'does not promote a %s reply with a missing parent',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, kind);
        const author = await actor(tx, connectionId, kind, 'author');
        const message = {
          connectionId,
          identityId: author.id,
          ref: 'support',
          type: 'message',
          occurredAt: new Date('2025-01-02'),
        };
        await tx.insert(schema.activityEvents).values([
          {
            ...message,
            ...(kind === 'slack'
              ? {
                  threadRef: 'slack:C1:100',
                  externalId: 'msg:C1:200',
                  payload: { thread_ts: '100' },
                }
              : {
                  threadRef: 'discord:thread:100',
                  externalId: 'message:200',
                  payload: { message_type: 19, reply_to_message_id: '100' },
                }),
          },
          {
            ...message,
            ...(kind === 'slack'
              ? { threadRef: 'slack:C1:300', externalId: 'msg:C1:300' }
              : {
                  threadRef: 'discord:thread:300',
                  externalId: 'message:300',
                  payload: { message_type: 0 },
                }),
          },
        ]);
        const feed = await listActivity(tx, { include: ['status'] });
        expect(feed.events).toHaveLength(2);
        expect(feed.events.filter((e) => e.needsReply).map((e) => e.threadRef)).toEqual([
          kind === 'slack' ? 'slack:C1:300' : 'discord:thread:300',
        ]);
      });
    },
  );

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
