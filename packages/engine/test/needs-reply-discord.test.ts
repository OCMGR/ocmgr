import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity, needsReplySql } from '../src/query.js';
import { createRoutingRule, sweepReplyRoutes } from '../src/routing.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { getWorkspaceSettings } from '../src/team.js';

async function person(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'discord' | 'bettermode' = 'discord',
) {
  const [member] = await tx.insert(schema.members).values({}).returning();
  if (!member) throw new Error('missing member');
  const [identity] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind,
      externalId: randomUUID(),
      memberId: member.id,
    })
    .returning();
  if (!identity) throw new Error('missing identity');
  return identity;
}

describe.skipIf(databaseUrl() === null)('Discord unanswered openings', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['metadata-first', 'starter-first', 'same-time'] as const)(
    'keeps one unanswered root and one routing delivery with %s',
    async (order) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'discord');
        const destination = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ createdAt: new Date('2020-01-01') })
          .where(eq(schema.connections.id, connection));
        const author = await person(tx, connection);
        const responder = await person(tx, connection);
        const threadRef = 'discord:thread:1566367458858901575';
        const start = Date.parse('2026-09-01T00:00:00Z');
        const now = new Date('2026-09-04T00:00:00Z');
        const opening = await tx
          .insert(schema.activityEvents)
          .values([
            {
              id: randomUUID(),
              connectionId: connection,
              identityId: author.id,
              externalId: 'thread:1566367458858901575',
              type: 'thread_created',
              threadRef,
              ref: 'https://discord.com/channels/g/t',
              occurredAt: new Date(start + (order === 'starter-first' ? 60000 : 0)),
            },
            {
              id: randomUUID(),
              connectionId: connection,
              identityId: author.id,
              externalId: 'message:1566367458858901575',
              type: 'message',
              threadRef,
              ref: 'https://discord.com/channels/g/t/t',
              occurredAt: new Date(start + (order === 'metadata-first' ? 60000 : 0)),
            },
          ])
          .returning();
        const root = [...opening].sort(
          (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id),
        )[0];
        if (!root) throw new Error('missing root');
        // Earlier membership and later reaction must neither become the root nor answer it.
        await tx.insert(schema.activityEvents).values([
          {
            connectionId: connection,
            identityId: responder.id,
            externalId: 'join',
            type: 'joined',
            threadRef,
            occurredAt: new Date(start - 60000),
          },
          {
            connectionId: connection,
            identityId: responder.id,
            externalId: 'reaction',
            type: 'reaction',
            threadRef,
            occurredAt: new Date(start + 120000),
          },
        ]);
        const settings = await getWorkspaceSettings(tx);
        const assertNeedsReply = async (expected: string[]) => {
          const feed = await listActivity(tx, { include: ['status'] });
          expect(feed.events.filter((e) => e.needsReply).map((e) => e.id)).toEqual(expected);
          expect((await listActivity(tx, { needsReply: true })).events.map((e) => e.id)).toEqual(
            expected,
          );
          const bounded = await needsReplySql(tx, settings, undefined, true, now);
          const rows = await tx.execute<{ id: string }>(
            sql`select a.id from activity_events a join identities i on i.id=a.identity_id where ${bounded}`,
          );
          expect(rows.rows.map((e) => e.id)).toEqual(expected);
          const filter = await segmentPredicate(tx, {
            filter: { field: 'activity.count', op: 'gte', value: 1, where: { needs_reply: true } },
          });
          const members = await tx.execute<{ id: string }>(
            sql`select m.id from members m left join member_profiles p on p.member_id=m.id where m.id=${author.memberId}::uuid and ${filter}`,
          );
          expect(members.rows.length).toBe(expected.length);
        };
        await assertNeedsReply([root.id]);
        const rule = await createRoutingRule(tx, {
          name: 'Discord unanswered acceptance',
          source: 'discord',
          destinationConnectionId: destination,
          destinationChannelId: 'C0SUPPORT',
          destinationChannelName: 'support',
          filter: { needs_reply: { after_hours: 24 } },
          now: new Date('2020-01-01'),
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['chat:write', 'im:write'],
            hasChatWrite: true,
            hasImWrite: true,
            joinChannels: false,
          }),
        });
        expect((await sweepReplyRoutes(tx, rule.id, { now })).created).toHaveLength(1);
        expect((await sweepReplyRoutes(tx, rule.id, { now })).created).toHaveLength(0);
        const deliveries = await tx.select().from(schema.deliveries);
        expect(deliveries.map((d) => d.activityId)).toEqual([root.id]);
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: responder.id,
          externalId: 'message:1566367458858901576',
          type: 'message',
          threadRef,
          ref: 'https://discord.com/channels/g/t/reply',
          occurredAt: new Date(start + 180000),
        });
        await assertNeedsReply([]);
        // Derived triage must not change the immutable imported history.
        expect((await listActivity(tx)).events).toHaveLength(5);
      });
    },
  );
  it('does not let passive events answer other sources or hide their root', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'bettermode');
      const author = await person(tx, connection, 'bettermode');
      const add = async (externalId: string, type: string, minute: number) =>
        (
          await tx
            .insert(schema.activityEvents)
            .values({
              connectionId: connection,
              identityId: author.id,
              externalId,
              type,
              threadRef: 'bettermode:post:1',
              ref: 'https://community.example/post/1',
              occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
            })
            .returning()
        )[0];
      await add('before', 'bettermode.reaction.added', 0);
      const root = await add('root', 'bettermode.post.published', 1);
      await add('after', 'bettermode.reaction.removed', 2);
      expect((await listActivity(tx, { needsReply: true })).events.map((e) => e.id)).toEqual([
        root?.id,
      ]);
      await add('reply', 'bettermode.reply.published', 3);
      expect((await listActivity(tx, { needsReply: true })).events).toHaveLength(0);
    });
  });
});
