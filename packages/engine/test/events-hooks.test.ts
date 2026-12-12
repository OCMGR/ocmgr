/**
 * The hooks, counted.
 *
 * The interesting failures here are not "no event" — that shows up the first
 * time somebody looks at `ocmgr events list`. They are the quiet ones: a
 * merge that emits three `member.merged` because a loop was the wrong shape, a
 * `member.updated` on an idempotent re-tag that turns an import into a
 * thousand-message Slack channel, and a `member.redacted` that carries the
 * thing it says was erased.
 *
 * So every assertion here is a *count* or a key list, not a "contains".
 */

import { schema } from '@ocmgr/db';
import {
  listEvents,
  type OutboundEventView,
  recordEvent,
  setEventsIncludePersonalData,
} from '@ocmgr/events';
import { eq, isNull } from 'drizzle-orm';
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
  addToSegment,
  applyLabelAssertions,
  bulkUnmerge,
  createSegment,
  createTag,
  ingest,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  resolveReviewItem,
  setCustomField,
  setWorkspaceSettings,
  splitMemberIdentity,
  tagMember,
  undoGroup,
  unmergeLink,
  untagMember,
  updateTag,
} from '../src/index.js';

const events = (t: TestDatabase, ws: string, topic?: string): Promise<OutboundEventView[]> =>
  t.db
    .tenant(ws, (tx) => listEvents(tx, { limit: 500, ...(topic !== undefined ? { topic } : {}) }))
    .then((p) => p.events);

const countOf = async (t: TestDatabase, ws: string, topic: string): Promise<number> =>
  (await events(t, ws, topic)).length;

