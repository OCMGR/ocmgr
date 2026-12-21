/**
 * Member and segment cards while the graph changes underneath them.
 *
 * 1. A member-card send claims the cooldown, then (after credential and
 *    network waits) prepares the card in a second transaction. A split that
 *    commits in between can move the requested account to somebody else; the
 *    cooldown and the record must follow the person the card is about.
 * 2. A segment card stores the member it was made for. Relabelling must still
 *    find it after a second merge and after a split, through every id that
 *    resolves to the member now.
 */
import type { MessagePost, MessagePoster, MessagePostResult, MessageRef } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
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
import {
  destinationsForMember,
  membersWithRecentCards,
  mergeMembers,
  refreshDeliveriesForMember,
  sendMemberCard,
} from '../src/index.js';
import { splitMemberIdentity } from '../src/unmerge.js';

class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly updates: { ref: MessageRef; post: MessagePost }[] = [];
  async post(post: MessagePost): Promise<MessagePostResult> {
    this.posts.push(post);
    return { channelId: post.channelId, ts: `171000000.0000${this.posts.length}` };
  }
  async update(ref: MessageRef, post: MessagePost): Promise<void> {
    this.updates.push({ ref, post });
  }
}

async function splitAccount(tx: TenantTx, identityId: string): Promise<string> {
  await splitMemberIdentity(tx, identityId, {
    by: { type: 'user', id: 'reviewer' },
    allowPinned: true,
    reason: 'Different people after all',
  });
  return memberOf(tx, identityId);
}

async function name(tx: TenantTx, memberId: string, value: string): Promise<void> {
  await tx
    .insert(schema.memberProfiles)
    .values({ memberId, attrs: { name: value } })
    .onConflictDoUpdate({
      target: [schema.memberProfiles.workspaceId, schema.memberProfiles.memberId],
      set: { attrs: { name: value } },
    });
}

