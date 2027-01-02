import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import {
  createRoutine,
  deliverRoutine,
  type EventsClient,
  enableRoutine,
  sweepRoutines,
  updateRoutine,
} from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  pauseHosting,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  setHosting,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { automationCallback } from '../src/automation-callback.js';
import { recordMergedSegmentChanges } from '../src/events-hooks.js';
import { tagMember } from '../src/index.js';
import { mergeMembers } from '../src/merge-members.js';
import type { OperationsAccess } from '../src/operations-access.js';
import { outcomeMilliseconds, outcomeStarts } from '../src/outcome-groups.js';
import {
  enrolActivities,
  evaluateOutcomes,
  listOutcomePlans,
  outcomeDefinition,
  outcomeReport,
  previewOutcome,
  saveOutcome,
  saveOutcomeInput,
} from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';
import { refreshSegment } from '../src/segment-membership.js';
import { addToSegment, createSegment, updateSegment } from '../src/segments.js';
import { changeSignalWebhook, drainSignals } from '../src/signal-webhooks.js';
import { unmergeLink } from '../src/unmerge.js';
import { reportProgress, startRun } from '../src/workflow.js';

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
  /**
   * Entries carry their transaction's start in whole milliseconds, while an
   * outcome starts to the microsecond. Without a gap, a transaction that opens
   * straight after the save can read as before it and enrol nobody.
   */
  const outlastStart = (tx: TenantTx) => tx.execute(sql`select pg_sleep(0.002)`);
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
      // What the first definition found can still be chosen.
      expect((await report(tx, plan.id)).revisions).toEqual([2, 1]);
    });
  });

  it('drops an enrolment that read the old revision during an edit', async () => {
    const ws = await workspace();
    const plan = await t.db.tenant(ws, async (tx) =>
      save(tx, definition([{}, { workflow: await routine(tx) }])),
    );
    let joining: Promise<string[]> | undefined;
    await t.db.tenant(ws, async (tx) => {
      await save(tx, { ...plan.definition, hours: 48 }, { id: plan.id, revision: 1 });
      let pid = 0;
      joining = t.db.tenant(ws, async (other) => {
        pid =
          (await other.execute<{ pid: number }>(sql`select pg_backend_pid() pid`)).rows[0]?.pid ??
          0;
        return join(other, plan.id, 1);
      });
      await expect
        .poll(
          async () => {
            const { rows } = await tx.execute<{ blocked: boolean }>(
              sql`select pg_backend_pid()=any(pg_blocking_pids(${pid}::int)) blocked`,
            );
            return rows[0]?.blocked;
          },
          { timeout: 10000 },
        )
        .toBe(true);
    });
    await joining;
    expect(await t.db.tenant(ws, (tx) => entries(tx, plan.id))).toEqual([]);
  });

  it('sends a queued start to the updated workflow', async () => {
    const ws = await workspace();
    const actor = { type: 'user' } as const;
    await t.db.tenant(ws, async (tx) => {
      const {
        destination: { id },
      } = await createRoutine(
        tx,
        {
          type: 'chatgpt_workspace_agent',
          topics: ['member.created'],
          config: { workflow: 'Welcome', channel: 'agtch_first' },
          credentials: { token },
        },
        actor,
      );
      const plan = await save(tx, definition([{ workflow: id }]));
      await join(tx, plan.id, 1);
      await updateRoutine(tx, id, { config: { channel: 'agtch_second' } }, actor);
    });
    const due = await t.db.tenant(ws, (tx) => sweepRoutines(tx));
    expect(due).toHaveLength(1);
    const fetch = vi.fn(async () => new Response('{}'));
    for (const { id } of due) await deliverRoutine((fn) => t.db.tenant(ws, fn), id, { fetch });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.chatgpt.com/v1/workspace_agents/agtch_second/trigger',
      expect.anything(),
    );
  });

  it.each([false, true])(
    'leaves no backlog while a workflow is off (archived=%s)',
    async (archive) => {
      const ws = await workspace();
      await t.db.tenant(ws, async (tx) => {
        const flows = [await routine(tx), await routine(tx, 'INVITE')];
        const plan = await save(tx, definition(flows.map((workflow) => ({ workflow }))));
        for (const id of flows) await enableRoutine(tx, id, false, { type: 'user' }, archive);
        await join(tx, plan.id, 1);
        for (const id of flows) await enableRoutine(tx, id, true, { type: 'user' });
        expect(await sweepRoutines(tx)).toEqual([]);
        expect((await tx.execute(sql`select id from routine_deliveries`)).rows).toEqual([]);
        expect(await entries(tx, plan.id)).toMatchObject([{ workflow_state: 'skipped' }]);
        expect((await report(tx, plan.id)).test?.groups.map((g) => g.failed).sort()).toEqual([
          0, 1,
        ]);
      });
    },
  );

  it('finds a previous start two merges back', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{ workflow: await routine(tx) }]));
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection, { activity: 1 });
      const c = await seedIdentity(tx, connection, { activity: 2 });
      await enter(tx, plan.id, [a.memberId]);
      await mergeMembers(tx, { memberId: b.memberId, otherMemberId: a.memberId });
      const merged = await mergeMembers(tx, { memberId: c.memberId, otherMemberId: b.memberId });
      expect(merged.memberId).toBe(c.memberId);
      await enter(tx, plan.id, [c.memberId]);
      expect(await entries(tx, plan.id)).toHaveLength(2);
      expect((await tx.execute(sql`select member_id from routine_deliveries`)).rows).toEqual([
        { member_id: a.memberId },
      ]);
    });
  });

  it('starts the workflow for the survivor after undoing a merge', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{ workflow: await routine(tx) }]));
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection, { activity: 1 });
      await enter(tx, plan.id, [a.memberId]);
      expect(await entries(tx, plan.id)).toMatchObject([{ workflow_state: 'pending' }]);
      const merged = await mergeMembers(tx, { memberId: b.memberId, otherMemberId: a.memberId });
      expect(merged.memberId).toBe(b.memberId);
      if (!merged.linkId) throw new Error('Expected a merge');
      await unmergeLink(tx, merged.linkId, {
        by: { type: 'user' },
        reason: 'Two people',
        allowPinned: true,
      });
      await enter(tx, plan.id, [b.memberId]);
      const entry = (await entries(tx, plan.id)).find((e) => e.member_id === b.memberId);
      expect(entry?.workflow_state).toBe('pending');
      const { rows } = await tx.execute(
        sql`select event_id from routine_deliveries where member_id=${b.memberId}`,
      );
      expect(rows).toEqual([{ event_id: `outcome_${entry?.id}` }]);
    });
  });

  it('starts the winner for someone whose earlier start was skipped', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const flows = [await routine(tx), await routine(tx, 'INVITE')];
      const plan = await save(tx, definition(flows.map((workflow) => ({ workflow }))));
      const people = await join(tx, plan.id, 1);
      const [first] = await entries(tx, plan.id);
      await tx.execute(sql`update routine_deliveries set status='skipped',finished_at=now()`);
      const workflow = flows[first?.group_index ?? -1];
      if (!workflow) throw new Error('Missing workflow');
      await save(tx, definition([{ workflow }]), {
        id: plan.id,
        revision: 1,
      });
      await enter(tx, plan.id, people);
      expect(await entries(tx, plan.id)).toContainEqual(
        expect.objectContaining({ revision: 2, workflow_state: 'pending' }),
      );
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

  it('expects an answer at the last deadline needed to fill the sample', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const { id } = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      await results(tx, id, [
        [10, 19],
        [12, 19],
      ]);
      await tx.execute(sql`with people as (insert into members select from generate_series(1,4) returning id),
        numbered as (select id,row_number() over() i from people)
        insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,state,group_index)
        select p.id,p.revision,p.definition,n.id,gen_random_uuid(),now()-interval '1 day'+i*interval '1 hour',
          now()+i*interval '1 hour',case when i=4 then 'excluded' else 'pending' end,
          case when i<4 then i%2 end from outcome_plans p,numbered n where p.id=${id}`);
      const { entries, test } = await report(tx, id);
      const pending = entries
        .filter((e) => e.state === 'pending')
        .map((e) => e.deadline)
        .sort();
      expect(test).toMatchObject({
        finished: 38,
        waiting: 3,
        joined: 41,
        leftOut: { already: 1 },
        expected: pending[1],
      });

      // Every deadline has passed, but a miss still waits a day for its recheck.
      const { rows } = await tx.execute<{ recheck: Date }>(
        sql`with due as (select id,row_number() over(order by deadline) i from outcome_cases
            where plan_id=${id} and state='pending'),
          moved as (update outcome_cases c set started_at=now()-interval '26 hours'+i*interval '1 minute',
            deadline=now()-interval '2 hours'+i*interval '1 minute',
            state=case when i=1 then 'incomplete' else 'met' end,
            next_check=case when i=1 then now()+interval '22 hours 1 minute' end
            from due where due.id=c.id returning c.next_check)
          select next_check recheck from moved where next_check is not null`,
      );
      expect((await report(tx, id)).test).toMatchObject({
        status: 'collecting',
        finished: 38,
        waiting: 3,
        expected: new Date(rows[0]?.recheck ?? 0).toISOString(),
      });
    });
  });

  it('keeps a five-digit deadline in the list, report and forecast', async () => {
    await t.db.tenant(await workspace(), async (tx) => {
      const { id } = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      await results(tx, id, [[20, 39]]);
      // One more person fills the sample, but the source dated their post in 9999.
      await tx.execute(sql`with person as (insert into members default values returning id)
        select enrol_outcome_for_holder(p,m.id,gen_random_uuid(),null,null,
          '9999-12-31 00:00:00.123987+00'::timestamptz,m.id)
        from outcome_plans p,person m where p.id=${id}`);
      const expected = '10000-01-01T00:00:00.123Z';
      expect((await listOutcomePlans(tx, true)).tests[0]?.expected).toBe(expected);
      const { test, trend } = await report(tx, id);
      expect(test?.expected).toBe(expected);
      expect(trend.end).toBe(expected);
    });
  });

  it('keeps PostgreSQL’s null for an infinite pending deadline', async () => {
    await t.db.tenant(await workspace(), async (tx) => {
      const { rows } = await tx.execute(sql`select
        ${outcomeMilliseconds(sql`max(deadline)`)} as "lastPending"
        from (values (now()), ('infinity'::timestamptz)) pending(deadline)`);
      expect(rows).toEqual([{ lastPending: null }]);
    });
  });

  it('ends the forecast at the last pending deadline across chart resolutions', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const { id } = await save(tx, { start: 'first', goal: 'contribution', hours: 24 });
      await results(tx, id, [[3, 5]]);
      // Put two deadlines in the same bucket, so the earlier one cannot set the end.
      await tx.execute(sql`update outcome_cases set group_index=null,
        state=case when state='missed' then 'pending' else state end,
        started_at=case when state='missed' then started_at+interval '8 days 8 hours' else started_at end,
        deadline=case when state='missed' then deadline+interval '8 days 8 hours' else deadline end
        where plan_id=${id}`);
      for (const days of [30, 730]) {
        const { entries, trend } = await report(tx, id, { days });
        const last = entries
          .filter((e) => e.state === 'pending')
          .map((e) => e.deadline)
          .sort()
          .at(-1);
        expect(trend.end).toBe(last);
        expect(trend.rows.at(-1)).toMatchObject({ series: 'Forecast', deadline: last });
      }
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
      expect(await evaluateOutcomes(tx)).toBe(0);
      const stored = await tx.execute(
        sql`select verdicts->'1'->'groups' as groups from outcome_plans where id=${plan.id}`,
      );
      expect(stored.rows[0]?.groups).toEqual([
        { met: 2, measured: 20 },
        { met: 18, measured: 20 },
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

  it('keeps the verdict through a correction, an older entry, a merge and erasure', async () => {
    const ws = await workspace();
    const { id, erase, verdict } = await t.db.tenant(ws, async (tx) => {
      const { id } = await save(
        tx,
        definition([{}, { workflow: await routine(tx) }], { people: 20 }),
      );
      await results(tx, id, [
        [0, 8],
        [9, 9],
      ]);
      const connection = await seedConnection(tx);
      const late = await seedIdentity(tx, connection);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      await enter(tx, id, [late.memberId, a.memberId, b.memberId]);
      await tx.execute(sql`update outcome_cases set started_at=now()-interval '3 days',deadline=now()-interval '2 days',
        group_index=case when member_id=${b.memberId} then 1 else 0 end,
        state=case when member_id=${b.memberId} then 'met' else 'missed' end,
        next_check=case when member_id=${late.memberId} then now() end where state='pending'`);
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at)
        values (${connection},'poll','succeeded',now(),now())`);
      expect(await evaluateOutcomes(tx)).toBe(1);
      const { test } = await report(tx, id);
      expect(test).toMatchObject({ status: 'winner', winner: 1, finished: 20, measured: 20 });
      const verdict = {
        status: test?.status,
        winner: test?.winner,
        finished: test?.finished,
        ended: test?.ended,
        groups: test?.groups.map(({ met, finished, likely, difference }) => ({
          met,
          finished,
          likely,
          difference,
        })),
      };
      const stored = await tx.execute(sql`select verdicts from outcome_plans where id=${id}`);
      expect(stored.rows).toEqual([
        {
          verdicts: {
            1: {
              groups: [
                { met: 0, measured: 10 },
                { met: 10, measured: 10 },
              ],
              ended: test?.ended,
            },
          },
        },
      ]);
      expect((await listOutcomePlans(tx, true)).plans[0]).not.toHaveProperty('verdicts');
      await tx.execute(sql`insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
        values(${late.id},${connection},'post',now()-interval '60 hours','late')`);
      await tx.execute(
        sql`update outcome_cases set next_check=now() where member_id=${late.memberId}`,
      );
      await evaluateOutcomes(tx);
      const corrected = await report(tx, id);
      expect(corrected.entries.find((e) => e.member === late.memberId)?.state).toBe('met');
      expect(corrected.test).toMatchObject(verdict);
      await results(tx, id, [[1, 1]]);
      expect((await report(tx, id)).test).toMatchObject({ ...verdict, measured: 21 });
      await mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId });
      expect((await report(tx, id)).test).toMatchObject({
        ...verdict,
        measured: 19,
        leftOut: { merged: 2 },
      });
      return { id, erase: late.memberId, verdict };
    });
    await redactMember(t.db, ws, { memberId: erase, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      expect((await report(tx, id)).test).toMatchObject({ ...verdict, measured: 18 });
      expect((await listOutcomePlans(tx, true)).tests[0]).toMatchObject(verdict);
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
      for (let i = 0; i < 24; i++)
        people.push((await seedIdentity(tx, connection, { externalId: `m${i}` })).memberId);
      await enter(tx, plan.id, people);
      const placed = await entries(tx, plan.id);
      const [a, b] = [0, 1].map((g) => placed.find((e) => e.group_index === g)?.member_id);
      if (!a || !b) throw new Error('Both groups need someone.');
      await tx.execute(sql`update outcome_cases set started_at=started_at-interval '1 hour'
        where plan_id=${plan.id} and member_id=${a}`);
      const started = (await report(tx, plan.id)).test?.started;
      const merged = await mergeMembers(tx, { memberId: a, otherMemberId: b });
      const { test, entries: rows } = await report(tx, plan.id);
      expect(test).toMatchObject({ joined: 22, leftOut: { merged: 2 } });
      // Someone left out later still joined, so the test did not start any later.
      expect(test?.started).toBe(started);
      expect(rows.filter((r) => r.merged).map((r) => r.member)).toEqual([
        merged.memberId,
        merged.memberId,
      ]);
      expect((await report(tx, plan.id, { measured: 'no' })).entries).toHaveLength(2);
      if (!merged.linkId) throw new Error('Expected a merge');
      await unmergeLink(tx, merged.linkId, {
        by: { type: 'user' },
        reason: 'Two people',
        allowPinned: true,
      });
      const restored = await report(tx, plan.id);
      expect(restored.test).toMatchObject({ joined: 23, leftOut: { merged: 1 } });
      expect(restored.entries.find((e) => e.member === merged.memberId)?.merged).toBe(false);
    });
  });

  it('allows edits when everyone was excluded before the draw', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const goalSegment = randomUUID();
      await tx.execute(sql`insert into segments(id,name) values(${goalSegment},'Regulars')`);
      const who = (await seedIdentity(tx, await seedConnection(tx))).memberId;
      await tx.execute(
        sql`insert into segment_memberships(segment_id,member_id) values(${goalSegment},${who})`,
      );
      const d = definition([{}, { workflow: await routine(tx) }], { goal: 'segment', goalSegment });
      const plan = await save(tx, d);
      await enter(tx, plan.id, [who]);
      expect(await entries(tx, plan.id)).toMatchObject([{ group_index: null }]);
      expect(await save(tx, { ...d, hours: 48 }, { id: plan.id, revision: 1 })).toMatchObject({
        revision: 2,
      });
    });
  });

  it('can activate a workflow past the first 200', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const last = await routine(tx, 'ZZZZZZ');
      await tx.execute(sql`insert into routine_destinations(id,url,topics,token_enc)
        select 'cr_'||gen_random_uuid(),replace(url,'ZZZZZZ',lpad(i::text,6,'0')),topics,token_enc
        from routine_destinations cross join generate_series(1,200) i where id=${last}`);
      expect((await listOutcomePlans(tx, true)).starts[200]?.id).toBe(last);
      expect(await save(tx, definition([{ workflow: last }]))).toMatchObject({ state: 'active' });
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
      const spec = definition([{}, { workflow: quiet }, { workflow: busy }]);
      const input = { definition: outcomeDefinition.parse(spec) };
      expect((await previewOutcome(tx, input)).forecast?.baseline).toBeNull();
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at)
        values (${connection},'poll','succeeded',now(),now())`);
      const preview = await previewOutcome(tx, input);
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
      const goalSegment = randomUUID();
      await tx.execute(
        sql`insert into segments(id,name,evaluated_at) values(${goalSegment},'Regulars',now())`,
      );
      await tx.execute(sql`insert into segment_memberships(segment_id,member_id,kind,entered_at)
        select ${goalSegment},member_id,'filter',now()-interval '9 days 12 hours' from identities`);
      const segment = await previewOutcome(tx, {
        definition: outcomeDefinition.parse({ ...spec, goal: 'segment', goalSegment }),
      });
      // A segment entry in the starting post's transaction cannot be a return.
      expect(segment.forecast?.baseline).toBe(0);
      const plain = await previewOutcome(tx, {
        definition: outcomeDefinition.parse({ start: 'first', goal: 'contribution', hours: 24 }),
      });
      expect(plain.forecast).toBeUndefined();
      // A starting source is free text, as the goal's is: an unknown one matches nobody.
      const elsewhere = await previewOutcome(tx, {
        definition: outcomeDefinition.parse({ ...spec, startSource: 'not-a-source' }),
      });
      expect(elsewhere.eligible).toBe(0);
    });
  });

  it.each(['activity', 'milestone', 'single'])('enrols from real activity (%s)', async (kind) => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const action = { workflow: await routine(tx) };
      const groups = kind === 'single' ? [action] : [{}, action];
      const plan = await save(
        tx,
        definition(
          groups,
          kind === 'activity'
            ? {}
            : { start: 'milestone', startActivity: undefined, startMilestone: 'award_given' },
        ),
      );
      const connection = await seedConnection(tx, 'github');
      const { id: identityId } = await seedIdentity(tx, connection, { externalId: 'live' });
      const activity = (
        await tx.execute<{
          id: string;
        }>(sql`insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
          values(${identityId},${connection},${kind === 'activity' ? 'post' : 'badge_granted'},clock_timestamp(),'live-1') returning id`)
      ).rows[0]?.id;
      if (!activity) throw new Error('No activity.');
      await tx.execute(sql`insert into outbound_events(topic,occurred_at,payload,activity_id)
        values('activity.created',clock_timestamp(),${JSON.stringify({ activity_id: activity })}::jsonb,${activity})`);
      await enrolActivities(tx, [activity]);
      expect(await entries(tx, plan.id)).toMatchObject([{ group_index: expect.any(Number) }]);
      if (kind === 'single')
        expect((await tx.execute(sql`select destination_id from routine_deliveries`)).rows).toEqual(
          [{ destination_id: action.workflow }],
        );
    });
  });

  it.each(['by hand', 'by filter', 'by filter with 600 others'])(
    'leaves out team members and bots who enter a starting segment %s',
    async (how) => {
      const ws = await workspace();
      const others = how.endsWith('others') ? 600 : 0;
      const { ada, staff, bot, segment, plans } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        const person = async (externalId: string) =>
          (await seedIdentity(tx, connection, { externalId })).memberId;
        const [ada, staff, bot] = [
          await person('ada'),
          await person('staff'),
          await person('robot'),
        ];
        const [team, champion] = await tx
          .insert(schema.tags)
          .values([{ name: 'team' }, { name: 'champion' }])
          .returning();
        if (!team || !champion) throw new Error('No tags.');
        await tx
          .insert(schema.memberTags)
          .values([
            { memberId: staff, tagId: team.id },
            ...[ada, staff, bot].map((memberId) => ({ memberId, tagId: champion.id })),
          ]);
        await tx.insert(schema.nonPersonAccounts).values({
          connectionId: connection,
          externalId: 'robot',
          evidence: 'bot',
          evidenceAt: new Date(),
          classifiedAt: new Date(),
        });
        if (how.endsWith('others'))
          await tx.execute(sql`with people as (insert into members select from generate_series(1,600) returning id)
            insert into member_tags(member_id,tag_id) select id,${champion.id} from people`);
        const segment = await createSegment(tx, { name: 'Champions' });
        const start = { start: 'segment', startSegment: segment.id, startActivity: undefined };
        const test = await save(tx, definition([{}, { workflow: await routine(tx) }], start));
        const plain = await save(tx, {
          ...start,
          goal: 'contribution',
          hours: 24,
        });
        await outlastStart(tx);
        return { ada, staff, bot, segment, plans: [test, plain] };
      });
      // Entries count from when the outcome started, so they come in a later transaction.
      await t.db.tenant(ws, async (tx) => {
        if (how === 'by hand')
          await addToSegment(tx, { segment: segment.id, memberIds: [ada, staff, bot] });
        else
          await updateSegment(tx, {
            segment: segment.id,
            definition: {
              filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }] },
            },
          });
        for (const plan of plans) {
          const joined = (await entries(tx, plan.id)).map((e) => e.member_id);
          expect(joined).toHaveLength(others + 1);
          expect(joined).toContain(ada);
          expect(joined).not.toContain(staff);
          expect(joined).not.toContain(bot);
        }
        // The segment itself still holds everybody.
        const { rows } = await tx.execute<{ n: number }>(
          sql`select count(*)::int n from segment_memberships where segment_id=${segment.id} and left_at is null`,
        );
        expect(rows[0]?.n).toBe(others + 3);
      });
    },
  );

  it('enrols nobody when merges move somebody who is in the segment already', async () => {
    const ws = await workspace();
    const { a, b, c, plans } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 1 });
      const b = await seedIdentity(tx, connection);
      const c = await seedIdentity(tx, connection, { activity: 2 });
      const segment = await createSegment(tx, { name: 'Champions' });
      await addToSegment(tx, { segment: segment.id, memberIds: [b.memberId] });
      const start = { start: 'segment', startSegment: segment.id, startActivity: undefined };
      const grouped = await save(tx, definition([{ workflow: await routine(tx) }], start));
      const plain = await save(tx, { ...start, goal: 'contribution', hours: 24 });
      await outlastStart(tx);
      return { a, b, c, plans: [grouped, plain] };
    });
    await t.db.tenant(ws, async (tx) => {
      const first = await linkPair(tx, b.id, a.id);
      const second = await linkPair(tx, a.id, c.id);
      await recordMergedSegmentChanges(tx, [
        ...(first.segmentChanges ?? []),
        ...(second.segmentChanges ?? []),
      ]);
      const { rows } = await tx.execute(sql`select payload->>'member_id' as member_id
          from outbound_events where topic='segment.member_entered'`);
      expect(rows).toContainEqual({ member_id: a.memberId });
      expect(rows).toContainEqual({ member_id: c.memberId });
      // B joined before the outcomes started. Only their accounts moved since.
      for (const plan of plans) expect(await entries(tx, plan.id)).toEqual([]);
      expect((await tx.execute(sql`select member_id from routine_deliveries`)).rows).toEqual([]);
    });
  });

  async function startAndGoal(tx: TenantTx) {
    const connection = await seedConnection(tx);
    const a = await seedIdentity(tx, connection);
    const b = await seedIdentity(tx, connection, { activity: 1 });
    const goal = await createSegment(tx, { name: 'Goal' });
    const start = await createSegment(tx, { name: 'Start' });
    const mergeAndUndo = async () => {
      const result = await mergeMembers(tx, {
        memberId: b.memberId,
        otherMemberId: a.memberId,
        actor: userActor,
      });
      expect(result.memberId).toBe(b.memberId);
      await unmergeLink(tx, result.linkId as string, {
        by: userActor,
        allowPinned: true,
        reason: 'separate people',
      });
    };
    return { a, b, goal, start, mergeAndUndo };
  }

  it('keeps the already-in-goal exclusion after undo', async () =>
    t.db.tenant(await workspace(), async (tx) => {
      const { a, goal, start, mergeAndUndo } = await startAndGoal(tx);
      for (const segment of [goal.id, start.id])
        await addToSegment(tx, { segment, memberIds: [a.memberId] });
      const definition = outcomeDefinition.parse({
        start: 'segment',
        startSegment: start.id,
        goal: 'segment',
        goalSegment: goal.id,
        manual: true,
        hours: 24,
      });
      expect(await previewOutcome(tx, { definition })).toMatchObject({
        candidates: 1,
        eligible: 0,
      });
      await mergeAndUndo();
      expect(await previewOutcome(tx, { definition })).toMatchObject({
        candidates: 1,
        eligible: 0,
      });
    }));

  it('does not borrow the other person’s audience before the merge', async () =>
    t.db.tenant(await workspace(), async (tx) => {
      const { a, b, goal, start, mergeAndUndo } = await startAndGoal(tx);
      await addToSegment(tx, { segment: goal.id, memberIds: [a.memberId] });
      await addToSegment(tx, { segment: start.id, memberIds: [b.memberId] });
      const definition = outcomeDefinition.parse({
        start: 'segment',
        startSegment: start.id,
        goal: 'contribution',
        audience: [{ type: 'segment', id: goal.id }],
        hours: 24,
      });
      expect(await previewOutcome(tx, { definition })).toMatchObject({
        candidates: 1,
        eligible: 0,
      });
      await mergeAndUndo();
      expect(await previewOutcome(tx, { definition })).toMatchObject({
        candidates: 1,
        eligible: 0,
      });
    }));

  it('cannot meet a closed window with another person’s membership brought over later', async () =>
    t.db.tenant(await workspace(), async (tx) => {
      const { a, b, goal, start, mergeAndUndo } = await startAndGoal(tx);
      const definition = outcomeDefinition.parse({
        start: 'segment',
        startSegment: start.id,
        goal: 'segment',
        goalSegment: goal.id,
        manual: true,
        hours: 48,
      });
      await tx.execute(sql`with plan as (
      insert into outcome_plans(name,definition,state,since,request_key)
      values('Trial',${JSON.stringify(definition)}::jsonb,'active',now()-interval '5 days','trial-merge') returning *)
      insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,next_check)
      select id,revision,definition||'{"segmentVersion":1}'::jsonb,${b.memberId},gen_random_uuid(),
        now()-interval '3 days',now()-interval '1 day',now()-interval '1 day' from plan`);
      // A had the explicit goal two days ago. B never did. Both graph changes are today.
      await tx.execute(sql`insert into segment_members(segment_id,member_id,created_by_type,created_at)
      values(${goal.id},${a.memberId},'system',now()-interval '2 days')`);
      await tx.execute(sql`insert into segment_memberships(segment_id,member_id,kind,entered_at,entered_reason)
      values(${goal.id},${a.memberId},'explicit',now()-interval '2 days','{"by":"segment.added"}')`);
      await mergeAndUndo();
      await refreshSegment(tx, goal.id);
      expect(await evaluateOutcomes(tx)).toBe(1);
      expect(await tx.select().from(schema.outcomeCases)).toMatchObject([
        { state: 'missed', observedAt: null },
      ]);
    }));

  async function joinBothGroups(tx: TenantTx, plan: string) {
    for (let i = 0; i < 10; i++) {
      await join(tx, plan, 12);
      const people = await entries(tx, plan);
      if (people.some((e) => e.group_index === 0) && people.some((e) => e.group_index === 1))
        return people;
    }
    throw new Error('Expected people in both groups');
  }
  const sent = (tx: TenantTx, topic: string) =>
    tx
      .execute<{ data: Record<string, unknown> }>(
        sql`select data from signal_deliveries where topic=${topic} order by created_at,id`,
      )
      .then((r) => r.rows.map((x) => x.data));

  it('says in a webhook which version of the filter somebody entered by', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
        values('Amplitude','des_1','{}',array['segment.member_entered'],true)`);
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      const filter = { field: 'contact.tags' as const, op: 'any_of' as const, value: ['champion'] };
      await tx.insert(schema.tags).values({ name: 'champion' });
      await createSegment(tx, { name: 'Champions', definition: { filter } });
      await tagMember(tx, { memberId, tag: 'champion' });
      const [data] = await sent(tx, 'segment.member_entered');
      expect(data).toMatchObject({ membership: { version: 1 } });
    });
  });

  it('names the group in webhooks, for analytics tools to compare', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
        values('Amplitude','des_1','{}',array['outcome.enrolled','outcome.evaluated','outcome.revised','workflow.dispatched'],true)`);
      const welcome = await routine(tx);
      const plan = await save(tx, definition([{}, { workflow: welcome }]));
      const people = await joinBothGroups(tx, plan.id);
      const arm = (e: { group_index: number | null }) => ({
        outcome_name: 'Welcome',
        experiment_id: `${plan.id}-1`,
        experiment_name: 'Welcome',
        ...(e.group_index
          ? {
              variation_id: 'B',
              variation_name: 'Claude routine',
              variation_workflow_id: welcome,
            }
          : { variation_id: 'A', variation_name: 'No action' }),
      });
      const enrolled = await sent(tx, 'outcome.enrolled');
      expect(new Set(enrolled.map((d) => d.variation_id))).toEqual(new Set(['A', 'B']));
      for (const e of people) {
        const data = enrolled.find((d) => d.case_id === e.id);
        expect(data).toMatchObject(arm(e));
        expect(data).toHaveProperty('state', 'pending');
        // The control has no workflow, and never an empty one.
        if (!e.group_index) expect(data).not.toHaveProperty('variation_workflow_id');
      }

      // Late results and corrections keep their group after rollout.
      const ended = await save(tx, definition([{ workflow: welcome }]), {
        id: plan.id,
        revision: plan.revision,
      });
      expect(ended.revision).toBe(2);
      await tx.execute(sql`update outcome_cases set state='missed' where plan_id=${plan.id}`);
      await tx.execute(
        sql`update outcome_cases set state='met',observed_id=gen_random_uuid() where plan_id=${plan.id}`,
      );
      for (const topic of ['outcome.evaluated', 'outcome.revised']) {
        const events = await sent(tx, topic);
        for (const e of people)
          expect(events.find((d) => d.case_id === e.id)).toMatchObject(arm(e));
      }

      // A run that the outcome started can be joined to the same person's entry.
      const b = people.find((e) => e.group_index === 1);
      await tx.execute(sql`with d as (insert into workflow_definitions(subscription_id,principal,plan,revision,enabled)
          values(${welcome},'user','{"name":"Say hello"}',1,true) returning id)
        insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
        select id,'routine',${welcome},'outcome_'||${b?.id}::text,'transport' from d`);
      expect(await sent(tx, 'workflow.dispatched')).toMatchObject([
        {
          workflow_id: welcome,
          case_id: b?.id,
          plan_id: plan.id,
          revision: 1,
          outcome_name: 'Welcome',
          experiment_id: `${plan.id}-1`,
          variation_id: 'B',
          variation_name: 'Say hello',
        },
      ]);

      // Once the winner goes to everyone it is no longer an experiment.
      await join(tx, ended.id, 1);
      const rollout = (await sent(tx, 'outcome.enrolled')).find((d) => d.revision === 2);
      expect(rollout).toMatchObject({ outcome_name: 'Welcome', state: 'pending' });
      expect(Object.keys(rollout ?? {}).join()).not.toMatch(/experiment|variation/);
    });
  });

  it('keeps the original experiment and routine names when a later version swaps groups', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
        values('Amplitude','des_1','{}',array['outcome.evaluated'],true)`);
      const groups = [{ workflow: await routine(tx) }, { workflow: await routine(tx, 'INVITE') }];
      const plan = await save(tx, definition(groups));
      const people = await joinBothGroups(tx, plan.id);
      // saveOutcome disallows changing a test after people join.
      await tx.execute(sql`update outcome_plans set revision=2,
        definition=jsonb_set(definition,'{groups}',${JSON.stringify([...groups].reverse())}::jsonb) where id=${plan.id}`);
      await tx.execute(sql`update routine_destinations set disabled_at=now(),archived_at=now()
        where id=${groups[1]?.workflow}`);
      const starts = await outcomeStarts(tx, false);
      await tx.execute(sql`update outcome_cases set state='met' where plan_id=${plan.id}`);
      const events = await sent(tx, 'outcome.evaluated');
      for (const e of people) {
        const workflow = groups[e.group_index ?? -1]?.workflow;
        expect(events.find((d) => d.case_id === e.id)).toMatchObject({
          experiment_id: `${plan.id}-1`,
          variation_id: e.group_index === 0 ? 'A' : 'B',
          variation_workflow_id: workflow,
          variation_name: starts.find((s) => s.id === workflow)?.name,
        });
      }
    });
  });

  it('omits the experiment for malformed groups and out-of-range slots', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const plan = await save(tx, definition([{}, { workflow: await routine(tx) }]));
      const { rows } =
        await tx.execute(sql`select outcome_experiment(${plan.id},1,spec,slot) as data
        from (values ('{"groups":null}'::jsonb,0),('{"groups":{}}',0),('{"groups":"bad"}',0),('{}',0),
          ('{"groups":[{},{}]}',-1),('{"groups":[{},{}]}',2),('{"groups":[{},{}]}',7),
          ('{"groups":[{},{}]}',2147483647),('{"groups":[{},{},{},{},{}]}',4)) bad(spec,slot)`);
      expect(rows).toEqual(Array(9).fill({ data: {} }));
    });
  });

  it('enrols from a workflow and records the result without an enabled webhook', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const workflow = await routine(tx);
      const plan = await save(tx, definition([{ workflow }]));
      const [member] = await join(tx, plan.id, 1);
      await tx.execute(sql`with d as (insert into workflow_definitions(subscription_id,principal,plan,revision,enabled)
          values(${workflow},'user','{"name":"Say hello"}',1,true) returning id)
        insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
        select d.id,'routine',r.destination_id,r.event_id,r.id from d,routine_deliveries r`);
      const follow = await save(tx, {
        start: 'workflow',
        workflow,
        goal: 'contribution',
        hours: 24,
      });
      await tx.execute(sql`insert into workflow_runs(dispatch_id,execution_key,principal)
        select id,'first','user' from workflow_dispatches`);
      expect(await entries(tx, follow.id)).toMatchObject([{ member_id: member }]);
      const { rows } = await tx.execute(
        sql`update outcome_cases set state='met' where plan_id=${follow.id} returning state`,
      );
      expect(rows).toEqual([{ state: 'met' }]);
      expect((await tx.execute(sql`select id from signal_deliveries`)).rows).toEqual([]);
    });
  });

  it('claims erasures ahead of ordinary signals without spending held attempts', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      await listen(tx, 'outcome.enrolled', 'subject.erased');
      await tx.execute(sql`insert into signal_deliveries(hook_id,topic,data,state,next_try)
        select id,'outcome.enrolled','{}',s,now()-interval '1 hour'
        from signal_webhooks cross join unnest(array['queued','retry','waiting']) s`);
      await tx.execute(sql`insert into signal_deliveries(hook_id,topic,data)
        select id,'subject.erased','{}' from signal_webhooks`);
    });
    const publish = vi.fn<EventsClient['publish']>();
    const client = { publish, attempts: async () => ({ attempts: [] }) } as unknown as EventsClient;
    await pauseHosting(t);
    try {
      expect(await drainSignals(t.db, ws, client, 1, true)).toBe(1);
      expect(publish.mock.calls[0]?.[0].topic).toBe('subject.erased');
      expect(await drainSignals(t.db, ws, client, 1, true)).toBe(0);
      const held = await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        select state, attempts from signal_deliveries where topic='outcome.enrolled' order by state`),
      );
      expect(held.rows).toEqual(
        ['queued', 'retry', 'waiting'].map((state) => ({ state, attempts: 0 })),
      );
    } finally {
      await setHosting(t, null);
    }
    expect(await drainSignals(t.db, ws, client, 3, true)).toBe(3);
    expect(publish.mock.calls[1]?.[0].topic).toBe('outcome.enrolled');
  });

  it('publishes an example subject and workflow for an outcome test delivery', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      const id = randomUUID();
      await tx.execute(sql`insert into signal_webhooks(id,name,destination,filters,topics)
        values(${id},'Amplitude','des_1','{}',array['outcome.enrolled','outcome.evaluated'])`);
      await changeSignalWebhook(tx, { id, action: 'test' });
    });
    const publish = vi.fn<EventsClient['publish']>();
    await drainSignals(t.db, ws, { publish } as unknown as EventsClient);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      topic: 'outcome.enrolled',
      data: {
        test: true,
        subject_ref: expect.stringMatching(/^[0-9a-f]{64}$/),
        variation_workflow_id: expect.stringMatching(/^cr_[0-9a-f-]{36}$/),
      },
    });
  });

  const listen = (tx: TenantTx, ...topics: string[]) =>
    tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
      values('Amplitude','des_1','{}',${sql.param(topics)}::text[],true)`);

  it('does not tie a run to somebody already erased', async () => {
    const ws = await workspace();
    const { member, plan } = await t.db.tenant(ws, async (tx) => {
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      await listen(tx, 'workflow.dispatched', 'workflow.started', 'workflow.subject_linked');
      const workflow = await routine(tx, 'CLEANUP', ['member.redacted']);
      await tx.execute(sql`insert into workflow_definitions(subscription_id,principal,plan,revision,enabled)
        values(${workflow},'user','{"name":"Clean up"}',1,true)`);
      const plan = await save(tx, { start: 'workflow', workflow, goal: 'contribution', hours: 24 });
      return { member: memberId, plan };
    });
    await redactMember(t.db, ws, { memberId: member, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`select id from outbound_events where topic='member.redacted' and payload->>'member_id'=${member}`,
      );
      expect(rows).toHaveLength(1);
      await tx.execute(sql`insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
        select id,'routine',subscription_id,${rows[0]?.id},'transport' from workflow_definitions`);
      await tx.execute(sql`insert into workflow_runs(dispatch_id,execution_key,principal)
        select id,'first','user' from workflow_dispatches`);
      // The run is still reported. Only the person is left out.
      const events = await tx.execute(
        sql`select topic,member_id,data ? 'role' as role from signal_deliveries order by topic`,
      );
      expect(events.rows).toEqual([
        { topic: 'workflow.dispatched', member_id: null, role: false },
        { topic: 'workflow.started', member_id: null, role: false },
      ]);
      expect((await tx.execute(sql`select id from outcome_cases`)).rows).toEqual([]);
      expect(await previewOutcome(tx, plan)).toMatchObject({ candidates: 0, eligible: 0 });
    });
  });

  it('keeps an erasure out while a run is being reported', async () => {
    const ws = await workspace();
    const reporter = { principal: 'user', client: '', owner: true } as OperationsAccess;
    const run = { subscription: 'cr_none', delivery: 'none', execution_key: 'first' };
    const progress = { run_id: randomUUID(), update_id: 'first', sequence: 1, state: 'running' };
    const callback = { subscription: 'cr_none', delivery: 'none', action: 'finish' };
    for (const report of [
      (tx: TenantTx) => startRun(tx, reporter, run as Parameters<typeof startRun>[2]),
      (tx: TenantTx) =>
        reportProgress(tx, reporter, { steps: [], ...progress } as unknown as Parameters<
          typeof reportProgress
        >[2]),
      (tx: TenantTx) =>
        automationCallback(tx, reporter, callback as Parameters<typeof automationCallback>[2]),
    ])
      await t.db.tenant(ws, async (tx) => {
        await expect(report(tx)).rejects.toThrow();
        // The vault fence, which an erasure takes exclusive before it reads anything.
        const { rows } = await t.db.redactor(ws, (other) =>
          other.execute(
            sql`select pg_try_advisory_xact_lock(20260910, hashtext((${ws}::uuid)::text)) as free`,
          ),
        );
        expect(rows).toEqual([{ free: false }]);
      });
  });

  it('clears a correction and workflow result sent after a split when the account that left is erased', async () => {
    const ws = await workspace();
    const split = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 2 });
      const b = await seedIdentity(tx, connection);
      const merged = await linkPair(tx, a.id, b.id);
      const plan = await save(tx, definition([{ workflow: await routine(tx) }]));
      await listen(tx, 'outcome.revised', 'workflow.finished');
      await enter(tx, plan.id, [a.memberId]);
      return { a, b, plan: plan.id, link: merged.linkId };
    });
    await t.db.tenant(ws, async (tx) => {
      await unmergeLink(tx, split.link, { by: { type: 'user' }, reason: 'different people' });
    });
    const corrected = await t.db.tenant(ws, async (tx) => {
      const { rows } = await tx.execute<{ member_id: string }>(
        sql`update outcome_cases set state='missed' where plan_id=${split.plan} returning member_id`,
      );
      await tx.execute(sql`update outcome_cases set state='met' where plan_id=${split.plan}`);
      await tx.execute(sql`with d as (insert into workflow_definitions(subscription_id,principal,plan,revision,enabled)
          select destination_id,'user','{"name":"Say hello"}',1,true from routine_deliveries returning id)
        insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
        select d.id,'routine',r.destination_id,r.event_id,r.id from d,routine_deliveries r`);
      await tx.execute(sql`insert into workflow_runs(dispatch_id,execution_key,principal,state)
        select id,'first','user','completed' from workflow_dispatches`);
      const [entry] = await entries(tx, split.plan);
      expect(await sent(tx, 'workflow.finished')).toMatchObject([{ case_id: entry?.id }]);
      await tx.execute(
        sql`select queue_signal('workflow.finished',${split.a.memberId},'{"workflow_id":"other"}')`,
      );
      // Put both results and the unrelated signal beyond the split's clock margin.
      await tx.execute(sql`update signal_deliveries set created_at=now()+interval '1 hour'`);
      return rows[0]?.member_id;
    });
    // The entry stays on the profile the account left.
    expect(corrected).toBe(split.a.memberId);
    const { rows: left } = await t.db.tenant(ws, (tx) =>
      tx.execute<{ member_id: string }>(
        sql`select member_id from identities where id=${split.b.id}`,
      ),
    );
    expect(left[0]?.member_id).not.toBe(split.a.memberId);
    await redactMember(t.db, ws, {
      memberId: left[0]?.member_id ?? '',
      reason: 'erasure request',
    });
    await t.db.tenant(ws, async (tx) => {
      const { rows } = await tx.execute(sql`select c.state as entry,d.state,d.member_id,d.data
        from outcome_cases c cross join signal_deliveries d where d.topic='outcome.revised'`);
      expect(rows).toEqual([{ entry: 'erased', state: 'erased', member_id: null, data: {} }]);
      const finished = await tx.execute(sql`select state,member_id,data from signal_deliveries
        where topic='workflow.finished' order by state`);
      expect(finished.rows).toEqual([
        { state: 'erased', member_id: null, data: {} },
        { state: 'queued', member_id: split.a.memberId, data: { workflow_id: 'other' } },
      ]);
    });
  });

  it('puts nobody who was already in the target segment in a group', async () => {
    const ws = await workspace();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
        values('Amplitude','des_1','{}',array['outcome.enrolled'],true)`);
      const segment = await createSegment(tx, { name: 'Champions' });
      const connection = await seedConnection(tx);
      const { memberId } = await seedIdentity(tx, connection);
      await addToSegment(tx, { segment: segment.id, memberIds: [memberId] });
      const plan = await save(
        tx,
        definition([{}, { workflow: await routine(tx) }], {
          goal: 'segment',
          goalSegment: segment.id,
        }),
      );
      await enter(tx, plan.id, [memberId]);
      const { rows } = await tx.execute<{ data: Record<string, unknown> }>(
        sql`select data from signal_deliveries`,
      );
      expect(rows).toMatchObject([{ data: { state: 'excluded', outcome_name: 'Welcome' } }]);
      expect(Object.keys(rows[0]?.data ?? {}).join()).not.toMatch(/experiment|variation/);
    });
  });

  it('asks who an account was on when it posted, for every post read together', async () => {
    const ws = await workspace();
    const post = (tx: TenantTx, by: { id: string; connectionId: string }) =>
      tx
        .execute<{ id: string }>(sql`with a as (
          insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
          values(${by.id},${by.connectionId},'post',clock_timestamp(),${randomUUID()}) returning id,occurred_at)
          insert into outbound_events(topic,occurred_at,payload,activity_id)
          select 'activity.created',occurred_at,jsonb_build_object('activity_id',id),id from a
          returning activity_id as id`)
        .then(({ rows }) => rows[0]?.id as string);
    const f = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const [invited, other, third] = [
        await seedIdentity(tx, connection),
        await seedIdentity(tx, connection, { activity: 3 }),
        await seedIdentity(tx, connection),
      ];
      const segment = await createSegment(tx, { name: 'Invited' });
      await addToSegment(tx, { segment: segment.id, memberIds: [invited.memberId] });
      const plan = await save(
        tx,
        definition([{}], { groups: undefined, audience: [{ type: 'segment', id: segment.id }] }),
      );
      return { invited, other, third, plan };
    });
    const first = await t.db.tenant(ws, (tx) => post(tx, f.invited));
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: f.other.memberId, otherMemberId: f.invited.memberId }),
    );
    await t.db.tenant(ws, async (tx) => {
      // Somebody else's, after the merge.
      await enrolActivities(tx, [first, await post(tx, f.third)]);
      expect(await entries(tx, f.plan.id)).toMatchObject([{ member_id: f.other.memberId }]);
    });
  });
});
