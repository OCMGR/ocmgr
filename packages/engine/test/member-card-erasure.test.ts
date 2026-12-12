import type { MessagePost, MessagePoster } from '@ocmgr/core';
import { lockWorkspace, schema } from '@ocmgr/db';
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
import { classifyError, MemberErasedError } from '../src/errors.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { loadMemberCard, sendMemberCard } from '../src/routing/cards.js';
import { memberCardOf } from '../src/routing/member-card.js';

describe.skipIf(databaseUrl() === null)('member card erasure boundaries', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  function recorder() {
    const posts: MessagePost[] = [];
    const poster: MessagePoster = {
      async post(post) {
        posts.push(post);
        return { channelId: post.channelId, ts: '1.000001' };
      },
      async update() {},
      async openDirectMessage() {
        return 'DTEST';
      },
    };
    return { posts, poster };
  }

  it('refuses when erasure finishes after the claim but before subject loading', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'github');
      const destination = await seedConnection(tx, 'slack');
      const member = await seedIdentity(tx, source, { externalId: 'erase-before-load' });
      return { destination, member };
    });
    const { posts, poster } = recorder();
    let entered!: () => void;
    let resume!: () => void;
    const atPoster = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sending = sendMemberCard(
      { memberId: f.member.memberId, connectionId: f.destination, channelId: 'CTEST' },
      {
        run: (fn) => t.db.tenant(ws, fn),
        posterFor: async () => {
          entered();
          await release;
          return { poster };
        },
      },
    );
    await atPoster;
    try {
      await redactMember(t.db, ws, { memberId: f.member.memberId, reason: 'before subject load' });
    } finally {
      resume();
    }
    const refusal = await sending.catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MemberErasedError);
    expect(classifyError(refusal).code).toBe('CONFLICT');
    expect(posts).toEqual([]);
    await expect(t.db.tenant(ws, (tx) => loadMemberCard(tx, f.member.memberId))).rejects.toThrow(
      /erased/,
    );
    const [claim] = await t.db.tenant(ws, (tx) => tx.select().from(schema.cardSends));
    expect(claim?.lastSentAt).toBeNull();
  });

  it.each([false, true])(
    'omits erased twin facts while preserving live accounts (activity: %s)',
    async (activity) => {
      const ws = await seedWorkspace(t.system);
      const f = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx, 'github');
        const otherSource = await seedConnection(tx, 'github');
        const destination = await seedConnection(tx, 'slack');
        const original = await seedIdentity(tx, source, { externalId: 'private-erased-account' });
        const twin = await seedIdentity(tx, otherSource, { externalId: 'private-erased-account' });
        const [liveMember] = await tx.insert(schema.members).values({}).returning();
        if (!liveMember) throw new Error('missing live member');
        const [live] = await tx
          .insert(schema.identities)
          .values({
            memberId: liveMember.id,
            connectionId: destination,
            sourceKind: 'slack',
            externalId: 'remaining-live-account',
            firstSeen: new Date('2025-01-01Z'),
          })
          .returning();
        if (!live) throw new Error('missing live identity');
        await tx
          .update(schema.identities)
          .set({ firstSeen: new Date('2000-01-01Z') })
          .where(eq(schema.identities.id, twin.id));
        if (activity)
          await tx.insert(schema.activityEvents).values([
            {
              connectionId: otherSource,
              externalId: 'erased-newest',
              identityId: twin.id,
              type: 'issue_opened',
              occurredAt: new Date('2026-01-02Z'),
            },
            {
              connectionId: destination,
              externalId: 'live-older',
              identityId: live.id,
              type: 'message',
              occurredAt: new Date('2026-01-01Z'),
            },
          ]);
        const merged = await mergeMembers(tx, {
          memberId: twin.memberId,
          otherMemberId: live.memberId,
          reason: 'holder retains a separate live account',
        });
        return { original, twin, live, memberId: merged.memberId, destination };
      });
      const erased = await redactMember(t.db, ws, {
        memberId: f.original.memberId,
        reason: 'erase twin',
      });
      expect(erased.twins.map((row) => row.identityId)).toContain(f.twin.id);
      const { posts, poster } = recorder();
      const result = await sendMemberCard(
        { memberId: f.memberId, connectionId: f.destination, channelId: 'CTEST' },
        { run: (fn) => t.db.tenant(ws, fn), posterFor: async () => ({ poster }) },
      );
      expect(result.sent).toBe(true);
      if (!activity) expect(JSON.stringify(posts)).toContain('remaining-live-account');
      expect(JSON.stringify(posts)).not.toContain('private-erased-account');
      // This shared reader also constructs the person half of queued segment cards.
      const person = await t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        return memberCardOf(tx, f.memberId, undefined);
      });
      expect(person.identities.map((identity) => identity.handle)).toEqual([
        'remaining-live-account',
      ]);
      expect(person.firstSeen).toBe('2025-01-01T00:00:00.000Z');
      expect(person.moreIdentities).toBeUndefined();
      // Both pre-merge IDs resolve to the live holder, and neither selects the
      // erased account's newer event, earlier first-seen date or fallback source.
      for (const id of [f.twin.memberId, f.live.memberId]) {
        const subject = await t.db.tenant(ws, (tx) => loadMemberCard(tx, id));
        expect(subject.member.id).toBe(f.memberId);
        expect(subject.event).toMatchObject({
          source: 'slack',
          type: activity ? 'message' : 'join',
          occurredAt: activity ? '2026-01-01T00:00:00.000Z' : '2025-01-01T00:00:00.000Z',
        });
      }
    },
  );
});
