import { randomUUID } from 'node:crypto';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addIdentityFragment } from '../src/fragments.js';
import {
  addToSegment,
  createSegment,
  listAudit,
  loadReviewQueue,
  redactMember,
  resolveReviewItem,
  resolveReviewItems,
  tagMember,
  undoGroup,
} from '../src/index.js';

const actor = { type: 'user' as const, id: 'batch-reviewer' };

describe.skipIf(databaseUrl() === null)('review batches and previews', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function pair(tx: TenantTx, score = 0.95, createdAt = new Date()) {
    const connection = await seedConnection(tx, 'github');
    const otherConnection = await seedConnection(tx, 'github');
    const a = await seedIdentity(tx, connection, { activity: 2 });
    const b = await seedIdentity(tx, otherConnection);
    const [x, y] = [a.id, b.id].sort() as [string, string];
    const [item] = await tx
      .insert(schema.reviewItems)
      .values({
        aIdentityId: x,
        bIdentityId: y,
        score,
        logit: 2,
        breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
        createdAt,
      })
      .returning({ id: schema.reviewItems.id });
    if (!item) throw new Error('missing seeded review item');
    return { id: item.id, a, b, connection, otherConnection };
  }
  it('refuses a duplicate review item before deciding it under two UUID spellings', async () => {
    const ws = await seedWorkspace(t.system);
    const { id } = await t.db.tenant(ws, (tx) => pair(tx));
    await expect(
      t.db.tenant(ws, (tx) =>
        resolveReviewItems(tx, {
          ids: [id, id.toUpperCase()],
          decision: 'merge',
          actor,
        }),
      ),
    ).rejects.toThrow(/distinct review item ids/);
  });

  const state = (tx: TenantTx) =>
    tx.execute(sql`select
    (select count(*) from links) as links,
    (select count(*) from audit_events) as audits,
    (select count(*) from outbound_events) as events,
    (select count(*) from match_decisions) as decisions,
    (select count(*) from segment_memberships) as memberships,
    (select count(*) from negative_assertions) as negatives,
    (select jsonb_agg(jsonb_build_array(id, status, merged_into) order by id) from members) as members,
    (select jsonb_agg(jsonb_build_array(id, member_id) order by id) from identities) as identities,
    (select jsonb_agg(jsonb_build_array(id, status) order by id) from review_items) as review,
    (select jsonb_agg(jsonb_build_array(member_id, version, attrs) order by member_id) from member_profiles) as profiles`);

  it('filters exclusive score bounds and either connection, paging independently of the global oldest open date', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const old = await pair(tx, 0.4, new Date('2026-01-01T00:00:00Z'));
      const high = await pair(tx);
      const low = await pair(tx, 0.94);
      expect((await loadReviewQueue(tx, { maxScore: 0.95 })).items.map((i) => i.id)).toEqual([
        low.id,
        old.id,
      ]);
      for (const connection of [high.connection, high.otherConnection]) {
        const queue = await loadReviewQueue(tx, { connection, minScore: 0.95, limit: 1 });
        expect(queue.total).toBe(1);
        expect(queue.items[0]?.id).toBe(high.id);
        expect(queue.items[0]?.createdAt).toEqual(expect.any(String));
        expect(queue.oldestOpenAt).toBe('2026-01-01T00:00:00.000Z');
      }
      expect(
        (await loadReviewQueue(tx, { maxScore: 0.95, offset: 1, limit: 1 })).items[0]?.id,
      ).toBe(old.id);
      expect((await loadReviewQueue(tx, { connection: randomUUID() })).total).toBe(0);
      expect((await loadReviewQueue(tx, { status: 'rejected' })).oldestOpenAt).toBe(
        '2026-01-01T00:00:00.000Z',
      );
    });
    const empty = await seedWorkspace(t.system);
    expect((await t.db.tenant(empty, (tx) => loadReviewQueue(tx))).oldestOpenAt).toBeNull();
  });

  it('returns an actual merge preview, including adopted segments, and rolls back every write', async () => {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const p = await pair(tx);
      const segment = await createSegment(tx, { name: 'Regulars' });
      await addToSegment(tx, { segment: segment.id, memberIds: [p.b.memberId], actor });
      return { p, segment };
    });
    const before = await t.db.tenant(ws, state);
    const preview = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: fixture.p.id, decision: 'merge', dryRun: true, actor }),
    );
    expect(preview).toMatchObject({ dryRun: true, auditIds: [], profilesRebuilt: 0 });
    expect(preview.linkId).toBeUndefined();
    expect(preview.negativeGroupId).toBeUndefined();
    expect(preview.preview).toMatchObject({
      member: { name: 'Unnamed member', sources: ['github'] },
      segments: {
        entered: [{ id: fixture.segment.id, name: 'Regulars', before: 1, after: 1 }],
        left: [],
      },
    });
    expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    const result = await t.db.tenant(ws, (tx) =>
      resolveReviewItems(tx, { ids: [fixture.p.id], decision: 'merge', dryRun: true, actor }),
    );
    expect(result).toMatchObject({
      dryRun: true,
      auditIds: [],
      memberIdsChanged: [],
      profilesRebuilt: 0,
    });
    expect(result.decided[0]).toMatchObject({ dryRun: true, auditIds: [] });
    expect(result.decided[0]?.linkId).toBeUndefined();
    expect(result.groupId).toBeUndefined();
    expect(result.preview).toEqual([{ id: fixture.p.id, preview: preview.preview }]);
    expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
  });

  it('previews filter entries/departures with community counts and groups automatic status audits', async () => {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const p = await pair(tx);
      const staff = await seedIdentity(tx, p.connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team', actor });
      const left = await createSegment(tx, {
        name: 'One account',
        definition: { filter: { field: 'contact.identity_count', op: 'eq', value: 1 } },
      });
      const entered = await createSegment(tx, {
        name: 'Many accounts',
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 2 } },
        statuses: [
          {
            key: 'active',
            label: 'Active',
            tone: 'healthy',
            filter: { field: 'contact.identity_count', op: 'gte', value: 2 },
          },
        ],
      });
      return { p, left, entered };
    });
    const preview = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: fixture.p.id, decision: 'merge', dryRun: true }),
    );
    expect(preview.preview?.segments).toEqual({
      entered: [{ id: fixture.entered.id, name: 'Many accounts', before: 0, after: 1 }],
      left: [{ id: fixture.left.id, name: 'One account', before: 2, after: 0 }],
    });
    const result = await t.db.tenant(ws, (tx) =>
      resolveReviewItems(tx, { ids: [fixture.p.id], decision: 'merge', actor }),
    );
    const audits = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.groupId, result.groupId as string)),
    );
    expect(audits.some((row) => row.action === 'segment.member_status_changed')).toBe(true);
  });

  it.each([true, false])(
    'previews absorbed-only segment membership when the result remains=%s',
    async (remains) => {
      const ws = await seedWorkspace(t.system);
      const fixture = await t.db.tenant(ws, async (tx) => {
        const p = await pair(tx);
        await tx.insert(schema.memberProfiles).values({
          memberId: p.b.memberId,
          attrs: { name: ['Losing member'] },
        });
        const segment = await createSegment(tx, {
          name: 'Losing single account',
          ...(remains
            ? {}
            : {
                definition: {
                  filter: {
                    all: [
                      { field: 'contact.name', op: 'contains', value: 'Losing' },
                      { field: 'contact.identity_count', op: 'eq', value: 1 },
                    ],
                  },
                },
              }),
        });
        if (remains)
          await addToSegment(tx, { segment: segment.id, memberIds: [p.b.memberId], actor });
        return { p, segment };
      });
      const before = await t.db.tenant(ws, state);
      const preview = await t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: fixture.p.id, decision: 'merge', dryRun: true }),
      );
      const change = {
        id: fixture.segment.id,
        name: fixture.segment.name,
        before: 1,
        after: remains ? 1 : 0,
      };
      expect(preview.preview?.segments).toEqual({
        entered: remains ? [change] : [],
        left: remains ? [] : [change],
      });
      expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
      await t.db.tenant(ws, async (tx) => {
        await resolveReviewItem(tx, { reviewItemId: fixture.p.id, decision: 'merge' });
        const memberships = await tx
          .select()
          .from(schema.segmentMemberships)
          .where(
            and(
              eq(schema.segmentMemberships.segmentId, fixture.segment.id),
              isNull(schema.segmentMemberships.leftAt),
            ),
          );
        expect(memberships.map((row) => row.memberId)).toEqual(
          remains ? [fixture.p.a.memberId] : [],
        );
      });
    },
  );

  it.each([true, false])(
    'fully reverses merge groups with allowRelink=%s, including derived audit rows',
    async (allowRelink) => {
      const ws = await seedWorkspace(t.system);
      const pairs = await t.db.tenant(ws, async (tx) => {
        const pairs = [await pair(tx), await pair(tx)];
        const segment = await createSegment(tx, { name: 'Adopted' });
        await addToSegment(tx, {
          segment: segment.id,
          memberIds: pairs.map((p) => p.b.memberId),
          actor,
        });
        return pairs;
      });
      const initial = await t.db.tenant(ws, (tx) =>
        tx.select({ id: schema.auditEvents.id }).from(schema.auditEvents),
      );
      const batch = await t.db.tenant(ws, (tx) =>
        resolveReviewItems(tx, { ids: pairs.map((p) => p.id), decision: 'merge', actor }),
      );
      expect(batch.decided).toHaveLength(2);
      expect(batch.memberIdsChanged).toHaveLength(4);
      expect(batch.profilesRebuilt).toBe(2);
      await t.db.tenant(ws, async (tx) => {
        const audits = (await tx.select().from(schema.auditEvents)).filter(
          (row) => !initial.some((old) => old.id === row.id),
        );
        expect(audits.some((row) => row.action === 'member.labels_adopted')).toBe(true);
        expect(new Set(audits.map((row) => row.groupId))).toEqual(new Set([batch.groupId]));
        expect(new Set(batch.auditIds)).toEqual(new Set(audits.map((row) => row.id)));
      });
      const undone = await t.db.tenant(ws, (tx) =>
        undoGroup(tx, batch.groupId as string, { by: actor, allowRelink }),
      );
      expect(undone.removed).toBe(2);
      if (allowRelink)
        expect(
          (await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { status: 'open' }))).items
            .map((item) => item.id)
            .sort(),
        ).toEqual(pairs.map((pair) => pair.id).sort());
      await t.db.tenant(ws, async (tx) => {
        expect(
          await tx.select().from(schema.links).where(isNull(schema.links.removedAt)),
        ).toHaveLength(0);
        expect(
          await tx
            .select()
            .from(schema.negativeAssertions)
            .where(isNull(schema.negativeAssertions.revokedAt)),
        ).toHaveLength(allowRelink ? 0 : 2);
        for (const p of pairs) {
          const rows = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(inArray(schema.identities.id, [p.a.id, p.b.id]));
          expect(new Set(rows.map((row) => row.memberId)).size).toBe(2);
        }
      });
    },
  );

  it('counts real generic accounts but excludes profile fragments from both previews', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { id, a, b } = await pair(tx);
      for (const source of ['manual', 'api:local', 'enrichment:pdl'])
        await addIdentityFragment(tx, {
          memberId: a.memberId,
          source,
          field: 'title',
          value: 'Organizer',
        });
      const preview = () =>
        resolveReviewItem(tx, { reviewItemId: id, decision: 'merge', dryRun: true });
      expect((await preview()).preview?.member.sources).toEqual(['github']);
      await tx.insert(schema.identities).values({
        connectionId: await seedConnection(tx, 'generic'),
        sourceKind: 'generic',
        externalId: 'real',
        memberId: b.memberId,
      });
      const expected = ['github', 'generic'];
      expect((await preview()).preview?.member.sources).toEqual(expected);
      const batch = await resolveReviewItems(tx, { ids: [id], decision: 'merge', dryRun: true });
      expect(batch.preview?.[0]?.preview.member.sources).toEqual(expected);
    });
  });

  it('reverses only current skips and keeps each reversal discoverable in audit history', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const first = await pair(tx);
      const later = await pair(tx);
      const now = new Date();
      const batch = await resolveReviewItems(tx, {
        ids: [first.id, later.id],
        decision: 'skip',
        actor,
        now,
      });
      if (!batch.groupId) throw new Error('skip batch missing group');
      await resolveReviewItem(tx, { reviewItemId: later.id, decision: 'not_same', actor });
      const undo = (id: string) => undoGroup(tx, id, { by: actor, now });
      const read = async (id: string) =>
        (await tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.id, id)))[0];
      const reversed = await undo(batch.groupId);
      expect(reversed).toMatchObject({ reviewsChanged: 1, skippedReviewItemIds: [later.id] });
      expect(await read(first.id)).toMatchObject({ status: 'open', skippedAtScore: null });
      expect(await read(later.id)).toMatchObject({ status: 'rejected' });
      const history = (await listAudit(tx, { limit: 50 })).events;
      const original = history.find(
        (e) => e.groupId === batch.groupId && e.subjects.reviewItemId === first.id,
      );
      expect(original?.id).toBe(batch.decided[0]?.auditIds[0]);
      expect(history.find((e) => e.groupId === reversed.groupId)).toMatchObject({
        action: 'review.skip_undone',
        undoOf: original?.id,
      });
      const redo = await undo(reversed.groupId);
      expect(await read(first.id)).toMatchObject({ status: 'skipped', skippedAtScore: 0.95 });
      expect(await undo(batch.groupId)).toMatchObject({ unchanged: true, reviewsChanged: 0 });
      expect((await read(first.id))?.status).toBe('skipped');
      expect((await undo(redo.groupId)).reviewsChanged).toBe(1);
      expect((await read(first.id))?.status).toBe('open');
      await resolveReviewItem(tx, { reviewItemId: first.id, decision: 'skip', actor, now });
      expect((await undo(batch.groupId)).unchanged).toBe(true);
      expect((await read(first.id))?.status).toBe('skipped');
    });
  });

  it('leaves a skipped pair alone after an account is erased', async () => {
    const ws = await seedWorkspace(t.system);
    const p = await t.db.tenant(ws, (tx) => pair(tx));
    const batch = await t.db.tenant(ws, (tx) =>
      resolveReviewItems(tx, { ids: [p.id], decision: 'skip', actor }),
    );
    await redactMember(t.db, ws, { memberId: p.a.memberId, reason: 'Erasure request' });
    const result = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, batch.groupId as string, { by: actor }),
    );
    expect(result).toMatchObject({ unchanged: true, skippedReviewItemIds: [p.id] });
  });

  it('leaves a skip alone once other accounts of the two members are said to differ', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const p = await pair(tx);
      const other = await seedIdentity(tx, p.connection);
      await link(tx, p.a.id, other.id, linkMeta());
      const batch = await resolveReviewItems(tx, { ids: [p.id], decision: 'skip', actor });
      const [aIdentityId, bIdentityId] = [other.id, p.b.id].sort() as [string, string];
      await tx
        .insert(schema.negativeAssertions)
        .values({ aIdentityId, bIdentityId, authorType: 'user', groupId: randomUUID() });
      expect(await undoGroup(tx, batch.groupId as string, { by: actor })).toMatchObject({
        unchanged: true,
        skippedReviewItemIds: [p.id],
      });
    });
  });

  it('reads only the pair’s own assertions when it reverses a skip', async () => {
    const ws = await seedWorkspace(t.system);
    const batch = await t.db.tenant(ws, async (tx) => {
      const p = await pair(tx);
      await tx.execute(sql`with m as (
          insert into members(id) select gen_random_uuid() from generate_series(1,5001) returning id
        ) insert into identities(connection_id,source_kind,external_id,member_id)
          select ${p.connection}::uuid,'github','other-'||id,id from m`);
      await tx.execute(sql`insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
        select least(a,b),greatest(a,b),'user',gen_random_uuid() from (
          select id a, lead(id) over (order by id) b from identities where external_id like 'other-%'
        ) pairs where b is not null`);
      return resolveReviewItems(tx, { ids: [p.id], decision: 'skip', actor });
    });
    await t.superuser.query('analyze identities; analyze negative_assertions');
    await t.db.tenant(ws, async (tx) => {
      expect((await undoGroup(tx, batch.groupId as string, { by: actor })).reviewsChanged).toBe(1);
      const { rows } = await tx.execute<{ read: number }>(sql`
        select (seq_tup_read + coalesce(idx_tup_fetch, 0))::int as read
        from pg_stat_xact_user_tables where relname = 'negative_assertions'`);
      expect(rows[0]?.read).toBeLessThan(100);
    });
  });

  it.each(['not_same', 'skip'] as const)(
    'rolls back %s dry runs without a merge preview',
    async (decision) => {
      const ws = await seedWorkspace(t.system);
      const p = await t.db.tenant(ws, (tx) => pair(tx));
      const before = await t.db.tenant(ws, state);
      const single = await t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: p.id, decision, dryRun: true }),
      );
      expect(single).toMatchObject({ dryRun: true, auditIds: [], profilesRebuilt: 0 });
      expect(single.negativeGroupId).toBeUndefined();
      expect(single.preview).toBeUndefined();
      const batch = await t.db.tenant(ws, (tx) =>
        resolveReviewItems(tx, { ids: [p.id], decision, dryRun: true }),
      );
      expect(batch.groupId).toBeUndefined();
      expect(batch.preview).toBeUndefined();
      expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    },
  );

  it('revokes a not_same group, and repeated decisions add no assertions or audit group', async () => {
    const ws = await seedWorkspace(t.system);
    const pairs = await t.db.tenant(ws, async (tx) => [await pair(tx), await pair(tx)]);
    const input = { ids: pairs.map((p) => p.id), decision: 'not_same' as const, actor };
    const batch = await t.db.tenant(ws, (tx) => resolveReviewItems(tx, input));
    const repeat = await t.db.tenant(ws, (tx) => resolveReviewItems(tx, input));
    expect(repeat.decided.every((row) => row.alreadyDecided)).toBe(true);
    expect(repeat.auditIds).toEqual([]);
    expect(repeat.groupId).toBeUndefined();
    expect(batch.decided.every((row) => row.negativeGroupId === batch.groupId)).toBe(true);
    const undoActor = { type: 'user' as const, id: 'another-reviewer' };
    const reason = 'The rejection was mistaken';
    const originals = await t.db.tenant(ws, (tx) => tx.select().from(schema.negativeAssertions));
    const undone = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, batch.groupId as string, { by: undoActor, reason }),
    );
    expect(undone.revoked).toBe(2);
    expect(
      await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.negativeAssertions)
          .where(isNull(schema.negativeAssertions.revokedAt)),
      ),
    ).toHaveLength(0);
    const audits = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.groupId, undone.groupId)),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: undoActor.type,
      actorId: undoActor.id,
      action: 'negative_assertion.revoked',
      reason,
      subjects: { assertionIds: expect.arrayContaining(originals.map((row) => row.id)) },
      before: { active: 2 },
      after: { active: 0 },
    });
    const restored = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, undone.groupId, { by: actor, reason: 'They are different people' }),
    );
    const restoredRows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.negativeAssertions)
        .where(isNull(schema.negativeAssertions.revokedAt)),
    );
    expect(restoredRows).toHaveLength(2);
    expect(new Set(restoredRows.map((row) => row.groupId))).toEqual(new Set([restored.groupId]));
    expect(restoredRows.every((row) => !originals.some((old) => old.id === row.id))).toBe(true);
    const restoredAudits = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.groupId, restored.groupId)),
    );
    expect(restoredAudits).toHaveLength(1);
    expect(restoredAudits[0]).toMatchObject({
      action: 'negative_assertion.added',
      undoOf: audits[0]?.id,
      actorId: actor.id,
      reason: 'They are different people',
      subjects: { assertionIds: expect.arrayContaining(restoredRows.map((row) => row.id)) },
    });
    const again = await t.db.tenant(ws, (tx) => undoGroup(tx, restored.groupId, { by: undoActor }));
    expect(again.revoked).toBe(2);
  });

  it('previews and merges nine accounts in a review batch without the automatic matcher cap', async () => {
    const ws = await seedWorkspace(t.system);
    const { large, good } = await t.db.tenant(ws, async (tx) => {
      const large = await pair(tx);
      for (let i = 0; i < 7; i++) {
        const extra = await seedIdentity(tx, large.connection);
        await link(tx, large.a.id, extra.id, linkMeta());
      }
      return { large, good: await pair(tx) };
    });
    const before = await t.db.tenant(ws, state);
    const preview = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: large.id, decision: 'merge', dryRun: true }),
    );
    expect(preview.preview).toBeDefined();
    expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    const batch = await t.db.tenant(ws, (tx) =>
      resolveReviewItems(tx, { ids: [large.id, good.id], decision: 'merge' }),
    );
    expect(batch.refused).toEqual([]);
    expect(batch.decided.map((row) => row.reviewItemId)).toEqual([large.id, good.id]);
    const accounts = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.identities)
        .where(inArray(schema.identities.connectionId, [large.connection, large.otherConnection])),
    );
    expect(accounts).toHaveLength(9);
    expect(new Set(accounts.map((row) => row.memberId)).size).toBe(1);
  });

  it.each(['merged', 'erased'] as const)(
    'refuses assertion restoration after an endpoint is %s without partial writes',
    async (changed) => {
      const ws = await seedWorkspace(t.system);
      const p = await t.db.tenant(ws, (tx) => pair(tx));
      const batch = await t.db.tenant(ws, (tx) =>
        resolveReviewItems(tx, { ids: [p.id], decision: 'not_same', actor }),
      );
      const undone = await t.db.tenant(ws, (tx) =>
        undoGroup(tx, batch.groupId as string, { by: actor }),
      );
      if (changed === 'merged') {
        await t.db.tenant(ws, (tx) => link(tx, p.a.id, p.b.id, linkMeta()));
      } else {
        await redactMember(t.db, ws, { memberId: p.a.memberId, reason: 'Erasure request' });
      }
      const before = await t.db.tenant(ws, state);
      await expect(
        t.db.tenant(ws, (tx) => undoGroup(tx, undone.groupId, { by: actor })),
      ).rejects.toThrow(changed === 'merged' ? /now merged/ : /erased/);
      expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    },
  );

  it('contains expected refusals, protects other tenants and rolls back the whole batch on unexpected failure', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const foreign = await t.db.tenant(other, (tx) => pair(tx));
    const [denied, good, failed] = await t.db.tenant(ws, async (tx) => [
      await pair(tx),
      await pair(tx),
      await pair(tx),
    ]);
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: denied.id, decision: 'not_same' }),
    );
    const input = { ids: [denied.id, foreign.id, good.id], decision: 'merge' as const, actor };
    const before = await t.db.tenant(ws, state);
    const dry = await t.db.tenant(ws, (tx) => resolveReviewItems(tx, { ...input, dryRun: true }));
    expect(dry.refused.map((row) => row.code)).toEqual(['CONFLICT', 'NOT_FOUND']);
    expect(dry.decided).toHaveLength(1);
    expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    // A trigger failure after the first successful item must not commit it.
    await t.superuser.query(
      `create function fail_review_batch() returns trigger language plpgsql as $$ begin if new.review_item_id = '${failed.id}' then raise exception 'simulated database failure'; end if; return new; end $$; create trigger fail_review_batch before insert on match_decisions for each row execute function fail_review_batch()`,
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        resolveReviewItems(tx, { ids: [good.id, failed.id], decision: 'skip' }),
      ),
    ).rejects.toThrow();
    expect((await t.db.tenant(ws, state)).rows).toEqual(before.rows);
    await t.superuser.query(
      'drop trigger fail_review_batch on match_decisions; drop function fail_review_batch()',
    );
    const live = await t.db.tenant(ws, (tx) => resolveReviewItems(tx, input));
    expect(live.refused).toEqual(dry.refused);
    expect(live.decided).toHaveLength(1);
    expect(
      await t.db.tenant(other, (tx) =>
        tx
          .select()
          .from(schema.reviewItems)
          .where(and(eq(schema.reviewItems.id, foreign.id), eq(schema.reviewItems.status, 'open'))),
      ),
    ).toHaveLength(1);
  });
});
