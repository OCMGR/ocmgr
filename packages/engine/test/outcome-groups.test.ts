import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { createRoutine, deliverRoutine, enableRoutine, sweepRoutines } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { mergeMembers } from '../src/merge-members.js';
import {
  enrolActivities,
  listOutcomePlans,
  outcomeDefinition,
  outcomeReport,
  previewOutcome,
  saveOutcome,
  saveOutcomeInput,
} from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';

const token = 'outcome-token-marker';

describe.skipIf(databaseUrl() === null)('outcomes that compare groups', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 9).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const workspace = () => seedWorkspace(t.system);
  const routine = async (tx: TenantTx, trigger = 'GREETS', topics = ['member.created']) =>
    (
      await createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics,
          config: {
            url: `https://api.anthropic.com/v1/claude_code/routines/trig_${trigger}/fire`,
            instructions: 'Welcome them.',
          },
          credentials: { token },
        },
        { type: 'user' },
      )
    ).destination.id;
  const definition = (groups: { workflow?: string }[], extra: Record<string, unknown> = {}) => ({
    start: 'activity',
    startActivity: 'post',
    goal: 'contribution',
    hours: 24,
    groups,
    ...(groups.length > 1 ? { change: 20, people: 40 } : {}),
    ...extra,
  });
  const save = (tx: TenantTx, d: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Welcome',
        state: 'active',
        request_key: randomUUID(),
        definition: d,
        ...over,
      }),
    );
  /** `n` new members, each qualifying now. */
  async function join(tx: TenantTx, plan: string, n: number) {
    const { rows } = await tx.execute<{ id: string }>(
      sql`insert into members select from generate_series(1,${n}::int) returning id`,
    );
    await enter(
      tx,
      plan,
      rows.map((r) => r.id),
    );
    return rows.map((r) => r.id);
  }
  const enter = (tx: TenantTx, plan: string, members: string[]) =>
    tx.execute(sql`select enrol_outcome_for_holder(p,m::uuid,gen_random_uuid(),null,null,clock_timestamp(),m::uuid)
      from outcome_plans p cross join jsonb_array_elements_text(${JSON.stringify(members)}::jsonb) m where p.id=${plan}`);
  const entries = async (tx: TenantTx, plan: string) =>
    (
      await tx.execute<{
        id: string;
        member_id: string;
        group_index: number | null;
        workflow_state: string | null;
        revision: number;
      }>(
        sql`select id,member_id,group_index,workflow_state,revision from outcome_cases where plan_id=${plan} order by created_at,id`,
      )
    ).rows;
  /** Finished entries: `met` of `n` in each group, oldest first. */
  async function results(tx: TenantTx, plan: string, groups: [met: number, n: number][]) {
    for (const [group, [met, n]] of groups.entries())
      await tx.execute(sql`with people as (insert into members select from generate_series(1,${n}::int) returning id),
        numbered as (select id,row_number() over() i from people)
        insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,state,group_index)
        select p.id,p.revision,p.definition,n.id,gen_random_uuid(),now()-interval '9 days'+n.i*interval '1 minute',
          now()-interval '8 days'+n.i*interval '1 minute',case when n.i<=${met} then 'met' else 'missed' end,${group}
        from outcome_plans p,numbered n where p.id=${plan}`);
  }
  const report = (tx: TenantTx, id: string, q: Record<string, unknown> = {}) =>
    outcomeReport(tx, { id, limit: 100, ...q }, true);

  it('puts people in groups at random, starts only their workflow and never moves them', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const welcome = await routine(tx);
      const plan = await save(tx, definition([{}, { workflow: welcome }]));
      const people = await join(tx, plan.id, 200);
      const first = await entries(tx, plan.id);
      const b = first.filter((e) => e.group_index === 1);
      expect(b.length).toBeGreaterThan(70);
      expect(b.length).toBeLessThan(130);
      expect(first.every((e) => e.workflow_state === (e.group_index ? 'pending' : null))).toBe(
        true,
      );
      const { rows } = await tx.execute<{ member_id: string }>(
        sql`select member_id from routine_deliveries where destination_id=${welcome}`,
      );
      expect(rows.map((r) => r.member_id).sort()).toEqual(b.map((e) => e.member_id).sort());

      // The winner goes to everyone. Group B already had it, so only A starts it now.
      const ended = await save(tx, definition([{ workflow: welcome }]), {
        id: plan.id,
        revision: plan.revision,
      });
      expect(ended.revision).toBe(2);
      await enter(tx, plan.id, people);
      const again = (await entries(tx, plan.id)).filter((e) => e.revision === 2);
      expect(again).toHaveLength(200);
      const started = new Set(again.filter((e) => e.workflow_state).map((e) => e.member_id));
      expect(started.size).toBe(200 - b.length);
      expect(b.some((e) => started.has(e.member_id))).toBe(false);
    });
  });

  it('delivers the workflow with the member, and records whether it arrived', async () => {
    const ws = await workspace();
    const { plan, welcome } = await t.db.tenant(ws, async (tx) => {
      const id = await routine(tx);
      return { welcome: id, plan: await save(tx, definition([{ workflow: id }])) };
    });
    const [kept, erased, failed] = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const ids: string[] = [];
      for (const externalId of ['kept', 'erased', 'failed'])
        ids.push((await seedIdentity(tx, connection, { externalId })).memberId);
      await enter(tx, plan.id, ids);
      return ids as [string, string, string];
    });
    await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
    const due = await t.db.tenant(ws, (tx) => sweepRoutines(tx));
    expect(due).toHaveLength(3);
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const { text } = JSON.parse(String(init?.body));
      sent.push(text);
      return new Response('{}', { status: text.includes(failed) ? 400 : 200 });
    };
    for (const { id } of due) await deliverRoutine((fn) => t.db.tenant(ws, fn), id, { fetch });
    expect(sent).toHaveLength(2);
    expect(sent.some((text) => text.includes(erased))).toBe(false);
    const text = sent.find((s) => s.includes(kept));
    expect(text).toContain('Welcome them.');
    expect(text).toContain(`member_id: ${kept}`);
    expect(text).not.toContain('event_id: ');
    await t.db.tenant(ws, async (tx) => {
      const state = new Map(
        (await entries(tx, plan.id)).map((e) => [e.member_id, e.workflow_state]),
      );
      expect(state.get(kept)).toBe('success');
      expect(state.get(failed)).toBe('failed');
      const { rows } = await tx.execute<{ status: string }>(
        sql`select status from routine_deliveries where destination_id=${welcome} and member_id=${erased}`,
      );
      expect(rows[0]?.status).toBe('skipped');
    });
  });

  it('holds the verdict until enough people finish, then keeps it', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const welcome = await routine(tx);
      const plan = await save(tx, definition([{}, { workflow: welcome }]));
      await results(tx, plan.id, [
        [1, 15],
        [14, 15],
      ]);
      const early = (await report(tx, plan.id)).test;
      expect(early).toMatchObject({ status: 'collecting', winner: null, finished: 30, people: 40 });
      expect(early?.groups[1]?.difference).toMatchObject({ clear: false });
      await results(tx, plan.id, [
        [1, 5],
        [4, 5],
      ]);
      const { test, entries: rows } = await report(tx, plan.id);
      expect(test).toMatchObject({
        status: 'winner',
        winner: 1,
        finished: 40,
        measured: 40,
        expected: null,
      });
      expect(test?.groups[0]).toMatchObject({ name: null, joined: 20, met: 2, rate: 0.1 });
      expect(test?.groups[1]).toMatchObject({
        name: expect.stringContaining('Claude routine'),
        joined: 20,
        met: 18,
      });
      expect(test?.groups[1]?.difference).toMatchObject({ clear: true });
      expect(rows).toHaveLength(40);
      expect((await report(tx, plan.id, { group: 1 })).entries).toHaveLength(20);
      // Later results are kept, but the decision reads the first 40 only.
      await tx.execute(
        sql`update outcome_cases set started_at=started_at-interval '1 day' where plan_id=${plan.id}`,
      );
      await results(tx, plan.id, [
        [30, 30],
        [0, 30],
      ]);
      expect((await report(tx, plan.id)).test).toMatchObject({ winner: 1, finished: 40 });
      const list = await listOutcomePlans(tx, true);
      expect(list.tests).toMatchObject([{ plan: plan.id, status: 'winner', winner: 1 }]);
      expect((await listOutcomePlans(tx, false)).plans).toEqual([]);
    });
  });

  it('says when the groups end up alike', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const [x, y] = [await routine(tx), await routine(tx, 'INVITE')];
      const plan = await save(
        tx,
        definition([{}, { workflow: x }, { workflow: y }], { people: 60 }),
      );
      await results(tx, plan.id, [
        [8, 20],
        [11, 20],
        [9, 20],
      ]);
      const { test } = await report(tx, plan.id);
      expect(test).toMatchObject({ status: 'no_difference', winner: null });
      expect(test?.groups.map((g) => g.name)).toEqual([
        null,
        'Claude routine GREETS',
        'Claude routine INVITE',
      ]);
    });
  });

  it('waits for misses to be confirmed before counting successes from the same days', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      await results(tx, plan.id, [
        [10, 20],
        [10, 20],
      ]);
      await tx.execute(sql`update outcome_cases set state='incomplete',next_check=deadline+interval '1 day'
        where id=(select id from outcome_cases where plan_id=${plan.id} order by deadline limit 1)`);
      const { test } = await report(tx, plan.id);
      // Everything after the unconfirmed entry waits with it.
      expect(test?.finished).toBeLessThan(2);
      expect(test?.waiting).toBeGreaterThan(38);
      for (const [measured, count] of [
        ['yes', test?.measured],
        ['waiting', test?.waiting],
        ['no', 0],
      ] as const)
        expect((await report(tx, plan.id, { measured })).entries).toHaveLength(count ?? -1);
    });
  });

  it('leaves out people whose accounts were merged across groups', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      const connection = await seedConnection(tx, 'github');
      const people = [];
      for (let i = 0; i < 12; i++)
        people.push((await seedIdentity(tx, connection, { externalId: `m${i}` })).memberId);
      await enter(tx, plan.id, people);
      const placed = await entries(tx, plan.id);
      const [a, b] = [0, 1].map((g) => placed.find((e) => e.group_index === g)?.member_id);
      if (!a || !b) throw new Error('Both groups need someone.');
      await mergeMembers(tx, { memberId: a, otherMemberId: b });
      const { test, entries: rows } = await report(tx, plan.id);
      expect(test).toMatchObject({ joined: 10, leftOut: { merged: 2 } });
      expect(
        rows
          .filter((r) => r.merged)
          .map((r) => r.member)
          .sort(),
      ).toEqual([a, b].sort());
      expect((await report(tx, plan.id, { measured: 'no' })).entries).toHaveLength(2);
    });
  });

  it('refuses a change to a test people have joined, but lets it end', async () => {
    const ws = await workspace();
    const { plan, welcome, d } = await t.db.tenant(ws, async (tx) => {
      const id = await routine(tx);
      const spec = definition([{}, { workflow: id }]);
      return { welcome: id, d: spec, plan: await save(tx, spec) };
    });
    const edit = (next: Record<string, unknown>, over = {}) =>
      t.db.tenant(ws, (tx) => save(tx, next, { id: plan.id, revision: plan.revision, ...over }));
    expect(await edit({ ...d, hours: 48 })).toMatchObject({ revision: 2 });
    plan.revision = 2;
    await t.db.tenant(ws, (tx) => join(tx, plan.id, 3));
    await expect(edit({ ...d, hours: 72 })).rejects.toThrow('already joined this test');
    expect(await edit({ ...d, hours: 48 }, { name: 'Renamed', state: 'paused' })).toMatchObject({
      revision: 2,
      name: 'Renamed',
    });
    expect(await edit(definition([{ workflow: welcome }]))).toMatchObject({ revision: 3 });
  });

  it('needs a workflow that is on, and a size, before it starts', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const id = await routine(tx);
      const { people: _, ...unsized } = definition([{}, { workflow: id }]) as Record<
        string,
        unknown
      >;
      await expect(save(tx, unsized)).rejects.toThrow('smallest change');
      await expect(save(tx, unsized, { state: 'draft' })).resolves.toBeTruthy();
      await enableRoutine(tx, id, false, { type: 'user' });
      await expect(save(tx, definition([{}, { workflow: id }]))).rejects.toThrow();
    });
    const refuse = (d: Record<string, unknown>) =>
      expect(outcomeDefinition.safeParse(d).success).toBe(false);
    refuse(definition([{}, {}]));
    refuse(definition([{}]));
    refuse(definition([{}, { workflow: 'sub_agent' }]));
    refuse(definition([{}, { workflow: 'cr_a' }], { once: false }));
    refuse(definition([{}, { workflow: 'cr_a' }], { start: 'question', rule: randomUUID() }));
    refuse(definition([{ workflow: 'cr_a' }], { people: 40 }));
  });

  it('estimates the size from how people did lately, and warns about a second trigger', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const quiet = await routine(tx);
      const busy = await routine(tx, 'INVITE', ['activity.created']);
      const connection = await seedConnection(tx, 'github');
      const post = (identity: string, days: number) =>
        tx.execute(sql`insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
          values(${identity},${connection},'post',now()-make_interval(hours=>${Math.round(days * 24)}::int),${randomUUID()})`);
      for (let i = 0; i < 20; i++) {
        const { id: identityId } = await seedIdentity(tx, connection, { externalId: `p${i}` });
        await post(identityId, 10);
        if (i < 6) await post(identityId, 9.5);
      }
      const preview = await previewOutcome(
        tx,
        {
          definition: outcomeDefinition.parse(
            definition([{}, { workflow: quiet }, { workflow: busy }]),
          ),
        },
        false,
      );
      expect(preview.eligible).toBe(20);
      expect(preview.forecast).toMatchObject({
        baseline: 0.3,
        monthly: 10,
        clashes: [{ workflow: busy, topic: 'activity.created' }],
      });
      expect(preview.forecast?.sizes.find((s) => s.change === 20)).toEqual({
        change: 20,
        people: 375,
        joinDays: 1125,
        days: 1126,
      });
      const plain = await previewOutcome(tx, {
        definition: outcomeDefinition.parse({ start: 'first', goal: 'contribution', hours: 24 }),
      });
      expect(plain.forecast).toBeUndefined();
    });
  });

  it('enrols from real activity', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      const connection = await seedConnection(tx, 'github');
      const { id: identityId } = await seedIdentity(tx, connection, { externalId: 'live' });
      const activity = (
        await tx.execute<{
          id: string;
        }>(sql`insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
          values(${identityId},${connection},'post',clock_timestamp(),'live-1') returning id`)
      ).rows[0]?.id;
      if (!activity) throw new Error('No activity.');
      await tx.execute(sql`insert into outbound_events(topic,occurred_at,payload,activity_id)
        values('activity.created',clock_timestamp(),${JSON.stringify({ activity_id: activity })}::jsonb,${activity})`);
      await enrolActivities(tx, [activity]);
      expect(await entries(tx, plan.id)).toMatchObject([{ group_index: expect.any(Number) }]);
    });
  });
});
