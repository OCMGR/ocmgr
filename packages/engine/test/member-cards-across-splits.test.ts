/**
 * Member and segment cards while the graph changes underneath them.
 *
 * 1. A member-card send claims the cooldown, then (after credential and
 *    network waits) prepares the card in a second transaction. A split that
 *    commits in between can move the requested account to somebody else; the
 *    cooldown and the record must follow the person the card is about.
 * 2. A segment card keeps the id it was made for. Only that id's job should
 *    edit it, even when the card now shows somebody else's name.
 * 3. A merge that commits while Slack is answering, or while it is down, must
 *    not leave a card naming the person it was about before.
 */
import {
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type MessagePostResult,
  type MessageRef,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import {
  destinationsForMember,
  membersWithRecentCards,
  mergeMembers,
  refreshDeliveriesForMember,
  sendMemberCard,
} from '../src/index.js';
import { ChannelPacer } from '../src/routing.js';
import { routingJobs } from '../src/routing-jobs.js';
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

  async function mergedPair() {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const destination = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      await name(tx, a.memberId, 'Ada');
      await name(tx, b.memberId, 'Bea');
      const merged = await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      expect(merged.memberId).toBe(b.memberId);
      return { ws, a, b, destination };
    });
  }

  it('starts the split member’s minute at preparation even after a 65 second wait', async () => {
    const { ws, a, b, destination } = await mergedPair();
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const slack = new RecordedSlack();
    let split = '';
    let now = new Date();
    // The card is asked for by the absorbed id, from a page opened before the
    // merge. Its claim resolves to Bea; the split, on another connection,
    // commits while the send waits for its credential.
    const result = await sendMemberCard(
      { memberId: a.memberId, connectionId: destination, channelId: 'C0WINS' },
      {
        run,
        now: () => now,
        posterFor: async () => {
          now = new Date(now.getTime() + 65_000);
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
    // Ada's next card must wait even though the original claim has expired.
    now = new Date(now.getTime() + 1_000);
    await expect(
      sendMemberCard(
        { memberId: split, connectionId: destination, channelId: 'C0WINS' },
        { run, now: () => now, posterFor: async () => ({ poster: slack }) },
      ),
    ).rejects.toMatchObject({ retryAfterSeconds: 59 });
    expect(slack.posts).toHaveLength(1);
    await expect(
      sendMemberCard(
        { memberId: b.memberId, connectionId: destination, channelId: 'C0WINS' },
        { run, now: () => now, posterFor: async () => ({ poster: slack }) },
      ),
    ).resolves.toMatchObject({ sent: true, memberId: b.memberId });
  });

  it('restores both previous send times when the prepare commit acknowledgement is lost', async () => {
    const { ws, a, b, destination } = await mergedPair();
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const slack = new RecordedSlack();
    const input = { memberId: a.memberId, connectionId: destination, channelId: 'C0WINS' };
    const now = new Date();
    const beforeBea = new Date(now.getTime() - 120_000);
    const beforeAda = new Date(now.getTime() - 90_000);
    await run((tx) =>
      tx.insert(schema.cardSends).values({ memberId: b.memberId, lastSentAt: beforeBea }),
    );
    let split = '';
    let lost = false;
    const result = await sendMemberCard(input, {
      now: () => now,
      posterFor: async () => {
        split = await run(async (tx) => {
          const member = await splitAccount(tx, a.id);
          await tx.insert(schema.cardSends).values({ memberId: member, lastSentAt: beforeAda });
          return member;
        });
        return { poster: slack };
      },
      run: async (fn) => {
        const value = await run(fn);
        // The first transaction after the split prepares the card and moves the claim.
        if (split && !lost) {
          lost = true;
          throw new Error('commit acknowledgement lost');
        }
        return value;
      },
    });
    expect(lost).toBe(true);
    expect(result.sent).toBe(false);
    expect(slack.posts).toHaveLength(0);
    const claims = await run((tx) =>
      tx
        .select({ id: schema.cardSends.memberId, at: schema.cardSends.lastSentAt })
        .from(schema.cardSends),
    );
    expect(claims.find((c) => c.id === b.memberId)?.at).toEqual(beforeBea);
    expect(claims.find((c) => c.id === split)?.at).toEqual(beforeAda);
    await expect(
      sendMemberCard(input, { run, now: () => now, posterFor: async () => ({ poster: slack }) }),
    ).resolves.toMatchObject({ sent: true, memberId: split });
    expect(slack.posts).toHaveLength(1);
  });

  it('refuses the card when the account moved to somebody still in their cooldown', async () => {
    const { ws, a, b, destination } = await mergedPair();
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

  async function segmentCards(
    tx: TenantTx,
    connection: string,
    memberId: string,
    timestamps: string[],
    postedAt = new Date(),
  ) {
    const [segment] = await tx
      .insert(schema.segments)
      .values({ name: `Champions ${memberId} ${connection}` })
      .returning();
    if (!segment) throw new Error('Missing segment');
    const [rule] = await tx
      .insert(schema.routingRules)
      .values({
        name: `Segment ${memberId} ${connection}`,
        segmentId: segment.id,
        eventTypes: ['segment.entered'],
        destinationConnectionId: connection,
        destinationChannelId: 'C0SEG',
        enabled: true,
      })
      .returning();
    if (!rule) throw new Error('Missing rule');
    await tx.insert(schema.deliveries).values(
      timestamps.map((slackTs) => ({
        ruleId: rule.id,
        destinationConnectionId: connection,
        postedConnectionId: connection,
        channelId: 'C0SEG',
        eventId: crypto.randomUUID(),
        memberId,
        segmentId: segment.id,
        transition: 'entered',
        status: 'sent' as const,
        slackTs,
        postedAt,
      })),
    );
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

  it.each([1, 50])(
    'edits every message once when the absorbed member has %i newer cards',
    async (count) => {
      const ws = await seedWorkspace(t.system);
      const newer = Array.from({ length: count }, (_, i) => `2.${i + 1}`);
      const { a, b, connection } = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx);
        const connection = await seedConnection(tx, 'slack');
        const a = await seedIdentity(tx, source);
        const b = await seedIdentity(tx, source, { activity: 2 });
        // Bea's card would fall outside a single limit of fifty for both ids.
        await segmentCards(tx, connection, b.memberId, ['1.0001'], new Date(Date.now() - 60_000));
        await segmentCards(tx, connection, a.memberId, newer);
        const merged = await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
        expect(merged.memberId).toBe(b.memberId);
        await name(tx, b.memberId, 'Bea');
        return { a, b, connection };
      });
      const { targets, slack } = await relabel(ws, [b.memberId, a.memberId], connection);
      expect(targets.sort()).toEqual([a.memberId, b.memberId].sort());
      expect(slack.updates.map(({ ref }) => ref.ts).sort()).toEqual(['1.0001', ...newer].sort());
      for (const { post } of slack.updates) expect(JSON.stringify(post)).toContain('Bea');
    },
  );

  it('ignores a stale card owner when two other members merge', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const connection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      const c = await seedIdentity(tx, source);
      const d = await seedIdentity(tx, source, { activity: 2 });
      await segmentCards(tx, connection, a.memberId, ['1.0001']);
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      await mergeMembers(tx, { memberId: c.memberId, otherMemberId: d.memberId });
      expect(await membersWithRecentCards(tx, [d.memberId, c.memberId])).toEqual([]);
    });
  });

  it('relabels a segment card after a second merge', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, c, connection } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const connection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      const c = await seedIdentity(tx, source, { activity: 4 });
      await segmentCards(tx, connection, a.memberId, ['1.0001']);
      // A into B, then B into C: the card names A, two hops from its holder.
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      const merged = await mergeMembers(tx, { memberId: b.memberId, otherMemberId: c.memberId });
      expect(merged.memberId).toBe(c.memberId);
      await name(tx, c.memberId, 'Cleo');
      return { a, b, c, connection };
    });
    // What the second merge reports: its survivor and its loser.
    const { targets, slack } = await relabel(ws, [c.memberId, b.memberId], connection);
    expect(targets).toEqual([a.memberId]);
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0]?.ref).toEqual({ channelId: 'C0SEG', ts: '1.0001' });
    expect(JSON.stringify(slack.updates[0]?.post)).toContain('Cleo');
  });

  it('relabels a segment card to whoever holds the account after a split', async () => {
    const ws = await seedWorkspace(t.system);
    const { split, a, b, connection } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const connection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, source);
      const b = await seedIdentity(tx, source, { activity: 2 });
      await segmentCards(tx, connection, a.memberId, ['1.0002']);
      await segmentCards(tx, connection, b.memberId, ['1.0003']);
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      const split = await splitAccount(tx, a.id);
      expect(split).not.toBe(b.memberId);
      await name(tx, split, 'Ada');
      await name(tx, b.memberId, 'Bea');
      return { split, a, b, connection };
    });
    // What a split reports: the members it changed.
    const { targets, slack } = await relabel(ws, [b.memberId, split], connection);
    expect(targets.sort()).toEqual([b.memberId, a.memberId].sort());
    expect(slack.updates).toHaveLength(2);
    const byTs = new Map(slack.updates.map((u) => [u.ref.ts, JSON.stringify(u.post)]));
    expect(byTs.size).toBe(2);
    expect(byTs.get('1.0002')).toContain('Ada');
    expect(byTs.get('1.0002')).not.toContain('Bea');
    expect(byTs.get('1.0003')).toContain('Bea');
  });

  it('finds the split account with or without an anchor even though the redirect still names Bea', async () => {
    const { ws, a, b, destination } = await mergedPair();
    await t.db.tenant(ws, async (tx) => {
      await segmentCards(tx, destination, a.memberId, ['1.0001']);
      const split = await splitAccount(tx, a.id);
      expect(split).not.toBe(b.memberId);
      expect(await membersWithRecentCards(tx, [b.memberId])).toEqual([]);
      expect(await membersWithRecentCards(tx, [split])).toEqual([a.memberId]);
      // Legacy tombstones need the merge history to recover the same account.
      await tx
        .update(schema.members)
        .set({ anchorIdentityId: null })
        .where(eq(schema.members.id, a.memberId));
      expect(await membersWithRecentCards(tx, [split])).toEqual([a.memberId]);
    });
  });

  describe('a merge while Slack is busy with the card', () => {
    /** Ada's segment card, and the merge that makes her Bea. */
    async function card(status: 'pending' | 'sent') {
      const ws = await seedWorkspace(t.system);
      const { a, b, source, connection } = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx);
        const connection = await seedConnection(tx, 'slack');
        const a = await seedIdentity(tx, source);
        const b = await seedIdentity(tx, source, { activity: 2 });
        await name(tx, a.memberId, 'Ada');
        await name(tx, b.memberId, 'Bea');
        await segmentCards(tx, connection, a.memberId, ['1.0001']);
        if (status === 'pending')
          await tx
            .update(schema.deliveries)
            .set({ status, slackTs: null, postedAt: null, postedConnectionId: null });
        return { a, b, source, connection };
      });
      const slack = new RecordedSlack();
      const jobs = routingJobs({
        publicUrl: 'https://datum.example',
        pacer: new ChannelPacer(0),
        posterFor: async () => ({ poster: slack }),
      });
      const enqueue = vi.fn();
      const ctx = {
        db: t.db,
        now: () => new Date(),
        log: vi.fn(),
        enqueue,
      } as unknown as JobContext;
      const merge = () =>
        t.db.tenant(ws, async (tx) => {
          await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
          await name(tx, b.memberId, 'Bea');
        });
      const [delivery] = await t.db.tenant(ws, (tx) => tx.select().from(schema.deliveries));
      if (!delivery) throw new Error('Missing delivery');
      return {
        ws,
        a,
        b,
        source,
        connection,
        slack,
        jobs,
        ctx,
        enqueue,
        merge,
        deliveryId: delivery.id,
      };
    }

    /** An activity's card follows its account; a segment's stays where it is. */
    const followsAccount = (f: Awaited<ReturnType<typeof card>>) =>
      t.db.tenant(f.ws, async (tx) => {
        const [activity] = await tx
          .insert(schema.activityEvents)
          .values({
            identityId: f.a.id,
            connectionId: f.source,
            type: 'issue.opened',
            occurredAt: new Date(),
            externalId: 'issue-1',
          })
          .returning();
        const [rule] = await tx
          .insert(schema.routingRules)
          .values({
            name: 'Activity',
            sourceKind: 'github',
            eventTypes: ['issue.opened'],
            destinationConnectionId: f.connection,
            destinationChannelId: 'C0ACT',
            enabled: true,
          })
          .returning();
        if (!activity || !rule) throw new Error('Missing activity or rule');
        await tx
          .update(schema.deliveries)
          .set({
            ruleId: rule.id,
            activityId: activity.id,
            eventId: null,
            memberId: null,
            segmentId: null,
            transition: null,
          })
          .where(eq(schema.deliveries.id, f.deliveryId));
      });

    it('edits a card that was being posted when the merge looked for cards', async () => {
      const f = await card('pending');
      const post = f.slack.post.bind(f.slack);
      f.slack.post = async (message) => {
        const result = await post(message);
        await f.merge();
        // The card is in Slack and not on record, so the merge finds none.
        expect(
          await t.db.tenant(f.ws, (tx) => membersWithRecentCards(tx, [f.a.memberId, f.b.memberId])),
        ).toEqual([]);
        return result;
      };
      await f.jobs.deliver.run({ workspaceId: f.ws, deliveryId: f.deliveryId }, f.ctx);
      expect(JSON.stringify(f.slack.posts)).toContain('Ada');
      const payload = { workspaceId: f.ws, memberId: f.a.memberId };
      expect(f.enqueue.mock.calls).toEqual([[f.jobs.relabel, payload]]);
      await f.jobs.relabel.run(payload, f.ctx);
      expect(f.slack.updates).toHaveLength(1);
      expect(JSON.stringify(f.slack.updates)).toContain(`/members/${f.b.memberId}`);
    });

    it('asks for an edit when it cannot tell, and posts once', async () => {
      const f = await card('pending');
      const post = f.slack.post.bind(f.slack);
      f.slack.post = async (message) => {
        const result = await post(message);
        await t.superuser.query('revoke select on member_profiles from ocmgr_app');
        return result;
      };
      try {
        await f.jobs.deliver.run({ workspaceId: f.ws, deliveryId: f.deliveryId }, f.ctx);
      } finally {
        await t.superuser.query('grant select on member_profiles to ocmgr_app');
      }
      expect(f.enqueue.mock.calls).toEqual([
        [f.jobs.relabel, { workspaceId: f.ws, memberId: f.a.memberId }],
      ]);
      await f.jobs.deliver.run({ workspaceId: f.ws, deliveryId: f.deliveryId }, f.ctx);
      expect(f.slack.posts).toHaveLength(1);
    });

    it('asks for the edit of whoever an activity card is about by then', async () => {
      const f = await card('pending');
      await followsAccount(f);
      const post = f.slack.post.bind(f.slack);
      f.slack.post = async (message) => {
        const result = await post(message);
        await f.merge();
        await t.superuser.query('revoke select on member_profiles from ocmgr_app');
        return result;
      };
      try {
        await f.jobs.deliver.run({ workspaceId: f.ws, deliveryId: f.deliveryId }, f.ctx);
      } finally {
        await t.superuser.query('grant select on member_profiles to ocmgr_app');
      }
      expect(f.enqueue.mock.calls).toEqual([
        [f.jobs.relabel, { workspaceId: f.ws, memberId: f.b.memberId }],
      ]);
    });

    it('asks for no edit when nothing changed meanwhile', async () => {
      const f = await card('pending');
      await f.jobs.deliver.run({ workspaceId: f.ws, deliveryId: f.deliveryId }, f.ctx);
      expect(f.slack.posts).toHaveLength(1);
      expect(f.enqueue).not.toHaveBeenCalled();
    });

    it('edits again when the member changed during the edit', async () => {
      const f = await card('sent');
      const update = f.slack.update.bind(f.slack);
      f.slack.update = async (ref, message) => {
        await update(ref, message);
        if (f.slack.updates.length === 1) await f.merge();
      };
      await f.jobs.relabel.run({ workspaceId: f.ws, memberId: f.a.memberId }, f.ctx);
      expect(f.slack.updates).toHaveLength(2);
      expect(JSON.stringify(f.slack.updates[0])).toContain(`/members/${f.a.memberId}`);
      expect(JSON.stringify(f.slack.updates[1])).toContain(`/members/${f.b.memberId}`);
    });

    it('tries again later when the member changed during every edit', async () => {
      const f = await card('sent');
      let times = 0;
      const update = f.slack.update.bind(f.slack);
      f.slack.update = async (ref, message) => {
        await update(ref, message);
        await t.db.tenant(f.ws, (tx) => name(tx, f.a.memberId, `Ada ${++times}`));
      };
      await expect(
        f.jobs.relabel.run({ workspaceId: f.ws, memberId: f.a.memberId }, f.ctx),
      ).rejects.toThrow('some posted cards could not be edited');
      expect(times).toBe(3);
    });

    it('hands a card to its new member when their edit fails', async () => {
      const f = await card('sent');
      await followsAccount(f);
      let edits = 0;
      const update = f.slack.update.bind(f.slack);
      f.slack.update = async (ref, message) => {
        edits += 1;
        if (edits > 1) throw new MessageDeliveryError('service_unavailable', 'later', true);
        await update(ref, message);
        await f.merge();
      };
      await f.jobs.relabel.run({ workspaceId: f.ws, memberId: f.a.memberId }, f.ctx);
      expect(edits).toBe(2);
      expect(f.enqueue.mock.calls).toEqual([
        [f.jobs.relabel, { workspaceId: f.ws, memberId: f.b.memberId }, { startAfter: 30 }],
      ]);
    });

    it('leaves the queue’s retry out when it sends itself again anyway', async () => {
      const f = await card('sent');
      const other = await t.db.tenant(f.ws, async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        await segmentCards(tx, connection, f.a.memberId, ['1.0002']);
        return connection;
      });
      const jobs = routingJobs({
        publicUrl: 'https://datum.example',
        pacer: new ChannelPacer(0),
        posterFor: async (_ws, connectionId) => {
          if (connectionId === other) throw new ConnectionConfigChangedError();
          return { poster: f.slack };
        },
      });
      f.slack.update = async () => {
        throw new MessageDeliveryError('service_unavailable', 'later', true);
      };
      const payload = { workspaceId: f.ws, memberId: f.a.memberId };
      await jobs.relabel.run(payload, f.ctx);
      expect(f.enqueue.mock.calls).toEqual([[jobs.relabel, payload, { startAfter: 60 }]]);
    });

    it.each([
      [true, 'tries'],
      [false, 'does not try'],
    ])('with an error that is retryable: %s, %s the edit again', async (retryable) => {
      const f = await card('sent');
      f.slack.update = async () => {
        throw new MessageDeliveryError('service_unavailable', 'later', retryable);
      };
      const run = f.jobs.relabel.run({ workspaceId: f.ws, memberId: f.a.memberId }, f.ctx);
      // The queue retries a job that throws.
      if (retryable) await expect(run).rejects.toThrow('some posted cards could not be edited');
      else await expect(run).resolves.toBeUndefined();
      expect(f.jobs.relabel.queue?.retryLimit).toBeGreaterThan(2);
    });
  });
});
