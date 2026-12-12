import { parseEvent } from '@ocmgr/connector-discourse';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getInbound, processInbound, recordInbound, replayInbound } from '../src/inbound.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('Discourse likes of an erased author', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('clears the author reference and the like transport family, keeping the liker', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'discourse');
      const a = await seedIdentity(tx, c, { externalId: '42' });
      const b = await seedIdentity(tx, c, { externalId: '43' });
      const run = await seedIngestRun(tx, c);
      const receipt = await recordInbound(tx, {
        connectionId: c,
        verified: true,
        raw: Buffer.from(
          JSON.stringify({ post: { user_id: 42, name: 'Ada', cooked: 'private words' } }),
        ),
      });
      await tx
        .update(schema.inboundEvents)
        .set({ ingestRunId: run, status: 'processed' })
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id));
      const replay = await replayInbound(tx, receipt.inbound_event_id);
      const [like] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: c,
          identityId: b.id,
          ingestRunId: run,
          externalId: 'like:10:43',
          type: 'like',
          occurredAt: new Date(),
          payload: { post_id: 10, topic_id: 9, liked_user_id: 42 },
        })
        .returning();
      return { a, b, like: like?.id ?? '', receipt, replay };
    });
    await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'erasure' });
    await t.db.tenant(ws, async (tx) => {
      const [like] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, f.like));
      expect(like?.identityId).toBe(f.b.id);
      expect(like?.payload).toEqual({ post_id: 10, topic_id: 9 });
      for (const receipt of [f.receipt, f.replay])
        expect((await getInbound(tx, receipt.inbound_event_id)).redacted).toBe(true);
    });
  });
  it('erases independent deduplicated deliveries and their replays with scoped author attribution', async () => {
    const ws = await seedWorkspace(t.system);
    const baseUrl = 'https://forum.example.test';
    const f = await t.db.tenant(ws, async (tx) => {
      const authorConnection = await seedConnection(tx, 'discourse');
      const deliveryConnection = await seedConnection(tx, 'discourse');
      const otherForum = await seedConnection(tx, 'discourse');
      for (const id of [authorConnection, deliveryConnection, otherForum]) {
        await tx
          .update(schema.connections)
          .set({
            status: 'active',
            config: { baseUrl: id === otherForum ? 'https://other.example.test' : baseUrl },
          })
          .where(eq(schema.connections.id, id));
      }
      const a = await seedIdentity(tx, authorConnection, { externalId: '42' });
      const otherAuthor = await seedIdentity(tx, otherForum, { externalId: '42' });
      const b = await seedIdentity(tx, deliveryConnection, { externalId: '43' });
      return { a, b, deliveryConnection, otherAuthor, otherForum };
    });
    const receipts = [];
    for (const [connectionId, providerEventId] of [
      [f.deliveryConnection, 'first-like'],
      [f.deliveryConnection, 're-like'],
      [f.otherForum, 'unrelated-like'],
    ] as const) {
      const raw = Buffer.from(
        JSON.stringify({
          like: {
            post: {
              id: 10,
              user_id: 42,
              topic_id: 9,
              post_number: 1,
              name: 'Absent Author',
              cooked: 'private author words',
            },
            user: { id: 43 },
            created_at: '2026-10-08T00:00:00Z',
          },
        }),
      );
      const receipt = await t.db.tenant(ws, (tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId,
          verified: true,
          raw,
          headers: { 'x-discourse-event': 'post_liked' },
        }),
      );
      const effects = await processInbound(
        t.db,
        ws,
        receipt.inbound_event_id,
        async ({ row, runId }) => ({
          page: parseEvent(
            {
              method: 'POST',
              url: baseUrl,
              headers: row.headers,
              rawBody: raw.toString(),
            },
            {
              connectionId,
              ingestRunId: runId,
              now: () => row.observedAt.toISOString(),
            },
            { baseUrl, storeText: false, includeStaged: false, includeSuspended: false },
          ),
        }),
      );
      expect(effects?.activityIds).toHaveLength(providerEventId === 're-like' ? 0 : 1);
      receipts.push(receipt);
    }
    const [first, second, unrelated] = receipts;
    if (!first || !second || !unrelated) throw new Error('missing receipts');
    const replay = await t.db.tenant(ws, (tx) => replayInbound(tx, second.inbound_event_id));
    await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'erasure' });
    await t.db.tenant(ws, async (tx) => {
      const redacted = [];
      for (const receipt of [first, second, replay])
        redacted.push((await getInbound(tx, receipt.inbound_event_id)).redacted);
      expect(redacted).toEqual([true, true, true]);
      expect((await getInbound(tx, unrelated.inbound_event_id)).redacted).toBe(false);
      const [like] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, f.deliveryConnection));
      expect(like?.identityId).toBe(f.b.id);
      expect(like?.payload).toEqual({ post_id: 10, topic_id: 9 });
      const [receipt] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, second.inbound_event_id));
      expect(receipt?.effects?.touchedIdentityIds).toContain(f.a.id);
      expect(receipt?.effects?.touchedIdentityIds).not.toContain(f.otherAuthor.id);
    });
  });
});
