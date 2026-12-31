import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { lockWorkspace } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  evaluateOutcomes,
  listOutcomePlans,
  outcomeDefinition,
  previewOutcome,
} from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('outcome erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function setup(tx: TenantTx) {
    await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
      values('Analytics','des_1','{}',array['workflow.dispatched','workflow.started',
        'workflow.subject_linked','outcome.enrolled','outcome.evaluated'],true)`);
    await tx.execute(sql`insert into workflow_definitions(subscription_id,principal,revision,enabled)
      values('welcome','user',1,true)`);
    await tx.execute(sql`insert into outcome_plans(name,definition,state,request_key)
      values('Welcome','{"start":"workflow","workflow":"welcome","goal":"contribution","hours":24,"audience":[]}',
        'active','welcome')`);
  }

  const dispatch = (tx: TenantTx, event: string, tenant: string) =>
    tx.execute(sql`insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
      select id,${tenant},subscription_id,${event},${`transport_${event}`} from workflow_definitions`);
  const run = (tx: TenantTx) =>
    tx.execute(sql`insert into workflow_runs(dispatch_id,execution_key,principal)
      select id,'initial','user' from workflow_dispatches`);

  it.each(['case', 'dispatch', 'event', 'split activity event'])(
    'clears writes committed while waiting for the %s',
    async (lock) => {
      const ws = await seedWorkspace(t.system);
      const split = lock === 'split activity event' ? await splitActivities(ws, 'late') : undefined;
      const waitsOnEvent = lock === 'event' || split !== undefined;
      const { memberId, event } = await t.db.tenant(ws, async (tx) => {
        if (split) {
          await tx.execute(sql`update signal_webhooks set topics=array['workflow.dispatched']`);
          return { memberId: split.erased, event: { id: split.moved } };
        }
        const { memberId } = await seedIdentity(tx, await seedConnection(tx));
        await setup(tx);
        const event = await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: memberId, sources: ['github'] },
        });
        if (!waitsOnEvent) await dispatch(tx, event.id, 'routine');
        if (lock === 'case') {
          await run(tx);
          await tx.execute(sql`update outcome_cases set deadline=now(),next_check=now()`);
        }
        return { memberId, event };
      });

      let erasing: ReturnType<typeof redactMember> | undefined;
      try {
        await t.db.tenant(ws, async (tx) => {
          if (lock === 'case') await lockWorkspace(tx, 'shared');
          const held = await tx.execute(
            lock === 'case'
              ? sql`select id from outcome_cases where next_check<=now() for update skip locked`
              : lock === 'dispatch'
                ? sql`select id from workflow_dispatches where event_key=${event.id} for update`
                : sql`select id from outbound_events where id=${event.id} for update`,
          );
          expect(held.rows).toHaveLength(1);
          const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() pid`);
          erasing = redactMember(t.db, ws, { memberId, reason: 'erasure request' });
          // Observe from outside the writer's transaction so each poll sees new sessions.
          await expect
            .poll(
              async () => {
                const wait = await t.superuser.query(
                  'select 1 from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))',
                  [rows[0]?.pid],
                );
                return wait.rows.length;
              },
              { timeout: 10000 },
            )
            .toBe(1);
          if (lock === 'case') expect(await evaluateOutcomes(tx)).toBe(1);
          else if (lock === 'dispatch') await run(tx);
          else {
            await dispatch(tx, event.id, 'mcp');
            if (split) {
              // Outside the split's 100 ms clock margin.
              const signal = await tx.execute(sql`update signal_deliveries
                set created_at=now()+interval '1 hour' returning member_id`);
              expect(signal.rows).toEqual([{ member_id: split.kept.memberId }]);
            }
          }
        });
      } finally {
        await erasing;
      }

      await t.db.tenant(ws, async (tx) => {
        const topics = ['workflow.dispatched'];
        if (!waitsOnEvent)
          topics.push('workflow.started', 'workflow.subject_linked', 'outcome.enrolled');
        if (lock === 'case') topics.push('outcome.evaluated');
        const signals =
          await tx.execute(sql`select topic,state,member_id,related_members,data,next_try
        from signal_deliveries order by topic`);
        expect(signals.rows).toEqual(
          topics.sort().map((topic) => ({
            topic,
            state: 'erased',
            member_id: null,
            related_members: null,
            data: {},
            next_try: null,
          })),
        );
        const cases = await tx.execute(
          sql`select state,member_id,next_check,observed_id,action_id from outcome_cases`,
        );
        expect(cases.rows).toEqual(
          waitsOnEvent
            ? []
            : [
                {
                  state: 'erased',
                  member_id: null,
                  next_check: null,
                  observed_id: null,
                  action_id: null,
                },
              ],
        );
      });
    },
  );

  async function splitActivities(
    ws: string,
    mode: 'routine' | 'mcp' | 'third' | 'expired' | 'late',
  ) {
    const fixture = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const kept = await seedIdentity(tx, connection, { activity: 3 });
      const account = await seedIdentity(tx, connection, { activity: 1 });
      const third = mode === 'third' ? await seedIdentity(tx, connection) : undefined;
      for (const other of third ? [account, third] : [account])
        await mergeMembers(tx, {
          memberId: kept.memberId,
          otherMemberId: other.memberId,
          reason: 'Same person',
        });
      await setup(tx);
      // A dispatch need not have any workflow subscribers.
      if (mode === 'routine' || mode === 'mcp')
        await tx.execute(sql`update signal_webhooks set topics=array['outcome.enrolled']`);
      else
        await tx.execute(
          sql`update signal_webhooks set topics=${sql.param(third ? ['workflow.finished', 'member.split'] : ['workflow.finished'])}::text[]`,
        );
      const activity = async (id: string) => {
        const { rows } = await tx.execute<{ id: string }>(
          sql`select id from activity_events where identity_id=${id} limit 1`,
        );
        const event = await recordEvent(tx, {
          topic: 'activity.created',
          data: {
            member_id: kept.memberId,
            identity_id: id,
            activity_id: rows[0]?.id as string,
            connection_id: connection,
            source: 'github',
            type: 'message',
            ref: null,
            activity_at: new Date().toISOString(),
          },
        });
        return event.id;
      };
      const own = await activity(kept.id);
      const moved = await activity(account.id);
      await dispatch(tx, own, 'mcp');
      if (mode !== 'late') await dispatch(tx, moved, mode === 'routine' ? 'routine' : 'mcp');
      if (mode === 'routine') {
        await tx.execute(sql`insert into routine_destinations(id,url,topics,token_enc)
          values('welcome','https://example.invalid','{}','test')`);
        await tx.execute(sql`insert into routine_deliveries(id,destination_id,event_id,member_id)
          values(${`transport_${moved}`},'welcome',${moved},${kept.memberId})`);
      }
      if (third || mode === 'expired') await run(tx);
      return { kept, account, third, own, moved };
    });
    const split = (id: string) =>
      t.db.tenant(ws, (tx) =>
        splitMemberIdentity(tx, id, {
          by: { type: 'user' },
          allowPinned: true,
          reason: 'Different people',
        }),
      );
    const other = fixture.third && (await split(fixture.third.id)).toMemberId;
    const erased = (await split(fixture.account.id)).toMemberId;
    return { ...fixture, erased, other };
  }

  it.each(['routine', 'mcp'] as const)(
    'clears only the late %s run entry for the split account',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const { kept, erased, own } = await splitActivities(ws, mode);
      const anchor = await t.db.tenant(ws, async (tx) => {
        await run(tx);
        // Outside the split's 100 ms clock margin.
        await tx.execute(sql`update outcome_cases set created_at=now()+interval '1 hour'`);
        await tx.execute(sql`update signal_deliveries set created_at=now()+interval '1 hour'`);
        const { rows } = await tx.execute<{ id: string }>(sql`select r.id from workflow_runs r
        join workflow_dispatches d on d.id=r.dispatch_id where d.event_key=${own}`);
        return rows[0]?.id;
      });
      await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
      await t.db.tenant(ws, async (tx) => {
        const cases = await tx.execute(
          sql`select state,member_id,anchor_id from outcome_cases order by state`,
        );
        expect(cases.rows).toEqual([
          { state: 'erased', member_id: null, anchor_id: expect.any(String) },
          { state: 'pending', member_id: kept.memberId, anchor_id: anchor },
        ]);
        const signals =
          await tx.execute(sql`select state,member_id,data->>'anchor_id' as anchor from signal_deliveries
        where topic='outcome.enrolled' order by state`);
        expect(signals.rows).toEqual([
          { state: 'erased', member_id: null, anchor: null },
          { state: 'queued', member_id: kept.memberId, anchor },
        ]);
      });
    },
  );

  it.each([
    { mode: 'third', loss: 'another erasure strips the event' },
    { mode: 'expired', loss: 'the dispatch expires' },
  ] as const)('clears a late run signal after $loss', async ({ mode }) => {
    const ws = await seedWorkspace(t.system);
    const { kept, erased, other, own, moved } = await splitActivities(ws, mode);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update workflow_runs set state='completed'`);
      await tx.execute(
        sql`update signal_deliveries set created_at=now()+interval '1 hour' where topic='workflow.finished'`,
      );
    });
    if (other) {
      await redactMember(t.db, ws, { memberId: other, reason: 'erase third account first' });
      // As such an erasure left it before it kept other people's activity.
      await t.superuser.query(
        `update outbound_events set redacted_at = now(),
           payload = payload - array['activity_id', 'identity_id', 'type', 'ref'] where id = $1`,
        [moved],
      );
      await t.db.tenant(ws, async (tx) => {
        expect(
          (await tx.execute(sql`select activity_id from outbound_events where id=${moved}`)).rows,
        ).toEqual([{ activity_id: null }]);
        const late = await tx.execute(sql`select member_id from signal_deliveries
          where topic='workflow.finished' and data->>'trigger_ref'=${moved} and data ? 'identity_ref'`);
        expect(late.rows).toEqual([{ member_id: kept.memberId }]);
      });
    } else {
      await t.db.redactor(ws, (tx) =>
        tx.execute(sql`select erase_workflow_dispatches(${ws},array[${moved}])`),
      );
    }
    await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select state,member_id,data->>'trigger_ref' as trigger_ref,data ? 'identity_ref' as named
        from signal_deliveries where topic='workflow.finished' order by state`),
    );
    expect(rows).toEqual([
      { state: 'erased', member_id: null, trigger_ref: null, named: false },
      { state: 'queued', member_id: kept.memberId, trigger_ref: own, named: mode === 'third' },
    ]);
  });

  it('repairs queued signals and entries only for direct erasure markers', async () => {
    const ws = await seedWorkspace(t.system);
    const { erased, kept } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const erased = await seedIdentity(tx, connection);
      const kept = await seedIdentity(tx, connection);
      await setup(tx);
      await tx.execute(sql`select enrol_outcome(p,i.member_id,i.id,null,null,clock_timestamp())
        from outcome_plans p cross join identities i`);
      return { erased, kept };
    });
    await t.db.redactor(ws, (tx) =>
      tx.execute(sql`insert into audit_events(actor_type,action,subjects)
        values('user','member.redacted',${JSON.stringify({ memberId: erased.memberId, twinMemberIds: [kept.memberId] })}::jsonb)`),
    );
    const repair = await readFile(
      new URL('../../db/migrations/0391_erased_run_subject.sql', import.meta.url),
      'utf8',
    );
    for (let pass = 0; pass < 2; pass++) {
      await t.pool.query(repair);
      await t.db.tenant(ws, async (tx) => {
        const signals =
          await tx.execute(sql`select state,member_id,data,next_try is not null as queued
          from signal_deliveries order by state`);
        expect(signals.rows).toEqual([
          { state: 'erased', member_id: null, data: {}, queued: false },
          {
            state: 'queued',
            member_id: kept.memberId,
            data: expect.objectContaining({ anchor_id: kept.id }),
            queued: true,
          },
        ]);
        const cases =
          await tx.execute(sql`select state,member_id,anchor_id,next_check is not null as due
          from outcome_cases order by state`);
        expect(cases.rows).toEqual([
          {
            state: 'erased',
            member_id: null,
            anchor_id: expect.not.stringMatching(erased.id),
            due: false,
          },
          { state: 'pending', member_id: kept.memberId, anchor_id: kept.id, due: true },
        ]);
      });
    }
  });

  it('leaves the surrogate of an erased activity type out of the activity choices', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const kept = await seedIdentity(tx, connection, { activity: 1 });
      const erased = await seedIdentity(tx, connection, { activity: 1 });
      // A source's own word is replaced on erasure; Datum's vocabulary stays.
      await tx.execute(
        sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          values(${connection},'custom',${erased.id},'coffee with Ada',now()),
          (${connection},'odd',${kept.id},'erased:custom',now())`,
      );
      return erased.memberId;
    });
    const choices = () =>
      t.db.tenant(ws, async (tx) =>
        (await listOutcomePlans(tx, true)).activities.map(({ id }) => id),
      );
    expect(await choices()).toEqual(['coffee with Ada', 'erased:custom', 'message']);
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    expect(await choices()).toEqual(['erased:custom', 'message']);
  });

  it('estimates an outcome without erased members, as enrollment does', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIdentity(tx, connection, { activity: 1 });
      const erased = await seedIdentity(tx, connection, { activity: 1 });
      await tx.execute(sql`update activity_events set occurred_at=now()-interval '2 days'`);
      return erased.memberId;
    });
    const estimate = () =>
      t.db.tenant(ws, async (tx) => {
        const definition = outcomeDefinition.parse({
          start: 'activity',
          startActivity: 'message',
          goal: 'contribution',
          hours: 24,
        });
        return (await previewOutcome(tx, { definition })).candidates;
      });
    expect(await estimate()).toBe(2);
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    expect(await estimate()).toBe(1);
  });

  it('estimates a segment start without members who have been merged away', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const one = await seedIdentity(tx, connection);
      const two = await seedIdentity(tx, connection);
      const segment = randomUUID();
      await tx.execute(sql`insert into segments(id,name) values(${segment},'Regulars')`);
      await tx.execute(sql`insert into segment_memberships(segment_id,member_id,kind,entered_at)
        select ${segment},id,'explicit',now()-interval '2 days' from members`);
      const definition = outcomeDefinition.parse({
        start: 'segment',
        startSegment: segment,
        goal: 'contribution',
        hours: 24,
      });
      const estimate = async () => (await previewOutcome(tx, { definition })).candidates;
      expect(await estimate()).toBe(2);
      await tx.execute(sql`update members set status='tombstone',merged_into=${one.memberId}
        where id=${two.memberId}`);
      expect(await estimate()).toBe(1);
    });
  });
});