describe.skipIf(databaseUrl() === null)('engine hooks record events', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A workspace with two identities in two members, and a review item on them. */
  async function pair() {
    const ws = await seedWorkspace(t.system);
    const { a, b, itemId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, connectionId, { externalId: 'a' });
      const b = await seedIdentity(tx, connectionId, { externalId: 'b' });
      const [row] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a.id < b.id ? a.id : b.id,
          bIdentityId: a.id < b.id ? b.id : a.id,
          score: 0.8,
          logit: 1,
          breakdown: {},
          evidence: [],
          activityValue: 1,
          status: 'open',
        })
        .returning({ id: schema.reviewItems.id });
      return { a, b, itemId: (row as { id: string }).id };
    });
    return { ws, a, b, itemId };
  }

  it('captures saved segment filters, redacts personal label literals and erases that context', async () => {
    const { ws, a } = await pair();
    const filter = {
      all: [
        {
          field: 'activity.count',
          op: 'gte',
          value: 5,
          where: { source: 'github', within_last_days: 30 },
        },
        { field: 'contact.tags', op: 'any_of', value: ['private@example.com'] },
      ],
    } as import('@ocmgr/core').SegmentFilter;
    const segment = await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 5 }, () => ({
          connectionId: a.connectionId,
          externalId: crypto.randomUUID(),
          identityId: a.id,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
      await createTag(tx, { name: 'private@example.com' });
      const segment = await createSegment(tx, { name: 'Threshold', definition: { filter } });
      await tagMember(tx, { memberId: a.memberId, tag: 'private@example.com' });
      return segment;
    });
    const [entry] = (await events(t, ws, 'segment.member_entered')).filter(
      (e) => e.payload.segment_id === segment.id,
    );
    expect(entry?.payload.segment_filter).toEqual({
      all: [
        'all' in filter ? filter.all[0] : null,
        { field: 'contact.tags', op: 'any_of', value: '[redacted]' },
      ],
    });
    expect(JSON.stringify(entry)).not.toContain('private@example.com');
    if (!entry) throw new Error('No segment entry event');
    await t.db.tenant(ws, (tx) =>
      untagMember(tx, { memberId: a.memberId, tag: 'private@example.com' }),
    );
    const [departure] = (await events(t, ws, 'segment.member_left')).filter(
      (e) => e.payload.segment_id === segment.id,
    );
    expect(departure?.payload.segment_filter).toEqual(entry.payload.segment_filter);
    await redactMember(t.db, ws, { memberId: a.memberId, reason: 'erasure test' });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.outboundEvents).where(eq(schema.outboundEvents.id, entry.id)),
    );
    expect(row?.redactedAt).not.toBeNull();
    expect(row?.payload).not.toHaveProperty('segment_filter');
  });

  it('profile recompute emits only changed attributes and keeps historical work silent', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = crypto.randomUUID();
      await tx
        .insert(schema.ingestRuns)
        .values({ id: ingestRunId, connectionId, kind: 'backfill' });
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'profile-event',
            observedAt: new Date().toISOString(),
            field: 'title',
            value: 'Engineer',
            verified: false,
            ingestRunId,
          },
        ],
        activities: [],
      });
      await recomputeProfiles(tx, 'all');
    });
    const count = await countOf(t, ws, 'member.updated');
    expect(count).toBeGreaterThan(0);
    const memberId = (await events(t, ws, 'member.updated'))[0]?.payload.member_id as string;
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.profileOverrides)
        .values({ memberId, field: 'title', value: 'Director', actorType: 'user' });
      await recomputeProfiles(tx, [memberId]);
    });
    expect(
      (await events(t, ws, 'member.updated')).some(
        (e) => JSON.stringify(e.payload.profile_fields) === '["title"]',
      ),
    ).toBe(true);
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(await countOf(t, ws, 'member.updated')).toBe(count + 1);
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all', { historical: true }));
    expect(await countOf(t, ws, 'member.updated')).toBe(count + 1);
  });

  it('a merge is one member.merged and one review.item_decided', async () => {
    const { ws, itemId } = await pair();
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    expect(await countOf(t, ws, 'member.merged')).toBe(1);
    expect(await countOf(t, ws, 'review.item_decided')).toBe(1);
    const [merged] = await events(t, ws, 'member.merged');
    expect(merged?.payload.merged_member_ids as string[]).toHaveLength(1);
    expect(merged?.payload.method).toBe('review');
  });

  it('deciding the same item again writes nothing more', async () => {
    const { ws, itemId } = await pair();
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    // `alreadyDecided` writes no link, no audit row and no event: a retried
    // tool call must not be a second announcement.
    expect(await countOf(t, ws, 'member.merged')).toBe(1);
    expect(await countOf(t, ws, 'review.item_decided')).toBe(1);
  });

  it('"not the same" is a decision and not a merge', async () => {
    const { ws, itemId } = await pair();
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'not_same' }),
    );
    expect(await countOf(t, ws, 'member.merged')).toBe(0);
    expect(await countOf(t, ws, 'review.item_decided')).toBe(1);
  });

  it('undoing a merge is one member.split, and says it asserted them apart', async () => {
    const { ws, itemId } = await pair();
    const decided = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, decided.linkId as string, { by: { type: 'user' } }),
    );
    expect(await countOf(t, ws, 'member.split')).toBe(1);
    const [split] = await events(t, ws, 'member.split');
    expect(split?.payload.asserted_not_same).toBe(true);
    expect(split?.payload.new_member_ids as string[]).toHaveLength(1);
  });

  it('undoing a bulk unmerge names the link it made, not the one it restores', async () => {
    const { ws, itemId } = await pair();
    const decided = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    const bulk = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { method: 'review' },
        by: { type: 'user' },
        reason: 'wrong call',
      }),
    );
    await t.db.tenant(ws, (tx) =>
      undoGroup(tx, bulk.groupId as string, { by: { type: 'user' }, reason: 'it was right' }),
    );
    const live = await t.db.tenant(ws, (tx) =>
      tx.select({ id: schema.links.id }).from(schema.links).where(isNull(schema.links.removedAt)),
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.id).not.toBe(decided.linkId);
    // The decision's merge, then the reversal's: each names its own link.
    const merges = await events(t, ws, 'member.merged');
    expect(new Set(merges.map((e) => e.payload.link_id))).toEqual(
      new Set([decided.linkId, live[0]?.id]),
    );
  });

  it('splitting an account that was already alone announces nothing', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, (tx) => splitMemberIdentity(tx, a.id, { by: { type: 'user' } }));
    // Nothing changed shape, so there is no split to report. An event here
    // would have a subscriber repoint rows that did not move.
    expect(await countOf(t, ws, 'member.split')).toBe(0);
  });

  it('tagging is one member.updated, and re-tagging is none', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'champion' }));
    expect(await countOf(t, ws, 'member.updated')).toBe(1);
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'champion' }));
    expect(await countOf(t, ws, 'member.updated')).toBe(1);
    const [updated] = await events(t, ws, 'member.updated');
    expect(updated?.payload.changed).toEqual(['tags']);
    expect(updated?.payload.tags_added).toEqual(['champion']);
    await t.db.tenant(ws, (tx) => untagMember(tx, { memberId: a.memberId, tag: 'champion' }));
    expect(
      (await events(t, ws, 'member.updated')).some(
        (e) => JSON.stringify(e.payload.tags_removed) === '["champion"]',
      ),
    ).toBe(true);
  });

  it('writing the same custom value twice is one member.updated', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: a.memberId, field: 'language', value: 'Python' }),
    );
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: a.memberId, field: 'language', value: 'Python' }),
    );
    expect(await countOf(t, ws, 'member.updated')).toBe(1);
    expect((await events(t, ws, 'member.updated'))[0]?.payload.custom_fields).toEqual(['language']);
    expect(JSON.stringify(await events(t, ws, 'member.updated'))).not.toContain('Python');
  });

  it('coalesces imported label deltas, including repeated custom writes, without values', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, (tx) =>
      applyLabelAssertions(
        tx,
        [
          { kind: 'tag', externalId: 'a', key: 'Champion' },
          { kind: 'tag', externalId: 'a', key: 'Helper' },
          { kind: 'segment', externalId: 'a', key: 'Champions' },
          { kind: 'custom', externalId: 'a', key: 'language', value: 'private-one' },
          { kind: 'custom', externalId: 'a', key: 'language', value: 'private-two' },
          { kind: 'custom', externalId: 'a', key: 'region', value: 'private-three' },
        ],
        new Map([['a', a.id]]),
      ),
    );
    const updated = await events(t, ws, 'member.updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]?.payload).toMatchObject({
      changed: ['custom_fields', 'segments', 'tags'],
      tags_added: ['Champion', 'Helper'],
      custom_fields: ['language', 'region'],
      segments_entered: [{ segment_id: expect.any(String), segment_name: 'Champions' }],
    });
    expect(JSON.stringify(updated)).not.toContain('private-');
  });

  it('announces a rename with both community-owned tag names', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'Helper' }));
    await t.db.tenant(ws, (tx) => updateTag(tx, { tag: 'Helper', name: 'Champion' }));
    expect(
      (await events(t, ws, 'member.updated')).some(
        (e) =>
          JSON.stringify(e.payload.tags_removed) === '["Helper"]' &&
          JSON.stringify(e.payload.tags_added) === '["Champion"]',
      ),
    ).toBe(true);
  });

  it('unions filter segment entries and departures per member', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: a.memberId, tag: 'champion' });
      for (const name of ['One', 'Two'])
        await createSegment(tx, {
          name,
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
        });
    });
    await t.db.tenant(ws, (tx) => untagMember(tx, { memberId: a.memberId, tag: 'champion' }));
    const departures = (await events(t, ws, 'member.updated')).filter(
      (e) => e.payload.segments_left,
    );
    expect(departures).toHaveLength(1);
    expect(departures[0]?.payload.segments_left).toHaveLength(2);
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'champion' }));
    expect(
      (await events(t, ws, 'member.updated')).some(
        (e) => (e.payload.segments_entered as unknown[])?.length === 2,
      ),
    ).toBe(true);
  });

  it('folds a tag change and the segment moves it causes into one member.updated (F-events-7)', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, async (tx) => {
      await createTag(tx, { name: 'vip' });
      await createSegment(tx, {
        name: 'VIPs',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['vip'] } },
      });
    });
    // Newest first: what one call added is the head of the list.
    const since = async (count: number) => {
      const all = await events(t, ws, 'member.updated');
      return all.slice(0, all.length - count);
    };
    const before = await countOf(t, ws, 'member.updated');
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'vip' }));
    const added = await since(before);
    expect(added).toHaveLength(1);
    expect(added[0]?.payload).toMatchObject({
      changed: ['segments', 'tags'],
      tags_added: ['vip'],
      segments_entered: [{ segment_id: expect.any(String), segment_name: 'VIPs' }],
    });
    const middle = await countOf(t, ws, 'member.updated');
    await t.db.tenant(ws, (tx) => untagMember(tx, { memberId: a.memberId, tag: 'vip' }));
    const removed = await since(middle);
    expect(removed).toHaveLength(1);
    expect(removed[0]?.payload).toMatchObject({
      changed: ['segments', 'tags'],
      tags_removed: ['vip'],
      segments_left: [{ segment_id: expect.any(String), segment_name: 'VIPs' }],
    });
    // A tag no filter reads is still announced, on its own.
    const last = await countOf(t, ws, 'member.updated');
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'plain' }));
    const plain = await since(last);
    expect(plain).toHaveLength(1);
    expect(plain[0]?.payload).toMatchObject({ changed: ['tags'], tags_added: ['plain'] });
  });

  it('clearing a custom value nobody wrote announces nothing, by hand or by import', async () => {
    const { ws, a } = await pair();
    await expect(
      t.db.tenant(ws, (tx) =>
        setCustomField(tx, { memberId: a.memberId, field: 'language', value: null }),
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.customFields).values({ key: 'language', name: 'Language' });
      await setCustomField(tx, { memberId: a.memberId, field: 'language', value: null });
    });
    await t.db.tenant(ws, (tx) =>
      applyLabelAssertions(
        tx,
        [{ kind: 'custom', externalId: 'a', key: 'region' }],
        new Map([['a', a.id]]),
      ),
    );
    expect(await countOf(t, ws, 'member.updated')).toBe(0);
    // A value that is there, cleared, is still a change.
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: a.memberId, field: 'language', value: 'Python' }),
    );
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: a.memberId, field: 'language', value: null }),
    );
    expect(await countOf(t, ws, 'member.updated')).toBe(2);
  });

  it('adding somebody to a segment they are already in announces nothing', async () => {
    const { ws, a } = await pair();
    const segment = await t.db.tenant(ws, (tx) => createSegment(tx, { name: 'Champions' }));
    await t.db.tenant(ws, (tx) =>
      addToSegment(tx, { segment: 'Champions', memberIds: [a.memberId] }),
    );
    expect(await countOf(t, ws, 'member.updated')).toBe(1);
    await t.db.tenant(ws, (tx) =>
      addToSegment(tx, { segment: 'Champions', memberIds: [a.memberId] }),
    );
    expect(await countOf(t, ws, 'member.updated')).toBe(1);
    expect((await events(t, ws, 'member.updated'))[0]?.payload.segments_entered).toEqual([
      { segment_id: segment.id, segment_name: 'Champions' },
    ]);
    await t.db.tenant(ws, (tx) =>
      removeFromSegment(tx, { segment: segment.id, memberIds: [a.memberId] }),
    );
    expect(
      (await events(t, ws, 'member.updated')).some(
        (e) =>
          JSON.stringify(e.payload.segments_left) ===
          JSON.stringify([{ segment_id: segment.id, segment_name: 'Champions' }]),
      ),
    ).toBe(true);
  });

  /**
   * ADR 0016's rule, as a shape rather than a promise: the event announcing an
   * erasure must not be a surviving copy of what was erased.
   */
  it('redact_member clears the entire retained payload including every delta field', async () => {
    const { ws, a } = await pair();
    const id = crypto.randomUUID();
    await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.updated',
        data: {
          member_id: a.memberId,
          changed: ['tags', 'segments', 'profile', 'custom_fields'],
          tags_added: ['Champion'],
          tags_removed: ['Helper'],
          tag_ids_added: [id],
          tag_ids_removed: [id],
          segments_entered: [{ segment_id: id, segment_name: 'Champions' }],
          segments_left: [{ segment_id: id, segment_name: 'Helpers' }],
          profile_fields: ['title'],
          custom_fields: ['language'],
        },
      }),
    );
    const before = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.updated')),
    );
    expect(before).toHaveLength(1);
    expect(before[0]?.payload.tags_added).toEqual(['Champion']);
    await redactMember(t.db, ws, { memberId: a.memberId, reason: 'erasure request' });
    const after = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.id, before[0]?.id as string)),
    );
    expect(after[0]?.redactedAt).not.toBeNull();
    expect(after[0]?.payload).toMatchObject({
      member_id: a.memberId,
      redacted_at: expect.any(String),
    });
    for (const key of [
      'tags_added',
      'tags_removed',
      'tag_ids_added',
      'tag_ids_removed',
      'segments_entered',
      'segments_left',
      'profile_fields',
      'custom_fields',
    ])
      expect(after[0]?.payload).not.toHaveProperty(key);
  });

  it('an erasure is one member.redacted carrying ids and nothing else', async () => {
    const { ws, a } = await pair();
    await redactMember(t.db, ws, { memberId: a.memberId, reason: 'erasure request' });
    const redacted = await events(t, ws, 'member.redacted');
    expect(redacted).toHaveLength(1);
    expect(Object.keys(redacted[0]?.payload ?? {}).sort()).toEqual([
      'event_id',
      'identity_ids',
      'member_id',
      'occurred_at',
      'specversion',
      'workspace_id',
    ]);
  });

  it('holds back addresses until the workspace turns them on', async () => {
    const { ws, itemId } = await pair();
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.memberProfiles).values({
        memberId: (await tx.select({ id: schema.members.id }).from(schema.members).limit(1))[0]
          ?.id as string,
        attrs: { name: 'Ada Lovelace', email: 'ada@acme.io' },
      });
    });
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' }),
    );
    const rendered = JSON.stringify(await events(t, ws));
    expect(rendered).not.toContain('ada@acme.io');
  });

  it.each([false, true])(
    'carries the city and country only with personal data on (on=%s, F-events-5)',
    async (on) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        if (on) await setEventsIncludePersonalData(tx, true);
        const connectionId = await seedConnection(tx, 'github');
        const ingestRunId = crypto.randomUUID();
        await tx
          .insert(schema.ingestRuns)
          .values({ id: ingestRunId, connectionId, kind: 'backfill' });
        const fragment = (field: 'name' | 'location_city' | 'location_country', value: string) => ({
          source: 'github' as const,
          connectionId,
          externalId: 'ines',
          observedAt: new Date().toISOString(),
          field,
          value,
          verified: false,
          ingestRunId,
        });
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [fragment('name', 'Ines Kovacs'), fragment('location_country', 'HU')],
          activities: [],
        });
        await recomputeProfiles(tx, 'all');
      });
      const memberId = (await events(t, ws, 'member.updated'))[0]?.payload.member_id as string;
      await t.db.tenant(ws, async (tx) => {
        await tx
          .insert(schema.profileOverrides)
          .values({ memberId, field: 'location_city', value: 'Budapest', actorType: 'user' });
        await recomputeProfiles(tx, [memberId]);
      });
      const updated = (await events(t, ws, 'member.updated')).find((e) =>
        (e.payload.profile_fields as string[] | undefined)?.includes('location_city'),
      );
      // The change is announced either way; only the value follows the switch.
      if (updated === undefined) throw new Error('no member.updated named location_city');
      const profile = (updated.payload as { profile?: Record<string, unknown> }).profile;
      expect(profile?.name).toBe('Ines Kovacs');
      if (on) {
        expect(profile).toMatchObject({ location_city: 'Budapest', location_country: 'HU' });
      } else {
        expect(profile).not.toHaveProperty('location_city');
        expect(profile).not.toHaveProperty('location_country');
        expect(JSON.stringify(updated)).not.toContain('Budapest');
      }
    },
  );
});

