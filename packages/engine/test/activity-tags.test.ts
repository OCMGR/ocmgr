import { lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  activityTotals,
  addToSegment,
  createRoutingRule,
  createSegment,
  createTag,
  deleteTag,
  deliver,
  evaluateActivity,
  getTag,
  ingest,
  listActivity,
  listTags,
  mergeMembers,
  redactMember,
  removeFromSegment,
  tagActivity,
  tagMember,
  tagOrganisation,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('thread tags and activity audiences', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function fixture(recent = false, db: TestDatabase = t) {
    const now = Date.now();
    const ws = await seedWorkspace(db.system);
    const data = await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const actor = await seedIdentity(tx, connection);
      const other = await seedIdentity(tx, connection);
      const events = await tx
        .insert(schema.activityEvents)
        .values([
          {
            connectionId: connection,
            identityId: actor.id,
            externalId: 'root',
            type: 'issue',
            occurredAt: new Date(now - (recent ? 0 : 90 * 86400000)),
            threadRef: 'thread',
            ref: 'https://example.org/thread',
            payload: { title: { invalid: true }, body: 'never open this' },
          },
          {
            connectionId: connection,
            identityId: other.id,
            externalId: 'reply',
            type: 'comment',
            occurredAt: new Date(now - 89 * 86400000),
            threadRef: 'thread',
          },
          {
            connectionId: connection,
            identityId: actor.id,
            externalId: 'unanswered',
            type: 'issue',
            occurredAt: new Date(now - 88 * 86400000),
            threadRef: 'question',
            ref: 'https://example.org/question',
          },
        ])
        .returning({ id: schema.activityEvents.id });
      if (!events[0] || !events[1] || !events[2]) throw new Error('events missing');
      const root = events[0].id,
        reply = events[1].id,
        question = events[2].id;
      return { connection, actor, other, root, reply, question };
    });
    return { ws, ...data };
  }

  it('includes uses of existing tags when filtering their declared kinds', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const tag = await createTag(tx, { name: 'Shared', entityTypes: ['object'] });
      await tagMember(tx, { memberId: f.actor.memberId, tag: tag.id });
      await tagActivity(tx, { eventId: f.reply, tag: tag.id });
      const detail = await getTag(tx, tag.id);
      expect(detail.entityTypes.sort()).toEqual(['activity', 'contact', 'object']);
      for (const entityType of ['object', 'member', 'contact', 'activity']) {
        const page = await listTags(tx, { entityType, limit: 1 });
        expect(page.total).toBe(1);
        expect(page.tags[0]?.id).toBe(tag.id);
      }
      await tagActivity(tx, { eventId: f.root, tag: tag.id, remove: true });
      expect((await listTags(tx, { entityType: 'activity' })).total).toBe(0);
      expect((await getTag(tx, tag.id)).entityTypes.sort()).toEqual(['contact', 'object']);
    });
  });

  it('counts tagged conversations with a community reply even when the root is staff', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await tagMember(tx, { memberId: f.actor.memberId, tag: 'team' });
      const tag = await tagActivity(tx, { eventId: f.reply, tag: 'feedback' });
      await tagActivity(tx, { eventId: f.question, tag: tag.tagId });
      const feed = await listActivity(tx, { tags: [tag.name], team: false });
      expect(feed.events.map((e) => e.id)).toEqual([f.reply]);
      expect((await getTag(tx, tag.tagId)).activity_count).toBe(1);
      // Two assignments left on the same thread by an old import still count once.
      await tx.insert(schema.activityTags).values({ activityEventId: f.reply, tagId: tag.tagId });
      expect((await getTag(tx, tag.tagId)).activity_count).toBe(1);
      await tagMember(tx, { memberId: f.other.memberId, tag: 'team' });
      expect((await getTag(tx, tag.tagId)).activity_count).toBe(0);
    });
  });

  it('tags a reply at its root without opening content; reuses the vocabulary and untagging retains the row', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const tagged = await tagActivity(tx, { eventId: f.reply, tag: 'feedback' });
      expect(tagged.eventId).toBe(f.root);
      expect((await tagActivity(tx, { eventId: f.root, tag: tagged.tagId })).changed).toBe(false);
      await tagMember(tx, { memberId: f.actor.memberId, tag: 'feedback' });
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.test',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.test',
        })
        .returning();
      if (!org) throw new Error('organisation missing');
      await tagOrganisation(tx, { organisation: org.id, tag: 'feedback' });
      const tags = await listTags(tx);
      expect(tags.total).toBe(1);
      expect(tags.tags[0]).toMatchObject({
        activity_count: 1,
        entityTypes: expect.arrayContaining(['activity']),
        memberCount: 1,
        organisationCount: 1,
      });
      expect(
        (await listActivity(tx, { tags: ['feedback'] })).events.map((e) => e.id).sort(),
      ).toEqual([f.root, f.reply].sort());
      expect(
        (await listActivity(tx, { actorTags: ['feedback'] })).events.map((e) => e.id).sort(),
      ).toEqual([f.root, f.question].sort());
      expect(
        (await listActivity(tx, { tags: ['feedback'], actorTags: ['feedback'] })).events.map(
          (e) => e.id,
        ),
      ).toEqual([f.root]);
      await expect(listActivity(tx, { tags: ['misspelled'] })).rejects.toThrow('filters.tags');
      await expect(listActivity(tx, { actorTags: ['misspelled'] })).rejects.toThrow(
        'filters.actor_tags',
      );
      await tagActivity(tx, { eventId: f.reply, tag: 'feedback', remove: true });
      expect((await listActivity(tx, { tags: ['feedback'] })).events).toEqual([]);
      expect((await tx.select().from(schema.activityTags))[0]?.removedAt).not.toBeNull();
      expect((await tagActivity(tx, { eventId: f.reply, tag: 'feedback' })).changed).toBe(true);
    });
    const otherWs = await seedWorkspace(t.system);
    await t.db.tenant(otherWs, async (tx) => {
      expect(await tx.select().from(schema.activityTags)).toEqual([]);
      await expect(tagActivity(tx, { eventId: f.root, tag: 'feedback' })).rejects.toThrow(
        'event_id',
      );
    });
  });

  it.each(['root', 'reply'] as const)(
    'refuses tagging an erased twin through its %s while its live holder keeps its own activity',
    async (target) => {
      const f = await fixture();
      const erased = await t.db.tenant(f.ws, async (tx) => {
        const first = await seedConnection(tx);
        const [twin] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, f.actor.id));
        if (!twin) throw new Error('missing twin');
        const original = await seedIdentity(tx, first, { externalId: twin.externalId });
        // Keep a real account beside the twin so erasure leaves its holder live.
        await mergeMembers(tx, {
          memberId: f.actor.memberId,
          otherMemberId: f.other.memberId,
          reason: 'fixture live holder',
        });
        await tagActivity(tx, { eventId: f.root, tag: 'before-erasure' });
        return original;
      });
      const result = await redactMember(t.db, f.ws, {
        memberId: erased.memberId,
        reason: 'erase source account on both connections',
      });
      expect(result.twins.map((row) => row.identityId)).toContain(f.actor.id);
      await expect(
        t.db.tenant(f.ws, (tx) => tagActivity(tx, { eventId: f[target], tag: 'after-erasure' })),
      ).rejects.toThrow(/erased/);
      await t.db.tenant(f.ws, async (tx) => {
        expect(
          (await tagActivity(tx, { eventId: f.root, tag: 'before-erasure', remove: true })).changed,
        ).toBe(false);
        const [own] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: f.connection,
            identityId: f.other.id,
            externalId: 'own-after-erasure',
            type: 'issue',
            occurredAt: new Date(),
          })
          .returning();
        if (!own) throw new Error('missing own activity');
        expect((await tagActivity(tx, { eventId: own.id, tag: 'own' })).changed).toBe(true);
        expect(
          (await listActivity(tx)).events.some((event) => event.tags.includes('after-erasure')),
        ).toBe(false);
      });
    },
  );

  it('ends a conversation assignment when its tag is deleted, so re-creating the name does not revive it', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await tagActivity(tx, { eventId: f.reply, tag: 'stale' });
      await deleteTag(tx, { tag: 'stale' });
      expect((await tx.select().from(schema.activityTags))[0]?.removedAt).not.toBeNull();
      // The name comes back as the same id; the conversation does not carry it.
      const revived = await createTag(tx, { name: 'stale' });
      expect(revived.activity_count).toBe(0);
      expect((await listActivity(tx, { tags: ['stale'] })).events).toEqual([]);
      // Tagging it again is a change, not an idempotent no-op on a live row.
      expect((await tagActivity(tx, { eventId: f.reply, tag: 'stale' })).changed).toBe(true);
    });
  });

  it('orders conversation tags case-insensitively and deduplicates thread assignments', async () => {
    // Under the image's en_US collation `order by t.name` already reads
    // alpha, Beta, Zulu; a C-collated database is where it would not.
    const c = await freshDatabase({ locale: 'C' });
    try {
      const f = await fixture(false, c);
      await c.db.tenant(f.ws, async (tx) => {
        for (const tag of ['Zulu', 'alpha', 'Beta']) {
          await tagActivity(tx, { eventId: f.reply, tag });
        }
        const feed = await listActivity(tx, { tags: ['alpha'] });
        expect(feed.events).toHaveLength(2);
        for (const event of feed.events) expect(event.tags).toEqual(['alpha', 'Beta', 'Zulu']);
      });
    } finally {
      await c.close();
    }
  });

  it('does not treat an orphan reply as a root or cross a connection boundary', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const actor = await seedIdentity(tx, connection);
      const [reply] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: actor.id,
          externalId: 'orphan',
          type: 'comment',
          occurredAt: new Date(),
          threadRef: 'thread',
        })
        .returning();
      if (!reply) throw new Error('reply missing');
      expect((await tagActivity(tx, { eventId: reply.id, tag: 'orphan' })).eventId).toBe(reply.id);
      expect((await listActivity(tx, { tags: ['orphan'] })).events.map((e) => e.id)).toEqual([
        reply.id,
      ]);
    });
  });

  it('keeps an orphan tag on the conversation when its root arrives, then removes it by the root', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await tagMember(tx, { memberId: f.other.memberId, tag: 'team' });
      const [orphan] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: f.connection,
          identityId: f.other.id,
          externalId: 'late-reply',
          type: 'comment',
          occurredAt: new Date(),
          threadRef: 'late-thread',
        })
        .returning();
      if (!orphan) throw new Error('missing reply');
      await tagActivity(tx, { eventId: orphan.id, tag: 'late/root' });
      expect((await getTag(tx, 'late/root')).activity_count).toBe(0);
      const [root] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: f.connection,
          identityId: f.actor.id,
          externalId: 'late-thread',
          type: 'issue',
          occurredAt: new Date(Date.now() - 1000),
          threadRef: 'late-thread',
        })
        .returning();
      if (!root) throw new Error('missing root');
      expect((await getTag(tx, 'late/root')).activity_count).toBe(1);
      const page = await listActivity(tx, { tags: ['late/root'] });
      expect(page.events.map((e) => e.id).sort()).toEqual([orphan.id, root.id].sort());
      expect(page.events.every((e) => e.tags?.includes('late/root'))).toBe(true);
      expect((await activityTotals(tx, { tags: ['late/root'] })).total).toBe(2);
      expect((await tagActivity(tx, { eventId: root.id, tag: 'late/root' })).changed).toBe(false);
      await tagActivity(tx, { eventId: root.id, tag: 'late/root', remove: true });
      expect((await listActivity(tx, { tags: ['late/root'] })).events).toEqual([]);
    });
  });

  /*
   * A root whose external id is not its thread ref is found by type. Discord
   * threads and Flarum discussions must resolve to their roots so a tag write
   * re-evaluates routing on the conversation rather than on a reply.
   */
  it('tags a reply at a classified forum root whose id is not the thread ref', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      for (const [n, type] of [
        'thread_created',
        'discussion_created',
        'vanilla.discussion.created',
      ].entries()) {
        const ref = `forum:thread-${n}`;
        const rows = await tx
          .insert(schema.activityEvents)
          .values([
            {
              connectionId: f.connection,
              identityId: f.actor.id,
              externalId: `thread:${n}`,
              type,
              occurredAt: new Date(Date.now() - 60_000),
              threadRef: ref,
            },
            {
              connectionId: f.connection,
              identityId: f.other.id,
              externalId: `reply:${n}`,
              type: 'reply_created',
              occurredAt: new Date(),
              threadRef: ref,
            },
          ])
          .returning({ id: schema.activityEvents.id });
        const [root, reply] = rows;
        if (!root || !reply) throw new Error('events missing');
        expect((await tagActivity(tx, { eventId: reply.id, tag: `forum-${n}` })).eventId).toBe(
          root.id,
        );
      }
    });
  });

  it.each([
    ['gainsight-cc.article.created', 'topic:12', 'gainsight-cc:topic:12'],
    ['gainsight-cc.idea.created', 'topic:12', 'gainsight-cc:topic:12'],
    ['gainsight-cc.productUpdate.created', 'topic:12', 'gainsight-cc:topic:12'],
    ['event_created', '42:event_created:12', 'circle:event:12'],
    ['event_created', 'event_created:12', 'circle:event:12'],
  ] as const)(
    'attributes a tag on a participant to %s (%s)',
    async (type, externalId, threadRef) => {
      const f = await fixture();
      await t.db.tenant(f.ws, async (tx) => {
        const [root, child] = await tx
          .insert(schema.activityEvents)
          .values([
            {
              connectionId: f.connection,
              identityId: f.actor.id,
              type,
              externalId,
              threadRef,
              occurredAt: new Date(Date.now() - 120_000),
            },
            {
              connectionId: f.connection,
              identityId: f.other.id,
              type: type === 'event_created' ? 'event_rsvp' : 'gainsight-cc.reply.created',
              externalId: 'participant',
              threadRef,
              occurredAt: new Date(Date.now() - 60_000),
            },
          ])
          .returning({ id: schema.activityEvents.id });
        if (!root || !child) throw new Error('missing thread');
        const tagged = await tagActivity(tx, { eventId: child.id, tag: 'follow-up' });
        expect(tagged.eventId).toBe(root.id);
        expect((await tagActivity(tx, { eventId: root.id, tag: tagged.tagId })).changed).toBe(
          false,
        );
        const events = await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'activity.tagged'));
        expect(events).toHaveLength(1);
        expect(events[0]?.payload).toMatchObject({
          activity_id: root.id,
          member_id: f.actor.memberId,
        });
      });
    },
  );

  it('creates a 36-digit tag inline but refuses missing tag IDs', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const name = 'abcdef'.repeat(6);
      expect(await tagActivity(tx, { eventId: f.root, tag: name })).toMatchObject({
        name,
        changed: true,
      });
      await expect(tagActivity(tx, { eventId: f.root, tag: f.reply })).rejects.toThrow(/no tag/);
    });
  });

  it('drives the tag filter from the assignments once, not a thread comparison per event', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const rows = [];
      for (let i = 0; i < 600; i++)
        rows.push({
          connectionId: f.connection,
          identityId: f.actor.id,
          externalId: `bulk-${i}`,
          type: i % 20 === 0 ? 'issue' : 'comment',
          occurredAt: new Date(Date.now() - i * 60000),
          threadRef: i % 7 === 0 ? null : `bulk-thread-${Math.floor(i / 20)}`,
        });
      const events = await tx.insert(schema.activityEvents).values(rows).returning();
      const tagged = events.filter((_, i) => i % 23 === 0);
      for (const event of tagged) await tagActivity(tx, { eventId: event.id, tag: 'hot' });
      const threads = new Set(tagged.map((e) => e.threadRef).filter((r) => r !== null));
      const ids = new Set(tagged.map((e) => e.id));
      const expected = events
        .filter((e) => ids.has(e.id) || (e.threadRef !== null && threads.has(e.threadRef)))
        .map((e) => e.id)
        .sort();
      await tx.execute(sql`analyze activity_events`);
      await tx.execute(sql`analyze activity_tags`);
      const execute = vi.spyOn(tx, 'execute');
      const page = await listActivity(tx, { tags: ['hot'], limit: 200 });
      const queries = execute.mock.calls.map(([q]) => q);
      execute.mockRestore();
      expect(page.events).toHaveLength(200);
      expect(page.events.every((e) => expected.includes(e.id))).toBe(true);
      expect((await activityTotals(tx, { tags: ['hot'] })).total).toBe(expected.length);
      const feed = queries.find(
        (q) =>
          typeof q !== 'string' &&
          new PgDialect().sqlToQuery(q.getSQL()).sql.includes('atg.tag_id in ('),
      );
      if (!feed || typeof feed === 'string') throw new Error('missing feed query');
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1') return;
      const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        sql`explain (analyze, format json) ${feed}`,
      );
      type Plan = {
        'Subplan Name'?: string;
        'Relation Name'?: string;
        'Index Name'?: string;
        'Join Filter'?: string;
        'Actual Loops'?: number;
        Plans?: Plan[];
      };
      const walk = (node: Plan): Plan[] => [node, ...(node.Plans ?? []).flatMap(walk)];
      const allNodes = walk(plan.rows[0]?.['QUERY PLAN'][0]?.Plan as Plan);
      const filtering = allNodes.find((n) => n['Subplan Name'] === 'CTE activity_page');
      expect(filtering).toBeDefined();
      // Only the filter's assignments must be read once. Page decoration
      // legitimately probes assignments per subject; its aggregate work is
      // bounded separately by activity-decorations-plans.test.ts.
      const nodes = walk(filtering as Plan);
      // A semi-join under OR or a correlated probe would read the assignments
      // again for every candidate.
      expect(nodes.filter((n) => / OR /.test(n['Join Filter'] ?? ''))).toEqual([]);
      const assignmentScans = nodes.filter(
        (n) =>
          n['Relation Name'] === 'activity_tags' &&
          n['Index Name'] !== 'activity_tags_activity_event_id_tag_id_pk',
      );
      expect(assignmentScans).toHaveLength(2);
      expect(assignmentScans.every((n) => n['Actual Loops'] === 1)).toBe(true);
    });
  });

  it('reads current segment membership and composes organisation, actor tag and needs_reply without multiplying counts', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Programme' });
      await addToSegment(tx, {
        segment: segment.id,
        memberIds: [f.actor.memberId, f.other.memberId],
      });
      await removeFromSegment(tx, { segment: segment.id, memberIds: [f.other.memberId] });
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.test',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.test',
        })
        .returning();
      if (!org) throw new Error('organisation missing');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: f.actor.memberId });
      await tagMember(tx, { memberId: f.actor.memberId, tag: 'champion' });
      const filters = {
        segment: segment.id,
        organisation: org.key,
        actorTags: ['champion'],
        needsReply: true,
      };
      expect((await listActivity(tx, filters)).events.map((e) => e.id)).toEqual([f.question]);
      expect((await activityTotals(tx, filters)).total).toBe(1);
      expect(
        (await listActivity(tx, { segment: 'Programme' })).events.some(
          (e) => e.memberId === f.other.memberId,
        ),
      ).toBe(false);
    });
  });

  it('re-evaluates only activity-tag rules after a tag write, even when ordinary rules now match', async () => {
    const f = await fixture(true);
    await t.db.tenant(f.ws, async (tx) => {
      const destination = await seedConnection(tx, 'slack');
      const base = {
        source: 'github' as const,
        eventTypes: [],
        destinationConnectionId: destination,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack' as const,
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      };
      await createTag(tx, { name: 'champion' });
      await createTag(tx, { name: 'docs-gap' });
      const ordinary = await createRoutingRule(tx, {
        ...base,
        name: 'Champions',
        filter: { tags: ['champion'] },
      });
      const tagged = await createRoutingRule(tx, {
        ...base,
        name: 'Docs',
        filter: { activity_tags: ['docs-gap'] },
      });
      expect((await evaluateActivity(tx, f.root)).matched).toEqual([]);
      await tagMember(tx, { memberId: f.actor.memberId, tag: 'champion' });
      await tagActivity(tx, { eventId: f.root, tag: 'docs-gap' });
      const result = await evaluateActivity(tx, f.root, { activityTagged: true });
      expect(result.matched).toEqual([tagged.id]);
      expect(
        await tx.select().from(schema.deliveries).where(eq(schema.deliveries.ruleId, ordinary.id)),
      ).toEqual([]);
    });
  });

  it('routes a deliberately tagged old thread once even when tagged again', async () => {
    const f = await fixture();
    const { deliveryId, destination } = await t.db.tenant(f.ws, async (tx) => {
      const destination = await seedConnection(tx, 'slack');
      await createTag(tx, { name: 'docs-gap' });
      const rule = await createRoutingRule(tx, {
        name: 'Docs gap',
        source: 'github',
        eventTypes: [],
        filter: { activity_tags: ['docs-gap'] },
        destinationConnectionId: destination,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      expect((await evaluateActivity(tx, f.root)).created).toHaveLength(0);
      const tag = await tagActivity(tx, { eventId: f.reply, tag: 'docs-gap' });
      const evaluated = await evaluateActivity(tx, tag.eventId);
      expect(evaluated.created).toHaveLength(1);
      await tagActivity(tx, { eventId: f.root, tag: 'docs-gap' });
      expect((await evaluateActivity(tx, f.root)).created).toHaveLength(0);
      expect(
        await tx.select().from(schema.deliveries).where(eq(schema.deliveries.ruleId, rule.id)),
      ).toHaveLength(1);
      const first = evaluated.created[0];
      if (!first) throw new Error('delivery missing');
      return { deliveryId: first.deliveryId, destination };
    });
    let posts = 0;
    const poster = {
      post: async () => {
        posts++;
        return { channelId: 'C123', ts: '1' };
      },
      update: async () => {},
    };
    await deliver(t.db, f.ws, deliveryId, { connectionId: destination, poster });
    await deliver(t.db, f.ws, deliveryId, { connectionId: destination, poster });
    expect(posts).toBe(1);
  });

  /**
   * A tag lets a tag-filtered rule announce an event outside the time guards
   * only when the tag was written after that event was ingested — or when the
   * event arrived through a live path (a webhook or an incremental poll).
   * Historical backfill of an already tagged conversation stays silent.
   *
   * Every event here occurred ninety days ago, before the rule and before the
   * connection, so the tag is the only way any of them can route.
   */
  async function taggedThread() {
    const ws = await seedWorkspace(t.system);
    const setup = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const actor = await seedIdentity(tx, connection, { externalId: 'tagged-thread-actor' });
      const destination = await seedConnection(tx, 'slack');
      const runs = {
        webhook: await seedIngestRun(tx, connection, 'webhook'),
        poll: await seedIngestRun(tx, connection, 'poll'),
        backfill: await seedIngestRun(tx, connection, 'backfill'),
      };
      await createTag(tx, { name: 'escalate' });
      const rule = await createRoutingRule(tx, {
        name: 'Escalations',
        source: 'github',
        eventTypes: [],
        filter: { activity_tags: ['escalate'] },
        destinationConnectionId: destination,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      return { connection, actor, runs, ruleId: rule.id };
    });
    let n = 0;
    /** One event, in its own transaction, as one ingest page of `kind` would write it. */
    const arrive = async (
      kind: keyof typeof setup.runs,
      type: 'issue' | 'comment',
      daysAgo = 90,
    ): Promise<string> => {
      n += 1;
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.activityEvents)
          .values({
            connectionId: setup.connection,
            identityId: setup.actor.id,
            externalId: `${kind}-${type}-${n}`,
            type,
            occurredAt: new Date(Date.now() - daysAgo * 86400000),
            threadRef: 'escalated',
            ingestRunId: setup.runs[kind],
          })
          .returning({ id: schema.activityEvents.id }),
      );
      if (!row) throw new Error('event missing');
      return row.id;
    };
    const tag = (eventId: string) =>
      t.db.tenant(ws, (tx) => tagActivity(tx, { eventId, tag: 'escalate' }));
    const evaluate = (eventId: string, options: { activityTagged?: boolean } = {}) =>
      t.db.tenant(ws, (tx) => evaluateActivity(tx, eventId, options));
    const delivered = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ activityId: schema.deliveries.activityId })
            .from(schema.deliveries)
            .where(eq(schema.deliveries.ruleId, setup.ruleId)),
        )
      )
        .map((d) => d.activityId)
        .sort();
    return { ws, setup, arrive, tag, evaluate, delivered };
  }

  it('posts nothing when a backfill brings in the old root and replies of an already tagged thread', async () => {
    const f = await taggedThread();
    const reply = await f.arrive('webhook', 'comment', 89);
    await f.tag(reply);
    const root = await f.arrive('backfill', 'issue', 91);
    const older = await f.arrive('backfill', 'comment', 90);
    expect((await f.evaluate(root)).created).toHaveLength(0);
    expect((await f.evaluate(older)).created).toHaveLength(0);
    // The root is where a tag write re-evaluates; the tag predates its ingest.
    expect((await f.evaluate(root, { activityTagged: true })).created).toHaveLength(0);
    // A different tag added after import cannot make the old escalation new.
    await t.db.tenant(f.ws, (tx) => tagActivity(tx, { eventId: root, tag: 'documentation' }));
    expect((await f.evaluate(root, { activityTagged: true })).matched).toEqual([]);
    expect((await f.evaluate(older)).matched).toEqual([]);
    expect(await f.delivered()).toEqual([]);
  });

  it('routes a reply that arrives live after the tag, once', async () => {
    const f = await taggedThread();
    const root = await f.arrive('webhook', 'issue', 91);
    await f.tag(root);
    const viaWebhook = await f.arrive('webhook', 'comment', 90);
    const viaPoll = await f.arrive('poll', 'comment', 89);
    expect((await f.evaluate(viaWebhook)).created).toHaveLength(1);
    expect((await f.evaluate(viaPoll)).created).toHaveLength(1);
    // Exactly once on (rule_id, activity_id).
    expect((await f.evaluate(viaWebhook)).created).toHaveLength(0);
    expect((await f.evaluate(viaPoll)).existing).toBe(1);
  });

  it('routes a live event tagged after it arrived, and its later live replies only', async () => {
    const f = await taggedThread();
    const root = await f.arrive('webhook', 'issue', 91);
    const before = await f.arrive('webhook', 'comment', 90);
    expect((await f.evaluate(root)).created).toHaveLength(0);
    expect((await f.evaluate(before)).created).toHaveLength(0);
    // The tag write re-evaluates the thread root, which was ingested before it.
    await f.tag(root);
    expect((await f.evaluate(root, { activityTagged: true })).created).toHaveLength(1);
    const later = await f.arrive('webhook', 'comment', 89);
    const backfilled = await f.arrive('backfill', 'comment', 89);
    expect((await f.evaluate(later)).created).toHaveLength(1);
    expect((await f.evaluate(backfilled)).created).toHaveLength(0);
    expect(await f.delivered()).toEqual([root, later].sort());
  });

  /**
   * The gate compares a tag's time with its event's, so both must be stamped
   * by the database clock. Mixing app and database clocks can reverse the order.
   */
  it('never counts a tag written in the same transaction as its event as after it', async () => {
    const f = await taggedThread();
    const root = await t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: f.setup.connection,
          identityId: f.setup.actor.id,
          externalId: 'same-transaction-root',
          type: 'issue',
          occurredAt: new Date(Date.now() - 91 * 86400000),
          threadRef: 'escalated',
          ingestRunId: f.setup.runs.backfill,
        })
        .returning({ id: schema.activityEvents.id });
      if (!row) throw new Error('event missing');
      // Wall time passes inside the transaction; the transaction's clock does not.
      await tx.execute(sql`select pg_sleep(0.05)`);
      await tagActivity(tx, { eventId: row.id, tag: 'escalate' });
      return row.id;
    });
    expect((await f.evaluate(root, { activityTagged: true })).created).toHaveLength(0);
    expect(await f.delivered()).toEqual([]);
  });

  it('stamps a backfill page’s events after a tag that committed while the page was open', async () => {
    const f = await taggedThread();
    const root = await f.arrive('webhook', 'issue', 91);
    let begin = () => {};
    let release = () => {};
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = t.db.tenant(f.ws, async (tx) => {
      // The page's transaction has started: its `now()` is fixed from here.
      await tx.execute(sql`select 1`);
      begin();
      await released;
      return ingest(tx, {
        connectionId: f.setup.connection,
        ingestRunId: f.setup.runs.backfill,
        fragments: [],
        activities: [
          {
            connectionId: f.setup.connection,
            ingestRunId: f.setup.runs.backfill,
            source: 'github',
            externalId: 'old-reply-after-tag',
            identityExternalId: 'tagged-thread-actor',
            type: 'comment',
            occurredAt: new Date(Date.now() - 90 * 86400000).toISOString(),
            payload: { thread_ref: 'escalated' },
          },
        ],
      });
    });
    await begun;
    // The tag commits before the page reaches the workspace fence.
    await f.tag(root);
    release();
    const [reply] = (await page).activityEventIds;
    if (!reply) throw new Error('reply missing');
    // A historical reply ingested after the tag stays silent.
    expect((await f.evaluate(reply)).created).toHaveLength(0);
    expect(await f.delivered()).toEqual([]);
  });

  /*
   * The converse of the page above, and the write-stamp rule of ADR 0016
   * applied to the gate: a tag is stamped when it is written, under the
   * workspace fence, not when its transaction began. A tag queued behind a
   * backfill page must be dated after the root that page brings in, so its
   * tag-triggered evaluation can announce the root.
   */
  it('stamps a tag that queued behind a page after the events that page wrote', async () => {
    const f = await taggedThread();
    const reply = await f.arrive('webhook', 'comment', 89);
    const { activityEventIds, tagging } = await t.db.tenant(f.ws, async (tx) => {
      await lockWorkspace(tx);
      const holder = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))
        .rows[0];
      let waiter: number | undefined;
      // Start the tag transaction before the page writes its event. Observe
      // this page blocking it, even if the second connection starts slowly.
      const tagging = t.db.tenant(f.ws, async (tagTx) => {
        waiter = (await tagTx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
          ?.pid;
        return tagActivity(tagTx, { eventId: reply, tag: 'escalate' });
      });
      await Promise.race([
        tagging.then(() => {
          throw new Error('the tag bypassed the page lock');
        }),
        vi.waitFor(
          async () => {
            const { rows } = await t.superuser.query<{ blocked: boolean }>(
              'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
              [holder?.pid, waiter],
            );
            expect(rows[0]?.blocked).toBe(true);
          },
          { timeout: 5000, interval: 10 },
        ),
      ]);
      const result = await ingest(tx, {
        connectionId: f.setup.connection,
        ingestRunId: f.setup.runs.backfill,
        fragments: [],
        activities: [
          {
            connectionId: f.setup.connection,
            ingestRunId: f.setup.runs.backfill,
            source: 'github',
            externalId: 'escalated',
            identityExternalId: 'tagged-thread-actor',
            type: 'issue',
            occurredAt: new Date(Date.now() - 91 * 86400000).toISOString(),
            payload: { thread_ref: 'escalated' },
          },
        ],
      });
      return { activityEventIds: result.activityEventIds, tagging };
    });
    const tagged = await tagging;
    const [root] = activityEventIds;
    if (!root) throw new Error('root missing');
    // The tag resolved to the root the page brought in, and is dated after it.
    expect(tagged.eventId).toBe(root);
    const [stamps] = (
      await t.superuser.query<{ after: boolean }>(
        `select atg.created_at > a.created_at as after from activity_tags atg
         join activity_events a on a.id = $1 where atg.activity_event_id = $1`,
        [root],
      )
    ).rows;
    expect(stamps?.after).toBe(true);
    expect((await f.evaluate(root, { activityTagged: true })).created).toHaveLength(1);
    expect(await f.delivered()).toEqual([root]);
  });

  it('does not post a deliberately tagged orphan’s root when the root arrives by backfill', async () => {
    const f = await taggedThread();
    const orphan = await f.arrive('webhook', 'comment', 89);
    // Tagging an orphan tags the orphan itself; the tag write evaluates it.
    expect((await f.tag(orphan)).eventId).toBe(orphan);
    expect((await f.evaluate(orphan, { activityTagged: true })).created).toHaveLength(1);
    const root = await f.arrive('backfill', 'issue', 92);
    expect((await f.evaluate(root)).created).toHaveLength(0);
    expect(await f.delivered()).toEqual([orphan]);
  });
});
