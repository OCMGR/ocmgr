import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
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
import { evaluateOutcomes, outcomeReport, saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('who an outcome entry is about', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const inWorkspace = async (run: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), run);

  type Person = { id: string; memberId: string; connection: string };
  async function person(tx: TenantTx, kind: 'github' | 'discourse'): Promise<Person> {
    const connection = await seedConnection(tx, kind);
    return { ...(await seedIdentity(tx, connection)), connection };
  }
  const post = async (tx: TenantTx, by: Person, hoursAgo: number) =>
    (
      await tx.execute<{ id: string }>(sql`
        insert into activity_events(connection_id,identity_id,type,external_id,occurred_at)
        values (${by.connection},${by.id},'message',${randomUUID()},now()-make_interval(hours=>${hoursAgo}::int))
        returning id`)
    ).rows[0]?.id as string;
  /** An entry that began 25 hours ago and came due an hour ago. */
  async function entry(tx: TenantTx, who: Person, activity: string | null, goal: object) {
    const plan = await saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Return',
        state: 'active',
        request_key: randomUUID(),
        definition: { start: 'first', hours: 24, ...goal },
      }),
    );
    await tx.execute(sql`
      insert into outcome_cases(plan_id,revision,definition,anchor_id,activity_id,member_id,started_at,deadline,next_check)
      select id,revision,definition||'{"segmentVersion":1}',gen_random_uuid(),${activity}::uuid,${who.memberId},
        now()-interval '25 hours',now()-interval '1 hour',now() from outcome_plans where id=${plan.id}`);
    return plan.id;
  }
  const state = async (tx: TenantTx, plan: string) => {
    await evaluateOutcomes(tx);
    const { rows } = await tx.execute<{ state: string }>(
      sql`select state from outcome_cases where plan_id=${plan}`,
    );
    return rows[0]?.state;
  };
  /** The busier of the two stays. */
  async function merge(tx: TenantTx, busier: Person, other: Person) {
    for (const hoursAgo of [70, 60, 50]) await post(tx, busier, hoursAgo);
    const { memberId } = await mergeMembers(tx, {
      memberId: busier.memberId,
      otherMemberId: other.memberId,
    });
    expect(memberId).toBe(busier.memberId);
  }

  describe.each([
    ['their first post', true],
    ['something without a post', false],
  ])('started by %s', (_, posted) => {
    it('counts what somebody did after they were merged into another member', () =>
      inWorkspace(async (tx) => {
        const known = await person(tx, 'github');
        const newcomer = await person(tx, 'discourse');
        const first = await post(tx, newcomer, 25);
        const plan = await entry(tx, newcomer, posted ? first : null, { goal: 'contribution' });
        await merge(tx, known, newcomer);
        await post(tx, newcomer, 10);
        expect(await state(tx, plan)).toBe('met');

        await recomputeProfiles(tx, [known.memberId]);
        await tx.execute(sql`update member_profiles set attrs=attrs||'{"name":"Ada"}'
          where member_id=${known.memberId}`);
        const about = (member: string) =>
          outcomeReport(
            tx,
            { id: plan, member, limit: 10 } as Parameters<typeof outcomeReport>[1],
            true,
            true,
          );
        for (const member of [known.memberId, newcomer.memberId]) {
          const { entries } = await about(member);
          expect(entries).toHaveLength(1);
          expect(entries[0]).toMatchObject({ name: 'Ada', member: known.memberId });
        }
        expect((await about((await person(tx, 'github')).memberId)).entries).toEqual([]);
      }));
  });

  it('follows the account that started it through a split', () =>
    inWorkspace(async (tx) => {
      const known = await person(tx, 'github');
      const other = await person(tx, 'discourse');
      await merge(tx, known, other);
      const first = await post(tx, other, 25);
      const plan = await entry(tx, known, first, { goal: 'contribution' });
      await splitMemberIdentity(tx, other.id, {
        by: { type: 'user' },
        reason: 'Two people',
        allowPinned: true,
      });
      // Somebody else's post by now.
      await post(tx, known, 12);
      expect(await state(tx, plan)).not.toBe('met');
      await post(tx, other, 10);
      await tx.execute(sql`update outcome_cases set next_check=now()`);
      expect(await state(tx, plan)).toBe('met');
    }));

  it('measures again when the result was somebody else’s post, erased since', async () => {
    const ws = await seedWorkspace(t.system);
    const { known, plan } = await t.db.tenant(ws, async (tx) => {
      const known = await person(tx, 'github');
      const other = await person(tx, 'discourse');
      await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Analytics','des_test',array['outcome.evaluated'],'{}',true)`);
      const first = await post(tx, other, 25);
      const plan = await entry(tx, other, first, { goal: 'contribution' });
      await merge(tx, known, other);
      await post(tx, known, 12);
      expect(await state(tx, plan)).toBe('met');
      await splitMemberIdentity(tx, other.id, {
        by: { type: 'user' },
        reason: 'Two people',
        allowPinned: true,
      });
      return { known, plan };
    });
    await redactMember(t.db, ws, { memberId: known.memberId, reason: 'asked to be forgotten' });
    await t.db.tenant(ws, async (tx) => {
      const read = async () =>
        (
          await tx.execute<{ state: string; observed: string | null }>(
            sql`select state, observed_id as observed from outcome_cases where plan_id=${plan}`,
          )
        ).rows[0];
      expect(await read()).toEqual({ state: 'pending', observed: null });
      const told = async () =>
        (
          await tx.execute<{ state: string; result: string | null }>(
            sql`select state, data->>'state' as result from signal_deliveries order by created_at`,
          )
        ).rows;
      expect(await told()).toEqual([{ state: 'erased', result: null }]);
      const result = await state(tx, plan);
      expect(result).not.toBe('met');
      expect((await told()).at(-1)).toMatchObject({ result });
    });
  });

  it.each(['broken', 'running'])('does not certify a miss on a %s goal filter', (kind) =>
    inWorkspace(async (tx) => {
      const who = await person(tx, 'github');
      const { rows } = await tx.execute<{ id: string }>(
        sql`insert into segments(name) values('Champions') returning id`,
      );
      const goalSegment = rows[0]?.id as string;
      const plan = await entry(tx, who, null, { goal: 'segment', goalSegment, manual: true });
      await tx.execute(sql`update segments set
        evaluated_at=case when ${kind}='broken' then '9999-01-01T00:00:00Z'::timestamptz else now() end,
        refresh_queued_at=case when ${kind}='running' then now() end where id=${goalSegment}`);
      expect(await state(tx, plan)).toBe('incomplete');
    }),
  );

  it('keeps a segment reached before the merge', () =>
    inWorkspace(async (tx) => {
      const known = await person(tx, 'github');
      const newcomer = await person(tx, 'discourse');
      const { rows } = await tx.execute<{ id: string }>(
        sql`insert into segments(name) values('Champions') returning id`,
      );
      const goalSegment = rows[0]?.id as string;
      const plan = await entry(tx, newcomer, null, {
        goal: 'segment',
        goalSegment,
        manual: true,
      });
      for (const [who, hours] of [
        [known, 48],
        [newcomer, 12],
      ] as const)
        await tx.execute(sql`insert into segment_memberships(segment_id,member_id,kind,entered_at)
          values(${goalSegment},${who.memberId},'explicit',now()-make_interval(hours=>${hours}::int))`);
      await merge(tx, known, newcomer);
      expect(await state(tx, plan)).toBe('met');
    }));
});