/**
 * The two properties the hooks are *for*, checked once each rather than per
 * call site: a change that rolls back takes its announcement with it, and the
 * switch that decides what an announcement may carry leaves a record of who
 * moved it.
 */
describe.skipIf(databaseUrl() === null)('the event a rollback takes with it', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * Driven through a real hook rather than through `recordEvent`, because the
   * property under test is that the hook is *inside* the caller's transaction
   * — a helper that opened its own would pass a test written against
   * `recordEvent` and fail here.
   */
  it('a merge that throws after the hook announces nothing', async () => {
    const ws = await seedWorkspace(t.system);
    const { itemId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, connectionId, { externalId: 'roll-a' });
      const b = await seedIdentity(tx, connectionId, { externalId: 'roll-b' });
      const [row] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a.id < b.id ? a.id : b.id,
          bIdentityId: a.id < b.id ? b.id : a.id,
          score: 0.8,
          logit: 1,
          breakdown: {},
          evidence: [],
          activityValue: 1,
          status: 'open',
        })
        .returning({ id: schema.reviewItems.id });
      return { itemId: (row as { id: string }).id };
    });

    const boom = new Error('the caller changed its mind');
    await expect(
      t.db.tenant(ws, async (tx) => {
        await resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge' });
        throw boom;
      }),
    ).rejects.toThrow(boom);

    expect(await countOf(t, ws, 'member.merged')).toBe(0);
    expect(await countOf(t, ws, 'review.item_decided')).toBe(0);
    // And the change itself is gone too, which is the other half of "together".
    const [item] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ status: schema.reviewItems.status })
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, itemId)),
    );
    expect(item?.status).toBe('open');
  });

  it('turning the personal-data switch on writes an audit row naming who did', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, {
        eventsIncludePersonalData: true,
        actor: { type: 'user', id: 'u-1' },
      }),
    );
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'settings.events_include_personal_data')),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorId).toBe('u-1');
    expect(rows[0]?.before).toEqual({ enabled: false });
    expect(rows[0]?.after).toEqual({ enabled: true });
  });

  it('writes no audit row when the switch did not move', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { eventsIncludePersonalData: false }));
    await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { replySlaHours: 8 }));
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'settings.events_include_personal_data')),
    );
    expect(rows).toHaveLength(0);
  });
});
