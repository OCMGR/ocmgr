import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { checkData } from '../src/data-check.js';
import {
  createSegment,
  createTag,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  refreshSegment,
  setSegmentMemberStatus,
  tagMember,
  unmergeLink,
  untagMember,
} from '../src/index.js';
import { evaluateOutcomes, outcomeDefinition, previewOutcome } from '../src/outcomes.js';

/**
 * Outcomes, erasure, webhooks and the data check compare a membership's times
 * with times from the database. So a change of membership is dated by the
 * database too, whatever the app's clock says. These tests move the app's
 * clock for one step and check that the reader still gets the order right.
 */

const by = userActor;
const skew = Number(process.env.SKEW ?? 60_000);
const pause = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withClock<T>(off: number, run: () => Promise<T>, fixed?: number): Promise<T> {
  const RealDate = Date;
  const read = () => fixed ?? RealDate.now() + off;
  vi.stubGlobal(
    'Date',
    class extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [read()]) as [number]));
      }
      static override now() {
        return read();
      }
    },
  );
  try {
    return await run();
  } finally {
    vi.unstubAllGlobals();
  }
}

describe.skipIf(databaseUrl() === null)('readers of memberships when the clocks differ', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });

  afterAll(async () => {
    await t?.close();
  });

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);

    const { a, b, segment, tag } = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, {
        memberCreatedAt: new Date(Date.now() - 2 * 86_400_000),
      });
      const b = await seedIdentity(tx, connection, {
        memberCreatedAt: new Date(Date.now() - 86_400_000),
      });
      await recomputeProfiles(tx, [a.memberId, b.memberId]);
      const tag = await createTag(tx, { name: 'attended', actor: by });
      const segment = await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } },
      });
      await tx.execute(sql`
        insert into workflow_definitions (subscription_id, principal, revision, enabled)
        values ('welcome', 'user', 1, true)`);
      return { a, b, segment, tag };
    });

    const enter = (memberId = a.memberId) =>
      run((tx) => tagMember(tx, { memberId, tag: tag.id, actor: by }));
    const leave = (memberId = a.memberId) =>
      run((tx) => untagMember(tx, { memberId, tag: tag.id }));
    const refresh = () => run((tx) => refreshSegment(tx, segment.id));

    const goal = outcomeDefinition.parse({
      start: 'workflow',
      workflow: 'welcome',
      goal: 'segment',
      goalSegment: segment.id,
      hours: 1,
    });
    const audience = outcomeDefinition.parse({
      start: 'workflow',
      workflow: 'welcome',
      goal: 'contribution',
      hours: 1,
      audience: [{ type: 'segment', id: segment.id }],
    });

    const plan = (definition: typeof goal, historical = false) =>
      run(async (tx) => {
        const key = randomUUID();
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into outcome_plans (name, definition, state, request_key, since)
          values (${key}, ${JSON.stringify(definition)}::jsonb, 'active', ${key},
            clock_timestamp() - case when ${historical} then interval '2 hours' else interval '0' end)
          returning id`);
        return rows[0]?.id as string;
      });

    const workflow = (historical = false) =>
      run(async (tx) => {
        const event = await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: a.memberId, sources: ['github'] },
        });
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into workflow_dispatches
            (definition_id, tenant, destination_id, event_key, transport_id)
          select id, 'routine', subscription_id, ${event.id}, ${`transport_${event.id}`}
          from workflow_definitions where subscription_id = 'welcome'
          returning id`);
        await tx.execute(sql`
          insert into workflow_runs (dispatch_id, execution_key, principal, created_at)
          values (${rows[0]?.id as string}::uuid, 'initial', 'user',
            clock_timestamp() - case when ${historical}
              then interval '1 hour 5 seconds' else interval '0' end)`);
      });

    const states = (id: string) =>
      run(async (tx) =>
        (
          await tx.execute<{ state: string }>(
            sql`select state from outcome_cases where plan_id = ${id}::uuid`,
          )
        ).rows.map((r) => r.state),
      );
    const preview = (definition: typeof goal) => run((tx) => previewOutcome(tx, { definition }));

    return {
      ws,
      run,
      a,
      b,
      segment,
      tag,
      enter,
      leave,
      refresh,
      goal,
      audience,
      plan,
      workflow,
      states,
      preview,
    };
  }

  it('erases a status written between a merge and its undo', async () => {
    const p = await fixture();
    await withClock(-skew, () => p.enter());
    const merged = await p.run((tx) =>
      mergeMembers(tx, {
        memberId: p.a.memberId,
        otherMemberId: p.b.memberId,
        actor: by,
        reason: 'same',
      }),
    );
    expect(merged.memberId).toBe(p.a.memberId);

    await pause(160);
    await p.run((tx) =>
      setSegmentMemberStatus(
        tx,
        {
          segment: p.segment.id,
          memberId: p.a.memberId,
          status: 'written while together',
        },
        by,
      ),
    );
    await pause(160);
    await withClock(-skew, () => p.leave());
    await p.run((tx) =>
      unmergeLink(tx, merged.linkId as string, {
        by,
        allowPinned: true,
        allowRelink: true,
        reason: 'wrong',
      }),
    );

    const other = await p.run((tx) => memberOf(tx, p.b.id));
    expect(other).not.toBe(p.a.memberId);
    const statuses = () =>
      p.run(async (tx) =>
        (
          await tx.execute<{ status: string | null }>(sql`
            select status from segment_memberships
            where segment_id = ${p.segment.id}::uuid and member_id = ${p.a.memberId}::uuid
              and left_at is not null`)
        ).rows.map((r) => r.status),
      );
    expect(await statuses()).toEqual(['written while together']);
    await redactMember(t.db, p.ws, { memberId: other, reason: 'asked', actor: by });
    expect(await statuses()).toEqual([null]);
  });

  it('counts an entry after a workflow starts', async () => {
    const p = await fixture();
    const id = await p.plan(p.goal);
    await p.workflow();
    expect(await p.states(id)).toEqual(['pending']);

    await pause();
    await withClock(-skew, () => p.enter());
    // Bring the deadline forward, to just after the entry.
    await p.run((tx) =>
      tx.execute(
        sql`update outcome_cases set deadline = now(), next_check = now() where plan_id = ${id}::uuid`,
      ),
    );
    await pause();
    await p.refresh();
    await p.run((tx) => evaluateOutcomes(tx));
    expect(await p.states(id)).toEqual(['met']);
  });

  it('does not count an entry after the deadline', async () => {
    const p = await fixture();
    // The one-hour window ended five seconds before the entry.
    const id = await p.plan(p.goal, true);
    await p.workflow(true);
    expect(await p.states(id)).toEqual(['pending']);

    await withClock(-skew, () => p.enter());
    await p.refresh();
    await p.run((tx) => evaluateOutcomes(tx));
    expect(await p.states(id)).toEqual(['missed']);
  });

  it('knows who was in the segment when a workflow starts', async () => {
    const p = await fixture();
    const audience = await p.plan(p.audience);
    const goal = await p.plan(p.goal);

    await withClock(skew, () => p.enter());
    await pause();
    await p.workflow();

    expect.soft(await p.states(audience)).toEqual(['pending']);
    expect.soft(await p.states(goal)).toEqual(['excluded']);
    expect.soft((await p.preview(p.audience)).eligible).toBe(1);
    expect.soft((await p.preview(p.goal)).eligible).toBe(0);
  });

  it('enrols somebody who enters just after a plan starts', async () => {
    const p = await fixture();
    const id = await p.plan(
      outcomeDefinition.parse({
        start: 'segment',
        startSegment: p.segment.id,
        goal: 'contribution',
        hours: 1,
      }),
    );
    await pause();
    await withClock(-skew, () => p.enter());
    expect(await p.states(id)).toEqual(['pending']);
  });

  it('previews an audience that one machine opened and another closed', async () => {
    const p = await fixture();
    await p.workflow();
    await pause();
    await withClock(skew, () => p.enter());
    await pause();
    await p.leave();

    const backwards = await p.run(async (tx) =>
      (
        await tx.execute<{ n: number }>(sql`
          select count(*)::int n from segment_memberships
          where segment_id = ${p.segment.id}::uuid and left_at < entered_at`)
      ).rows.map((r) => r.n),
    );
    expect.soft(backwards).toEqual([0]);
    // The workflow started before the entry, so this person is not in the audience.
    await expect(p.preview(p.audience)).resolves.toMatchObject({ candidates: 1, eligible: 0 });
  });

  it('names the new membership in a webhook when somebody comes back', async () => {
    const p = await fixture();
    await withClock(skew, () => p.enter());
    await pause();
    await withClock(skew, () => p.leave());
    // Subscribe only after the first membership has closed.
    await p.run((tx) =>
      tx.execute(sql`
        insert into signal_webhooks (name, destination, topics, filters, enabled)
        values ('Analytics', 'des_test', array['segment.member_entered'], '{}', true)`),
    );
    await pause();
    await p.enter();
    const rows = await p.run(
      async (tx) =>
        (
          await tx.execute<{ correct: boolean }>(sql`
          select (d.data #>> '{membership,id}')::uuid = m.id as correct
          from signal_deliveries d
          join segment_memberships m on m.member_id = d.member_id
            and m.segment_id = ${p.segment.id}::uuid and m.left_at is null
          where d.topic = 'segment.member_entered'`)
        ).rows,
    );
    expect(rows).toEqual([{ correct: true }]);
  });

  it('announces a departure once when it shares a millisecond with a cleared filter', async () => {
    const p = await fixture();
    await p.enter();
    await p.enter(p.b.memberId);

    // Two transactions, on machines whose clocks read the same millisecond.
    const at = Date.now() + skew;
    await withClock(skew, () => p.leave(), at);
    await pause();
    const first = await withClock(
      skew,
      () =>
        p.run(async (tx) => {
          await tx.execute(
            sql`update segments set definition = '{}'::jsonb where id = ${p.segment.id}::uuid`,
          );
          return refreshSegment(tx, p.segment.id, { by: 'segment.updated', announceInline: 0 });
        }),
      at,
    );
    expect(first.deferred).toEqual([p.segment.id]);
    const second = await p.refresh();
    expect.soft(second.announced).toBe(1);

    const departures = await p.run(
      async (tx) =>
        (
          await tx.execute<{ member: string; n: number }>(sql`
          select payload->>'member_id' as member, count(*)::int n from outbound_events
          where topic = 'segment.member_left' and payload->>'segment_id' = ${p.segment.id}
          group by 1`)
        ).rows,
    );
    expect(departures).toHaveLength(2);
    expect(departures).toEqual(
      expect.arrayContaining([
        { member: p.a.memberId, n: 1 },
        { member: p.b.memberId, n: 1 },
      ]),
    );
  });

  it('tells a repaired data-check problem from a later one', async () => {
    const p = await fixture();
    const rule = 'segments_match_their_filters';
    const check = async (again?: string[]) =>
      (await checkData(t.db, p.ws, again && { [rule]: again })).find((f) => f.rule === rule);
    // Make the same stale list twice: a tag stored without its usual follow-up.
    const makeMissing = () =>
      p.run((tx) =>
        tx.execute(sql`
          insert into member_tags (member_id, tag_id)
          values (${p.a.memberId}::uuid, ${p.tag.id}::uuid)`),
      );

    await p.enter();
    await withClock(skew, () => p.leave());
    await makeMissing();
    const first = (await check())?.ids ?? [];
    expect(first).toEqual([expect.stringContaining(':missing:')]);

    await p.refresh();
    expect((await check(first))?.broken).toBe(0);

    await pause();
    await p.leave();
    await makeMissing();
    expect((await check(first))?.broken).toBe(0);
  });
});