describe.skipIf(databaseUrl() === null)('member and segment cards across splits', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await t?.close();
  });

  it('charges the cooldown to whoever holds the account when a split lands mid-send', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, destination } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const destination = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      await name(tx, a.memberId, 'Ada');
      await name(tx, b.memberId, 'Bea');
      const merged = await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      expect(merged.memberId).toBe(b.memberId);
      return { a, b, destination };
    });
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const slack = new RecordedSlack();
    let split = '';
    const now = new Date();
    // The card is asked for by the absorbed id, from a page opened before the
    // merge. Its claim resolves to Bea; the split, on another connection,
    // commits while the send waits for its credential.
    const result = await sendMemberCard(
      { memberId: a.memberId, connectionId: destination, channelId: 'C0WINS' },
      {
        run,
        now: () => now,
        posterFor: async () => {
          split = await t.db.tenant(ws, async (tx) => {
            const member = await splitAccount(tx, a.id);
            await name(tx, member, 'Ada');
            return member;
          });
          return { poster: slack };
        },
      },
    );
    expect(split).not.toBe(b.memberId);
    expect(result).toMatchObject({ sent: true, memberId: split });
    expect(JSON.stringify(slack.posts[0])).toContain('Ada');
    await t.db.tenant(ws, async (tx) => {
      const claims = await tx
        .select({ memberId: schema.cardSends.memberId, at: schema.cardSends.lastSentAt })
        .from(schema.cardSends);
      // The minute belongs to Ada, whose card was posted; Bea's is given back.
      expect(claims.find((c) => c.memberId === split)?.at?.getTime()).toBe(now.getTime());
      expect(claims.find((c) => c.memberId === b.memberId)?.at ?? null).toBeNull();
      const [audit] = await tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'routing.card_sent'));
      expect(audit?.subjects).toMatchObject({ memberId: split });
    });
    // Bea was not carded, so her card goes out at once; Ada's waits.
    await expect(
      sendMemberCard(
        { memberId: b.memberId, connectionId: destination, channelId: 'C0WINS' },
        { run, now: () => now, posterFor: async () => ({ poster: slack }) },
      ),
    ).resolves.toMatchObject({ sent: true, memberId: b.memberId });
    await expect(
      sendMemberCard(
        { memberId: split, connectionId: destination, channelId: 'C0WINS' },
        { run, now: () => now, posterFor: async () => ({ poster: slack }) },
      ),
    ).rejects.toMatchObject({ retryAfterSeconds: 60 });
  });

  it('refuses the card when the account moved to somebody still in their cooldown', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, destination } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const destination = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      return { a, b, destination };
    });
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const slack = new RecordedSlack();
    const now = new Date();
    let split = '';
    await expect(
      sendMemberCard(
        { memberId: a.memberId, connectionId: destination, channelId: 'C0WINS' },
        {
          run,
          now: () => now,
          posterFor: async () => {
            split = await t.db.tenant(ws, async (tx) => {
              const member = await splitAccount(tx, a.id);
              // Somebody carded the split member a moment ago.
              await tx
                .insert(schema.cardSends)
                .values({ memberId: member, lastSentAt: new Date(now.getTime() - 10_000) });
              return member;
            });
            return { poster: slack };
          },
        },
      ),
    ).rejects.toMatchObject({ retryAfterSeconds: 50 });
    expect(slack.posts).toHaveLength(0);
    await t.db.tenant(ws, async (tx) => {
      // Nothing was posted, so Bea's claim was given back.
      const [bea] = await tx
        .select({ at: schema.cardSends.lastSentAt })
        .from(schema.cardSends)
        .where(eq(schema.cardSends.memberId, b.memberId));
      expect(bea?.at ?? null).toBeNull();
      const [ada] = await tx
        .select({ at: schema.cardSends.lastSentAt })
        .from(schema.cardSends)
        .where(eq(schema.cardSends.memberId, split));
      expect(ada?.at?.getTime()).toBe(now.getTime() - 10_000);
    });
  });

  /** One posted segment card about `memberId`, on its own rule and segment. */
  async function segmentCard(tx: TenantTx, connection: string, memberId: string, ts: string) {
    const [segment] = await tx
      .insert(schema.segments)
      .values({ name: `Champions ${ts}` })
      .returning();
    if (!segment) throw new Error('Missing segment');
    const [rule] = await tx
      .insert(schema.routingRules)
      .values({
        name: `Segment ${ts}`,
        segmentId: segment.id,
        eventTypes: ['segment.entered'],
        destinationConnectionId: connection,
        destinationChannelId: 'C0SEG',
        enabled: true,
      })
      .returning();
    if (!rule) throw new Error('Missing rule');
    const [delivery] = await tx
      .insert(schema.deliveries)
      .values({
        ruleId: rule.id,
        destinationConnectionId: connection,
        postedConnectionId: connection,
        channelId: 'C0SEG',
        eventId: crypto.randomUUID(),
        memberId,
        segmentId: segment.id,
        transition: 'entered',
        status: 'sent',
        slackTs: ts,
        postedAt: new Date(),
      })
      .returning();
    return delivery?.id as string;
  }

  async function relabel(ws: string, memberIds: string[], connection: string) {
    const slack = new RecordedSlack();
    const targets = await t.db.tenant(ws, (tx) => membersWithRecentCards(tx, memberIds));
    for (const target of targets) {
      expect(await t.db.tenant(ws, (tx) => destinationsForMember(tx, target))).toEqual([
        connection,
      ]);
      await refreshDeliveriesForMember(t.db, ws, target, {
        connectionId: connection,
        poster: slack,
      });
    }
    return { targets, slack };
  }

  it('relabels a segment card after a second merge', async () => {
    const ws = await seedWorkspace(t.system);
    const { b, c, connection } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const connection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      const c = await seedIdentity(tx, source, { activity: 4 });
      await segmentCard(tx, connection, a.memberId, '1.0001');
      // A into B, then B into C: the card names A, two hops from its holder.
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      const merged = await mergeMembers(tx, { memberId: b.memberId, otherMemberId: c.memberId });
      expect(merged.memberId).toBe(c.memberId);
      await name(tx, c.memberId, 'Cleo');
      return { b, c, connection };
    });
    // What the second merge reports: its survivor and its loser.
    const { targets, slack } = await relabel(ws, [c.memberId, b.memberId], connection);
    expect(targets).toEqual([c.memberId]);
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0]?.ref).toEqual({ channelId: 'C0SEG', ts: '1.0001' });
    expect(JSON.stringify(slack.updates[0]?.post)).toContain('Cleo');
  });

  it('relabels a segment card to whoever holds the account after a split', async () => {
    const ws = await seedWorkspace(t.system);
    const { split, b, connection } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const connection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      await segmentCard(tx, connection, a.memberId, '1.0002');
      await segmentCard(tx, connection, b.memberId, '1.0003');
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      const split = await splitAccount(tx, a.id);
      expect(split).not.toBe(b.memberId);
      await name(tx, split, 'Ada');
      await name(tx, b.memberId, 'Bea');
      return { split, b, connection };
    });
    // What a split reports: the members it changed.
    const { targets, slack } = await relabel(ws, [b.memberId, split], connection);
    expect(targets.sort()).toEqual([b.memberId, split].sort());
    const byTs = new Map(slack.updates.map((u) => [u.ref.ts, JSON.stringify(u.post)]));
    expect(byTs.size).toBe(2);
    expect(byTs.get('1.0002')).toContain('Ada');
    expect(byTs.get('1.0002')).not.toContain('Bea');
    expect(byTs.get('1.0003')).toContain('Bea');
  });
});
