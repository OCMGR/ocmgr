import { schema } from '@ocmgr/db';
import { mcpEventEnvelope, mcpEventMatches } from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  deleteTag,
  mergeMembers,
  tagActivity,
  tagMember,
  tagMembers,
  untagMember,
} from '../src/index.js';
import { applyLabelAssertions } from '../src/labels.js';

describe.skipIf(databaseUrl() === null)('tag transition events', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  it('skips reserved connector labels with a reason count and keeps ordinary labels', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const result = await applyLabelAssertions(
        tx,
        [
          { kind: 'tag', key: ' TeAm ', externalId: 'person' },
          { kind: 'tag', key: 'champion', externalId: 'person' },
        ],
        new Map([['person', person.id]]),
      );
      expect(result).toMatchObject({ tags: 1, reservedTeamTags: 1 });
      const tags = await tx.select().from(schema.tags);
      expect(tags.map((tag) => tag.name)).toEqual(['champion']);
    });
  });
  it('records added/removed tag IDs across single, bulk, delete and activity paths, idempotently', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const tag = await tagMember(tx, { memberId: a.memberId, tag: 'champion' });
      await tagMember(tx, { memberId: a.memberId, tag: tag.tagId });
      await tagMembers(tx, { memberIds: [a.memberId, b.memberId], tag: tag.tagId });
      await untagMember(tx, { memberId: a.memberId, tag: tag.tagId });
      await untagMember(tx, { memberId: a.memberId, tag: tag.tagId });
      await deleteTag(tx, { tag: tag.tagId });
      const additions = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.tagged'));
      const removals = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.untagged'));
      expect(additions).toHaveLength(2);
      expect(removals).toHaveLength(2);
      for (const row of [...additions, ...removals]) {
        expect(row.payload.tag_id).toBe(tag.tagId);
        expect(row.payload.tag_name).toBe('champion');
        const envelope = await mcpEventEnvelope(
          tx,
          { ...row, occurredAt: new Date(row.occurredAt), redactedAt: null },
          'https://ocmgr.test',
        );
        expect(mcpEventMatches(row.topic, { tag_id: tag.tagId }, envelope.data)).toBe(true);
        expect(mcpEventMatches(row.topic, { tag_id: crypto.randomUUID() }, envelope.data)).toBe(
          false,
        );
      }
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: a.id,
          externalId: 'one',
          type: 'issue',
          occurredAt: new Date(),
          payload: { title: 'untrusted title' },
        })
        .returning();
      if (!event) throw new Error('missing activity');
      const assigned = await tagActivity(tx, { eventId: event.id, tag: 'follow-up' });
      await tagActivity(tx, { eventId: event.id, tag: 'follow-up' });
      const rows = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'activity.tagged'));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        activity_id: event.id,
        member_id: a.memberId,
        tag_id: assigned.tagId,
        tag_name: 'follow-up',
      });
      expect(JSON.stringify(rows)).not.toContain('untrusted title');
    });
  });
  it('emits only newly adopted tags on the merge survivor', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const shared = await tagMember(tx, { memberId: a.memberId, tag: 'Shared' });
      await tagMember(tx, { memberId: b.memberId, tag: shared.tagId });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: a.id,
        externalId: 'survivor-history',
        type: 'issue',
        occurredAt: new Date(),
        payload: {},
      });
      const adopted = await tagMember(tx, { memberId: b.memberId, tag: 'Champion' });
      const result = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person',
      });
      const events = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.tagged'));
      expect(events).toHaveLength(4);
      expect(
        events
          .filter((e) => e.payload.tag_id === adopted.tagId)
          .every((e) => e.payload.tag_name === 'Champion'),
      ).toBe(true);
      expect(
        events.filter(
          (e) => e.payload.member_id === result.memberId && e.payload.tag_id === adopted.tagId,
        ),
      ).toHaveLength(1);
      expect(
        events.filter(
          (e) => e.payload.member_id === result.memberId && e.payload.tag_id === shared.tagId,
        ),
      ).toHaveLength(1);
    });
  });
  it('records imported tag transitions once and keeps historical migrations silent', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const identities = new Map([['one', person.id]]);
      const label = { kind: 'tag' as const, externalId: 'one', key: 'Imported' };
      const labels = [label];
      await applyLabelAssertions(tx, labels, identities);
      await applyLabelAssertions(tx, labels, identities);
      await applyLabelAssertions(tx, [{ ...label, key: 'Historical' }], identities, {
        historical: true,
      });
      const events = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.tagged'));
      expect(events).toHaveLength(1);
      expect(events[0]?.payload.member_id).toBe(person.memberId);
      expect(events[0]?.payload.tag_name).toBe('Imported');
      expect(await tx.select().from(schema.memberTags)).toHaveLength(2);
    });
  });
});
