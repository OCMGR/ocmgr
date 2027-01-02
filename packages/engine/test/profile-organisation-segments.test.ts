import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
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
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import {
  DEFERRED_FILTER_AT,
  INLINE_MEMBER_LIMIT,
  refreshSegment,
} from '../src/segment-membership.js';
import { addToSegment, createSegment } from '../src/segments.js';

describe.skipIf(databaseUrl() === null)('profile changes affecting coworkers segments', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('announces every affected member entering and leaving when an organisation count changes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const identity = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [identity.memberId]);
        return identity;
      };
      const a = await seed('a@coworkers.example');
      const segment = await createSegment(tx, {
        name: 'Two coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'eq', value: 2 } },
      });
      const open = async () =>
        (
          await tx.execute<{ member_id: string }>(sql`
            select member_id from segment_memberships
            where segment_id = ${segment.id}::uuid and left_at is null order by member_id
          `)
        ).rows.map((row) => row.member_id);
      expect(await open()).toEqual([]);
      const b = await seed('b@coworkers.example');
      expect(await open()).toEqual([a.memberId, b.memberId].sort());
      const entered = await tx.execute<{ member_id: string }>(sql`
        select payload->>'member_id' as member_id from outbound_events
        where topic = 'segment.member_entered' and payload->>'segment_id' = ${segment.id}
        order by payload->>'member_id'
      `);
      expect(entered.rows.map((row) => row.member_id)).toEqual([a.memberId, b.memberId].sort());

      const c = await seed('c@coworkers.example');
      expect(await open()).toEqual([]);
      const merged = await mergeMembers(tx, {
        memberId: b.memberId,
        otherMemberId: c.memberId,
        reason: 'These two source accounts belong to one person',
      });
      expect(await open()).toEqual([a.memberId, merged.memberId].sort());
      const transitions = async () =>
        (
          await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from outbound_events
            where topic in ('segment.member_entered', 'segment.member_left')
              and payload->>'segment_id' = ${segment.id}
          `)
        ).rows[0]?.n;
      const before = await transitions();
      await recomputeProfiles(tx, [merged.memberId]);
      expect(await transitions()).toBe(before);
    });
  });

  it('brings back a coworker looked at while an erasure hid the organisation', async () => {
    // An erasure hides its person's organisations until its second transaction
    // has recounted them. A coworker whose own update lands in between leaves
    // the segment, and the count that comes back is the one there was before.
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const { id: identityId, memberId } = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [memberId]);
        return memberId;
      };
      const held = await seed('held@hidden.example');
      const coworker = await seed('coworker@hidden.example');
      const segment = await createSegment(tx, {
        name: 'Hidden employer',
        definition: { filter: { field: 'organisation.member_count', op: 'eq', value: 2 } },
      });
      const open = async () =>
        (
          await tx.execute<{ member_id: string }>(sql`
            select member_id from segment_memberships
            where segment_id = ${segment.id}::uuid and left_at is null
          `)
        ).rows.map((row) => row.member_id);
      expect((await open()).sort()).toEqual([held, coworker].sort());
      await tx.execute(sql`
        update organisation_members set erasure_pending = true where member_id = ${held}::uuid
      `);
      await recomputeProfiles(tx, [coworker]);
      expect(await open()).not.toContain(coworker);
      await recomputeProfiles(tx, [held]);
      expect((await open()).sort()).toEqual([held, coworker].sort());
    });
  });

  it('moves a coworker when the headcount changes while two erasures hide the organisation', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const { id: identityId, memberId } = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [memberId]);
        return memberId;
      };
      const first = await seed('first@twice.example');
      const second = await seed('second@twice.example');
      const coworker = await seed('coworker@twice.example');
      const segment = await createSegment(tx, {
        name: 'Twice held employer',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 3 } },
      });
      const stays = async () =>
        (
          await tx.execute<{ left: boolean }>(sql`
            select left_at is not null as left from segment_memberships
            where segment_id = ${segment.id}::uuid and member_id = ${coworker}::uuid
          `)
        ).rows;
      await tx.execute(sql`
        update organisation_members set erasure_pending = true
        where member_id in (${first}::uuid, ${second}::uuid)
      `);
      await tx.execute(sql`
        update identities set member_id = ${second}::uuid where member_id = ${first}::uuid
      `);
      await recomputeProfiles(tx, [first]);
      // An import brings the organisation back, and looks at no segment.
      await recomputeProfiles(tx, [second], { historical: true });
      expect(await stays()).toEqual([{ left: true }]);
    });
  });

  it('defers a large coworker scope instead of evaluating only the profiled member', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: run,
        field: 'email',
        value: 'large@coworkers.example',
        valueNorm: 'large@coworkers.example',
        verified: true,
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [identity.memberId]);
      const segment = await createSegment(tx, {
        name: 'Large employer',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      // Existing coworkers outside this profile pass, without constructing
      // thousands of unrelated source observations merely to exercise the bound.
      await tx.execute(sql`
        with coworkers as (
          insert into members(workspace_id)
          select ${ws}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT + 1}) returning id
        )
        insert into organisation_members(organisation_id, member_id)
        select o.id, c.id from organisations o cross join coworkers c
        where o.key = 'domain:coworkers.example'
      `);
      await recomputeProfiles(tx, [identity.memberId]);
      const state = await tx.execute(sql`
        select s.evaluated_at = ${DEFERRED_FILTER_AT}::timestamptz as deferred,
          (select count(*)::int from segment_memberships sm
            where sm.segment_id = s.id and sm.left_at is null) as count
        from segments s where s.id = ${segment.id}::uuid
      `);
      // The coworkers are past the bound, so the segment is left to
      // segment.refresh; the profiled member is evaluated immediately.
      expect(state.rows).toEqual([{ deferred: true, count: 1 }]);
    });
  });

  it('leaves coworkers alone when the organisation came out of a recompute unchanged', async () => {
    // A recompute that moves nothing about an employer must not read its
    // coworkers: past INLINE_MEMBER_LIMIT that would mark every filter segment
    // stale on each profile write of a backfill.
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: run,
        field: 'email',
        value: 'steady@coworkers.example',
        valueNorm: 'steady@coworkers.example',
        verified: true,
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [identity.memberId]);
      const segment = await createSegment(tx, {
        name: 'Steady employer',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      await tx.execute(sql`
        with coworkers as (
          insert into members(workspace_id)
          select ${ws}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT + 1}) returning id
        )
        insert into organisation_members(organisation_id, member_id)
        select o.id, c.id from organisations o cross join coworkers c
        where o.key = 'domain:coworkers.example'
      `);
      // The first recompute moves the count, and defers.
      await recomputeProfiles(tx, [identity.memberId]);
      const evaluated = async () =>
        (await tx.query.segments.findFirst({ where: eq(schema.segments.id, segment.id) }))
          ?.evaluatedAt;
      expect(await evaluated()).toEqual(DEFERRED_FILTER_AT);
      await refreshSegment(tx, segment.id);
      const settled = await evaluated();
      expect(settled).toBeInstanceOf(Date);
      expect(settled).not.toEqual(DEFERRED_FILTER_AT);
      // The second moves nothing: the segment is not marked stale again.
      await recomputeProfiles(tx, [identity.memberId]);
      expect(await evaluated()).toEqual(settled);
    });
  });

  it('evaluates the recomputed newcomer inline at an employer past the bound (batch two, M2)', async () => {
    // The recomputed member must be evaluated separately from its coworkers:
    // deferring the whole set past INLINE_MEMBER_LIMIT would leave a newcomer
    // out of matching contact-only segments until the hourly sweep.
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const identity = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        return identity;
      };
      const first = await seed('first@bigco.example');
      await recomputeProfiles(tx, [first.memberId]);
      const contactOnly = await createSegment(tx, {
        name: 'Big company addresses',
        definition: { filter: { field: 'contact.email_domain', op: 'is', value: 'bigco.example' } },
      });
      const sized = await createSegment(tx, {
        name: 'Big employers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      // Created before the employer grew, so both start evaluated.
      await tx.execute(sql`
        with coworkers as (
          insert into members(workspace_id)
          select ${ws}::uuid from generate_series(1, 2100) returning id
        )
        insert into organisation_members(organisation_id, member_id)
        select o.id, c.id from organisations o cross join coworkers c
        where o.key = 'domain:bigco.example'
      `);
      const newcomer = await seed('newcomer@bigco.example');
      await recomputeProfiles(tx, [newcomer.memberId]);
      const open = async (segment: string) =>
        (
          await tx.execute<{ member_id: string }>(sql`
            select member_id from segment_memberships
            where segment_id = ${segment}::uuid and left_at is null
          `)
        ).rows.map((row) => row.member_id);
      expect(await open(contactOnly.id)).toContain(newcomer.memberId);
      const state = await tx.execute<{ id: string; stale: boolean | null }>(sql`
        select id, evaluated_at = ${DEFERRED_FILTER_AT}::timestamptz as stale
        from segments where id in (${contactOnly.id}::uuid, ${sized.id}::uuid)
      `);
      const stale = Object.fromEntries(state.rows.map((r) => [r.id, r.stale]));
      // Only the segment an employer can move is left for segment.refresh.
      expect(stale[contactOnly.id]).toBe(false);
      expect(stale[sized.id]).toBe(true);
    });
  }, 300_000);
  /**
   * A segment that reads an organisation field only through another segment
   * it references, or only through a status filter, is still one a coworker
   * must be re-evaluated for. Checking only the segment's own definition
   * would miss these dependencies.
   */
  it('re-evaluates a coworker for a segment that reads an organisation field through another (M3)', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const identity = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [identity.memberId]);
        return identity;
      };
      const a = await seed('a@nested.example');
      await createSegment(tx, {
        name: 'Y',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      const x = await createSegment(tx, {
        name: 'X',
        definition: { filter: { field: 'contact.segments', op: 'any_of', value: ['Y'] } },
      });
      const sized = await createSegment(tx, {
        name: 'Sized',
        statuses: [
          {
            key: 'big',
            label: 'Big employer',
            tone: 'accent',
            filter: { field: 'organisation.member_count', op: 'gte', value: 2 },
          },
        ],
      } as never);
      await addToSegment(tx, { segment: sized.id, memberIds: [a.memberId] });
      const b = await seed('b@nested.example');
      const open = async (segment: string) =>
        (
          await tx.execute<{ member_id: string; status: string | null }>(sql`
            select member_id, status from segment_memberships
            where segment_id = ${segment}::uuid and left_at is null order by member_id
          `)
        ).rows;
      expect((await open(x.id)).map((r) => r.member_id)).toEqual([a.memberId, b.memberId].sort());
      // Through a status filter: A's automatic status follows B joining (an
      // explicit member's status is on segment_members).
      const status = await tx.execute<{ status: string | null }>(sql`
        select status from segment_members
        where segment_id = ${sized.id}::uuid and member_id = ${a.memberId}::uuid
      `);
      expect(status.rows).toEqual([{ status: 'big' }]);
    });
  }, 300_000);

  /**
   * The test above reads an explicit member's status; this one reads an
   * automatic status on a *filter* membership row.
   */
  it('moves a coworker in a segment built on an organisation segment, and its automatic status', async () => {
    // Coworkers are evaluated against segments an employer can move, including
    // references through `contact.segments` and statuses whose filters read
    // the employer. Checking only the definition's own `organisation.*` fields
    // would leave those memberships stale until the hourly sweep.
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const seed = async (email: string) => {
        const identity = await seedIdentity(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [identity.memberId]);
        return identity;
      };
      const a = await seed('a@nested.example');
      await createSegment(tx, {
        name: 'Pairs',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      const outer = await createSegment(tx, {
        name: 'In pairs',
        definition: { filter: { field: 'contact.segments', op: 'any_of', value: ['Pairs'] } },
      });
      const statused = await createSegment(tx, {
        name: 'Addressed',
        definition: { filter: { field: 'contact.has_email', op: 'is', value: true } },
        statuses: [
          {
            key: 'paired',
            label: 'Paired',
            tone: 'accent',
            filter: { field: 'organisation.member_count', op: 'gte', value: 2 },
          },
        ],
      });
      const memberships = async (segment: string) =>
        (
          await tx.execute<{ member_id: string; status: string | null }>(sql`
            select member_id, status from segment_memberships
            where segment_id = ${segment}::uuid and left_at is null order by member_id
          `)
        ).rows;
      expect(await memberships(outer.id)).toEqual([]);
      expect(await memberships(statused.id)).toEqual([{ member_id: a.memberId, status: null }]);

      // b joins a's employer: a is a coworker whose own record did not change.
      const b = await seed('b@nested.example');
      const pair = [a.memberId, b.memberId].sort();
      expect((await memberships(outer.id)).map((r) => r.member_id)).toEqual(pair);
      expect(await memberships(statused.id)).toEqual(
        pair.map((member_id) => ({ member_id, status: 'paired' })),
      );
    });
  });
});
