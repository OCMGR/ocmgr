// What really happened to a person must count, also beside a merge or an undo.

import { link, schema, type TenantTx } from '@ocmgr/db';
import { FAKE_ENV } from '@ocmgr/judgment';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  addToSegment,
  createSegment,
  createTag,
  evaluateJudgment,
  getSegmentMemberStatus,
  ingest,
  matchIdentities,
  mergeMembers,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
  removeFromSegment,
  resolveReviewItem,
  segmentHistoryFor,
  splitMemberIdentity,
  sweepSegmentRoutes,
  tagMember,
  tagMembers,
  unmergeLink,
  updateSegment,
} from '../src/index.js';
import { saveOutcome, saveOutcomeInput } from '../src/outcomes.js';

const tags = (...value: string[]) => ({
  field: 'contact.tags' as const,
  op: 'any_of' as const,
  value,
});
const active = { filter: { all: [tags('red'), { not: tags('blocked') }] } };
const merge = async (tx: TenantTx, from: string, to: string, now?: Date) => {
  const r = await mergeMembers(tx, {
    memberId: to,
    otherMemberId: from,
    actor: userActor,
    reason: 'same',
    ...(now ? { now } : {}),
  });
  expect(r.memberId).toBe(to);
  if (!r.linkId) throw new Error('Expected a merge');
  return r.linkId;
};
const undo = (tx: TenantTx, id: string) =>
  unmergeLink(tx, id, { by: userActor, allowPinned: true, reason: 'separate' });
const people = async (tx: TenantTx) => {
  const conn = await seedConnection(tx);
  const person = (day: number) =>
    seedIdentity(tx, conn, {
      memberCreatedAt: new Date(Date.UTC(2020, 0, day)),
    });
  const a = await person(3),
    b = await person(2),
    c = await person(1);
  for (const name of ['red', 'blue', 'blocked']) await createTag(tx, { name });
  return { a, b, c };
};
const watch = async (tx: TenantTx, segment: string, event = 'segment.entered') => {
  // Earlier entrants in these tests have become tombstones by the sweep.
  await tx.execute(sql`insert into routing_rules
    (created_at,name,event_types,destination_connection_id,destination_channel_id,segment_id)
    select clock_timestamp()-interval '1 minute','notify',array[${event}::text],id,'C1',${segment}::uuid
    from connections limit 1`);
  if (event === 'segment.entered')
    await saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Observe',
        request_key: 'observe-377',
        state: 'active',
        definition: { start: 'segment', startSegment: segment, goal: 'contribution', hours: 24 },
      }),
    );
};
const checkEntry = async (tx: TenantTx, id: string, who: string, tie = false) => {
  expect((await getSegmentMemberStatus(tx, { segment: id, memberId: who })).member).toBe(true);
  const rows =
    await tx.execute(sql`select entered_reason ? 'since' as carried from segment_memberships
    where segment_id=${id} and member_id=${who} and left_at is null`);
  expect.soft(rows.rows).toEqual([{ carried: false }]);
  expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
  expect.soft(await tx.select().from(schema.outcomeCases)).toMatchObject([{ memberId: who }]);
  const cards = await sweepSegmentRoutes(tx, {});
  // At sweep time both events have an ambiguous endpoint. Neither can be dropped.
  expect(cards).toHaveLength(tie ? 2 : 1);
};
const pending = async (tx: TenantTx, member: string) =>
  (await tx.execute(sql`select id from segment_memberships where pending_for=${member}`)).rows;

