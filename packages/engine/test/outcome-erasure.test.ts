import { readFile } from 'node:fs/promises';
import type { TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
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
import { evaluateOutcomes } from '../src/outcomes.js';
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

  it.each(['case', 'dispatch', 'event'])(
    'clears writes committed while waiting for the %s',
    async (lock) => {
      const ws = await seedWorkspace(t.system);
      const { memberId, event } = await t.db.tenant(ws, async (tx) => {
        const { memberId } = await seedIdentity(tx, await seedConnection(tx));
        await setup(tx);
        const event = await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: memberId, sources: ['github'] },
        });
        if (lock !== 'event') await dispatch(tx, event.id, 'routine');
        if (lock === 'case') {
          await run(tx);
          await tx.execute(sql`update outcome_cases set deadline=now(),next_check=now()`);
        }
        return { memberId, event };
      });

      let erasing: ReturnType<typeof redactMember> | undefined;
      try {
        await t.db.tenant(ws, async (tx) => {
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
          else await dispatch(tx, event.id, 'mcp');
        });
      } finally {
        await erasing;
      }

      await t.db.tenant(ws, async (tx) => {
        const topics = ['workflow.dispatched'];
        if (lock !== 'event')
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
          lock === 'event'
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

  it('clears a run signal about an account split off before the run finished', async () => {
    const ws = await seedWorkspace(t.system);
    const { kept, account } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const kept = await seedIdentity(tx, connection, { activity: 3 });
      const account = await seedIdentity(tx, connection, { activity: 1 });
      await mergeMembers(tx, {
        memberId: kept.memberId,
        otherMemberId: account.memberId,
        reason: 'Same person',
      });
      await setup(tx);
      await tx.execute(
        sql`update signal_webhooks set topics=topics||array['workflow.finished','member.split']`,
      );
      for (const { id } of [kept, account]) {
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
        await dispatch(tx, event.id, 'mcp');
      }
      await run(tx);
      return { kept, account };
    });
    const split = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, account.id, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'Different people',
      }),
    );
    // Rows within 100 ms of a split belong to both sides.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await t.db.tenant(ws, (tx) => tx.execute(sql`update workflow_runs set state='completed'`));
    await redactMember(t.db, ws, { memberId: split.toMemberId, reason: 'erasure request' });
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select state,member_id,data->>'identity_ref' is not null as named
        from signal_deliveries where topic='workflow.finished' order by state`),
    );
    expect(rows).toEqual([
      { state: 'erased', member_id: null, named: false },
      { state: 'queued', member_id: kept.memberId, named: true },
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
});
