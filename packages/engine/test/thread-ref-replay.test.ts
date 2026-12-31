import type { ActivityEvent } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CircleConfig } from '../../connectors/circle/src/config.js';
import { content } from '../../connectors/circle/src/parse.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { tagActivity } from '../src/activity-tags.js';
import { ingest } from '../src/ingest.js';

describe.skipIf(databaseUrl() === null)('thread reference repair on replay', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('recognises legacy Discord join offsets without dropping distinct joins', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'discord');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const join = (at: string, account = '7'): ActivityEvent => ({
        source: 'discord',
        connectionId,
        ingestRunId,
        identityExternalId: account,
        externalId: `joined:${account}:${at}`,
        type: 'joined',
        occurredAt: at,
        payload: {},
      });
      const input = { connectionId, ingestRunId, fragments: [] };
      const legacy = join('2024-03-01T02:00:00.123450+05:30');
      expect((await ingest(tx, { ...input, activities: [legacy] })).activityEvents).toBe(1);
      const at = '2024-02-29T20:30:00.12345Z';
      // The first new join shares the legacy row's PostgreSQL microsecond.
      const fresh = [
        join('2024-02-29T20:30:00.1234501Z'),
        join(at, '8'),
        join('2024-02-29T20:30:00.123451Z'),
      ];
      const replay = await ingest(tx, {
        ...input,
        activities: [join(at), ...fresh],
      });
      expect(replay.activityEvents).toBe(fresh.length);
      expect(replay.activityEventsSkipped).toBe(1);
      const rows = await tx
        .select({ id: schema.activityEvents.externalId })
        .from(schema.activityEvents);
      expect(rows.map((r) => r.id).sort()).toEqual(
        [legacy, ...fresh].map((event) => event.externalId).sort(),
      );
    });
  });
  it('repairs missing derived refs without rewriting history, duplicating events, or crossing connections', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'discord');
      const other = await seedConnection(tx, 'discord');
      // Another server: a second connection to the same one would not store the message again.
      await tx
        .update(schema.connections)
        .set({ config: { guildId: '2' } })
        .where(eq(schema.connections.id, other));
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const event: ActivityEvent = {
        source: 'discord',
        connectionId,
        ingestRunId,
        identityExternalId: 'user',
        externalId: 'message:1',
        type: 'message',
        occurredAt: '2026-10-30T00:00:00Z',
        payload: { channel_id: '10' },
      };
      const input = { connectionId, ingestRunId, fragments: [], activities: [event] };
      expect((await ingest(tx, input)).activityEvents).toBe(1);
      const otherRun = await seedIngestRun(tx, other);
      await ingest(tx, {
        ...input,
        connectionId: other,
        ingestRunId: otherRun,
        activities: [{ ...event, connectionId: other, ingestRunId: otherRun }],
      });
      const before = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, connectionId));
      const replay = {
        ...input,
        activities: [
          { ...event, payload: { thread_ref: 'discord:thread:1', title: 'do not rewrite' } },
        ],
      };
      for (let n = 0; n < 2; n++) {
        const result = await ingest(tx, replay);
        expect(result.activityEvents).toBe(0);
        expect(result.activityEventsSkipped).toBe(1);
        expect(result.activityEventIds).toEqual([]);
      }
      const rows = await tx.select().from(schema.activityEvents);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.connectionId === connectionId)).toEqual({
        ...before[0],
        threadRef: 'discord:thread:1',
      });
      expect(rows.find((r) => r.connectionId === other)?.threadRef).toBeNull();
      await ingest(tx, { ...input, activities: [{ ...event, payload: { thread_ref: 'wrong' } }] });
      expect(
        (
          await tx
            .select()
            .from(schema.activityEvents)
            .where(eq(schema.activityEvents.connectionId, connectionId))
        )[0]?.threadRef,
      ).toBe('discord:thread:1');
    });
  });
  it('groups real Circle Admin v2 posts and nested comments through ingestion and tags only their connection', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'circle');
      const second = await seedConnection(tx, 'circle');
      for (const connectionId of [first, second]) {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const at = '2026-10-31T12:00:00Z';
        const ctx = {
          connectionId,
          ingestRunId,
          credentials: {},
          now: () => at,
          config: CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 }),
        };
        const post = content(
          ctx,
          {
            id: 5,
            community_id: 123,
            user_id: 30,
            space_id: 4,
            status: 'published',
            published_at: at,
          },
          'posts',
        );
        const comment = (id: number, parent?: number) =>
          content(
            ctx,
            {
              id,
              community_id: 123,
              user: { id: 30 },
              post: { id: 5 },
              space: { id: 4 },
              author_type: 'CommunityMember',
              created_at: '2026-10-31T12:01:00Z',
              ...(parent ? { parent_comment_id: parent } : {}),
            },
            'comments',
          );
        const activities = [post, comment(7), comment(8, 7)].flatMap((p) => p?.activities ?? []);
        expect(activities.map((a) => a.externalId)).toEqual([
          '123:post_created:5',
          '123:comment_created:7',
          '123:comment_created:8',
        ]);
        const input = { connectionId, ingestRunId, fragments: [], activities };
        expect((await ingest(tx, input)).activityEvents).toBe(3);
        expect((await ingest(tx, input)).activityEvents).toBe(0);
      }
      const rows = await tx.select().from(schema.activityEvents);
      expect(rows).toHaveLength(6);
      expect(rows.every((r) => r.threadRef === 'circle:post:5')).toBe(true);
      const root = rows.find((r) => r.connectionId === second && r.type === 'post_created');
      const reply = rows.find((r) => r.connectionId === second && r.externalId.endsWith(':8'));
      if (!root || !reply) throw new Error('Missing Circle fixture');
      expect((await tagActivity(tx, { eventId: reply.id, tag: 'feedback' })).eventId).toBe(root.id);
    });
  });
  it.each([
    { name: 'legacy root', repaired: true },
    { name: 'custom tone reference', repaired: true, tone: 'custom:thread' },
    { name: 'incoming explicit thread', incoming: { thread_ref: 'circle:post:5' } },
    { name: 'incoming generic thread', incoming: { thread: 'post:5' } },
    { name: 'incoming post ID', incoming: { postId: '5' } },
    { name: 'stored explicit thread', stored: { thread_ref: 'circle:post:eated:5' } },
    { name: 'stored generic thread', stored: { thread: 'post:eated:5' } },
    { name: 'stored post ID', stored: { postId: 'eated:5' } },
    { name: 'different old reference', old: 'circle:post:other' },
    { name: 'different source', source: 'generic' as const },
    { name: 'different connection kind', kind: 'generic' as const },
    { name: 'different stored type', type: 'comment_created' },
    { name: 'different identity', identity: 'other' },
  ])('repairs only the exact known Circle derivation: $name', async (scenario) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, scenario.kind ?? 'circle');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const base: ActivityEvent = {
        source: scenario.source ?? 'circle',
        connectionId,
        ingestRunId,
        identityExternalId: '123:user:30',
        externalId: '123:post_created:5',
        type: scenario.type ?? 'post_created',
        occurredAt: '2026-10-31T12:00:00Z',
        payload: scenario.stored ?? {},
      };
      const input = { connectionId, ingestRunId, fragments: [], activities: [base] };
      await ingest(tx, input);
      const old = scenario.old ?? 'circle:post:ted:5';
      await tx.update(schema.activityEvents).set({ threadRef: old });
      const [before] = await tx.select().from(schema.activityEvents);
      if (!before) throw new Error('Missing legacy Circle fixture');
      await tx.insert(schema.activityTone).values({
        activityEventId: before.id,
        threadRef: scenario.tone ?? old,
        label: 'neutral',
        probability: 1,
        confidence: 1,
        provider: 'fake',
        model: 'test',
        requestedModel: 'test',
        textHash: 'test',
      });
      const replay = {
        ...input,
        activities: [
          {
            ...base,
            type: 'post_created',
            identityExternalId: scenario.identity ?? base.identityExternalId,
            payload: scenario.incoming ?? {},
          },
        ],
      };
      for (let n = 0; n < 2; n++) {
        const result = await ingest(tx, replay);
        expect(result.activityEvents).toBe(0);
        expect(result.activityEventsSkipped).toBe(1);
        expect(result.activityEventIds).toEqual([]);
      }
      const expected = scenario.repaired ? 'circle:post:5' : old;
      expect(await tx.select().from(schema.activityEvents)).toEqual([
        { ...before, threadRef: expected },
      ]);
      expect((await tx.select().from(schema.activityTone))[0]?.threadRef).toBe(
        scenario.tone ?? expected,
      );
    });
  });
  it.each([
    ['discord', 'thread_created', 'thread:1', 'message', 'message:2', 'discord:thread:1'],
    ['discord', 'message', 'message:1', 'message', 'message:2', 'discord:thread:1'],
    [
      'circle',
      'post_created',
      'post_created:1',
      'comment_created',
      'comment_created:2',
      'circle:post:1',
    ],
    [
      'circle',
      'post_created',
      '123:post_created:1',
      'comment_created',
      '123:comment_created:2',
      'circle:post:1',
    ],
    [
      'bettermode',
      'bettermode.post.published',
      'root-hash',
      'bettermode.reply.published',
      'reply-hash',
      'bettermode:post:1',
    ],
  ] as const)(
    'tags %s replies at their actual root',
    async (source, rootType, rootId, replyType, replyId, thread) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const base = {
          source,
          connectionId,
          ingestRunId,
          identityExternalId: 'user',
          occurredAt: '2026-10-30T00:00:00Z',
          payload: { thread_ref: thread },
        };
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [],
          activities: [
            { ...base, type: rootType, externalId: rootId },
            { ...base, type: replyType, externalId: replyId, occurredAt: '2026-10-30T00:01:00Z' },
          ],
        });
        expect(result.activityEvents).toBe(2);
        const rows = await tx.select().from(schema.activityEvents);
        const root = rows.find((r) => r.externalId === rootId);
        const reply = rows.find((r) => r.externalId === replyId);
        if (!root || !reply) throw new Error('Missing test activity');
        expect((await tagActivity(tx, { eventId: reply.id, tag: 'feedback' })).eventId).toBe(
          root.id,
        );
      });
    },
  );
});