describe.skipIf(databaseUrl() === null)('real segment changes around merges', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const scenario = async (fn: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), fn);

  it('a real explicit removal ends the incoming transfer even before the matcher rebuild', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await link(tx, a.id, b.id, linkMeta());
      const edit = { segment: id, memberIds: [b.memberId] };
      expect(await removeFromSegment(tx, edit)).toMatchObject({ removed: 1, stillMatched: [] });
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      expect.soft(await pending(tx, b.memberId)).toEqual([]);
      await watch(tx, id);
      await addToSegment(tx, edit);
      await checkEntry(tx, id, b.memberId);
    }));

  it.each(['undo', 'split'])('a departure on intermediate B breaks the stay on %s', (how) =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await merge(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      await merge(tx, b.memberId, c.memberId);
      await watch(tx, id);
      if (how === 'undo') await undo(tx, first);
      else
        await splitMemberIdentity(tx, a.id, {
          by: userActor,
          allowPinned: true,
          reason: 'separate',
        });
      expect(await memberOf(tx, b.id)).toBe(c.memberId);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }),
  );

  it('a merge after a deferred edit cannot transfer the previous filter result', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Colour',
        definition: { filter: tags('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await tx.execute(sql`insert into members select from generate_series(1,2001)`);
      await updateSegment(tx, { segment: id, definition: { filter: tags('blue') } });
      await watch(tx, id);
      await merge(tx, a.memberId, b.memberId);
      await checkEntry(tx, id, b.memberId);
    }));

  it('undo cannot revive a transfer belonging only to the old definition', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      for (const tag of ['red', 'blue']) await tagMember(tx, { memberId: a.memberId, tag });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await merge(tx, a.memberId, b.memberId);
      await updateSegment(tx, { segment: id, definition: {} });
      await updateSegment(tx, {
        segment: id,
        definition: { filter: { all: [tags('blue'), { not: tags('blocked') }] } },
      });
      await watch(tx, id);
      await undo(tx, first);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }));

  it('a real event in the same millisecond as a transfer is eligible', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Red', definition: { filter: tags('red') } });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await watch(tx, id);
      const stamp = await tx.execute<{ at: string }>(
        sql`select (clock_timestamp()+interval '1 second')::text at`,
      );
      const now = new Date(stamp.rows[0]?.at ?? '');
      await merge(tx, a.memberId, b.memberId, now);
      for (const remove of [true, false])
        await tagMembers(tx, { memberIds: [b.memberId], tag: 'red', remove, now });
      await checkEntry(tx, id, b.memberId, true);
    }));

  it('an override using another representative does not leave the pair labelled different', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const source of ['csv', 'slack'] as const) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const fragment = (field: 'name' | 'email' | 'handle', value: string) => ({
          source,
          connectionId,
          externalId: source === 'csv' ? 'ada' : 'U-ada',
          field,
          value,
          verified: false,
          observedAt: '2026-09-01T00:00:00.000Z',
          ingestRunId,
        });
        await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            fragment('handle', 'ada'),
            fragment('name', 'Ada Lovelace'),
            fragment('email', 'ada@ada.example'),
          ],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const [item] = await tx.select().from(schema.reviewItems);
      if (!item) throw new Error('Expected a review');
      const accepted = await resolveReviewItem(tx, {
        reviewItemId: item.id,
        decision: 'merge',
        actor: userActor,
      });
      if (!accepted.linkId) throw new Error('Expected an accepted pair');
      await undo(tx, accepted.linkId);
      const c = await seedIdentity(tx, await seedConnection(tx), {
        memberCreatedAt: new Date('2020-01-01'),
      });
      await merge(tx, await memberOf(tx, item.aIdentityId), c.memberId);
      const r = await mergeMembers(tx, {
        memberId: c.memberId,
        otherMemberId: await memberOf(tx, item.bIdentityId),
        overrideAssertion: true,
        actor: userActor,
        reason: 'verified',
      });
      expect(r.assertionsRevoked).toBeGreaterThan(0);
      expect(await memberOf(tx, item.aIdentityId)).toBe(await memberOf(tx, item.bIdentityId));
    });
    const report = await evaluateJudgment(
      t.db,
      ws,
      { provider: 'fake' },
      { env: { [FAKE_ENV]: '1' } },
    );
    expect(report.labels).toEqual({ same: 1, different: 0 });
  });

  // Already counted as a departure on main. This checks both undos, beyond the date limitation.
  it('undoing the last of two independent transfers does not announce a departure', () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: tags('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      const first = await merge(tx, a.memberId, c.memberId);
      const second = await merge(tx, b.memberId, c.memberId);
      await undo(tx, first);
      await watch(tx, id, 'segment.left');
      await undo(tx, second);
      expect.soft((await segmentHistoryFor(tx, id)).totals.left).toBe(0);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
    }));

  it('erasure itself retires the dirty incoming mark without depending on a later sweep', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const { a, b } = await people(tx);
      await createSegment(tx, { name: 'Red', definition: { filter: tags('red') } });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await link(tx, a.id, b.id, linkMeta());
      expect(await pending(tx, b.memberId)).toHaveLength(1);
      return b.memberId;
    });
    await redactMember(t.db, ws, { memberId, actor: userActor, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      expect(await pending(tx, memberId)).toEqual([]);
    });
  });

  it('a merge after soft deletion never schedules the deleted filter', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Red', definition: { filter: tags('red') } });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tx.execute(sql`update segments set deleted_at=clock_timestamp() where id=${id}`);
      await link(tx, a.id, b.id, linkMeta());
      expect(await pending(tx, b.memberId)).toEqual([]);
      expect(
        (
          await tx.execute(sql`select left_at is not null as closed, left_reason as reason
        from segment_memberships where segment_id=${id} and member_id=${a.memberId}`)
        ).rows,
      ).toEqual([{ closed: true, reason: { by: 'merged', into: b.memberId } }]);
    }));
});
