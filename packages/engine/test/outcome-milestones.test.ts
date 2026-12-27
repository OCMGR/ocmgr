import { randomUUID } from 'node:crypto';
import { OUTCOME_MILESTONES } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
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
import { ingest } from '../src/ingest.js';
import { mergeMembers } from '../src/merge-members.js';
import {
  enrolActivities,
  evaluateOutcomes,
  listOutcomePlans,
  previewOutcome,
  saveOutcome,
  saveOutcomeInput,
} from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

const start = { start: 'milestone', startMilestone: 'event_registered' };
const goal = { goal: 'milestone', goalMilestone: 'event_registered' };
const open = { start: 'activity', startActivity: 'open' };
async function plan(tx: TenantTx, d: Record<string, unknown>) {
  const p = await saveOutcome(
    tx,
    saveOutcomeInput.parse({
      name: 'Return',
      state: 'active',
      request_key: randomUUID(),
      definition: { goal: 'contribution', hours: 24, ...d },
    }),
  );
  await tx.execute(sql`update outcome_plans set since=now()-interval '2 days' where id=${p.id}`);
  return p;
}
async function account(tx: TenantTx, connector: string) {
  const connection = await seedConnection(tx, connector === 'circle' ? 'circle' : 'generic');
  await tx.execute(
    sql`update connections set config=jsonb_build_object('connector',${connector}::text) where id=${connection}`,
  );
  const { rows } = await tx.execute<{
    id: string;
    member: string;
  }>(sql`with m as (insert into members default values returning id)
 insert into identities(connection_id,source_kind,external_id,member_id)
 select c.id,c.kind,${randomUUID()},m.id from connections c,m where c.id=${connection} returning id,member_id member`);
  const person = rows[0];
  if (!person) throw new Error('No account');
  return { ...person, connection };
}
async function event(
  tx: TenantTx,
  who: { id: string; connection: string },
  type: string,
  hours = 25,
  payload: Record<string, string> = {},
) {
  const { rows } = await tx.execute<{
    id: string;
  }>(sql`insert into activity_events(identity_id,connection_id,type,occurred_at,external_id,payload)
 values(${who.id},${who.connection},${type},now()-make_interval(hours=>${hours}::int),${randomUUID()},${JSON.stringify(payload)}::jsonb) returning id`);
  const id = rows[0]?.id;
  if (!id) throw new Error('No activity');
  await tx.execute(sql`insert into outbound_events(topic,occurred_at,payload,activity_id)
 values('activity.created',now(),${JSON.stringify({ activity_id: id })}::jsonb,${id})`);
  return id;
}
const cases = async (tx: TenantTx, id: string) =>
  (
    await tx.execute(
      sql`select activity_id,observed_id,state,member_id from outcome_cases where plan_id=${id}`,
    )
  ).rows;
const journey = 'jour_123456789012',
  step = 'mile_123456789012';
const workflow = (tx: TenantTx, connection: string) =>
  tx.execute(sql`insert into provider_workflows(connection_id,external_id,name,steps)
 values(${connection},${journey},'Onboarding',${JSON.stringify([{ id: step, name: 'Profile' }])}::jsonb)`);

describe.skipIf(databaseUrl() === null)('milestone outcomes', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = async (f: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), f);

  it('matches every stored type as a start and goal in the same batch', () =>
    run(async (tx) => {
      const plans = [];
      for (const [kind, types] of Object.entries(OUTCOME_MILESTONES)) {
        const from = await plan(tx, { ...start, startMilestone: kind });
        const to = await plan(tx, { ...open, ...goal, goalMilestone: kind });
        plans.push({ types, from, to });
      }
      const ids: string[] = [];
      const evidence = new Map<string, string>();
      for (const type of new Set(Object.values(OUTCOME_MILESTONES).flat())) {
        const who = await account(tx, type.startsWith('tightknit.') ? 'tightknit' : 'circle');
        const id = await event(tx, who, type, 25, { rsvpStatus: 'yes' });
        ids.push(await event(tx, who, 'open', 26), id);
        evidence.set(type, id);
      }
      for (const connector of ['piece:calendly', 'circle']) {
        const who = await account(tx, connector);
        ids.push(
          await event(tx, who, 'open', 26),
          await event(tx, who, connector === 'circle' ? 'event_rsvp' : 'event_registered', 25, {
            rsvpStatus: 'no',
          }),
        );
      }
      await enrolActivities(tx, ids);
      await enrolActivities(tx, ids);
      await evaluateOutcomes(tx, 2000);
      for (const { types, from, to } of plans) {
        const expected = types.map((type) => evidence.get(type)).sort();
        expect((await cases(tx, from.id)).map((c) => c.activity_id).sort()).toEqual(expected);
        expect(
          (await cases(tx, to.id))
            .filter((c) => c.state === 'met')
            .map((c) => c.observed_id)
            .sort(),
        ).toEqual(expected);
        expect((await previewOutcome(tx, { definition: from.definition })).eligible).toBe(
          expected.length,
        );
      }
    }));

  it('lists distinct journeys and available sources, and validates both ends on activation', () =>
    run(async (tx) => {
      const tk = await account(tx, 'tightknit');
      await workflow(tx, tk.connection);
      await workflow(tx, (await account(tx, 'tightknit')).connection);
      await account(tx, 'circle');
      await event(tx, await account(tx, 'generic'), 'event_registered');
      await event(tx, await account(tx, 'piece:calendly'), 'event_attended');
      const opts = await listOutcomePlans(tx, true);
      expect(opts.milestones).toEqual(
        expect.arrayContaining([
          { id: 'event_registered', sources: ['generic', 'tightknit'] },
          { id: 'quiz_passed', sources: ['circle'] },
          { id: 'event_attended', sources: ['circle'] },
        ]),
      );
      expect(opts.journeys).toEqual([
        { id: journey, name: 'Onboarding', steps: [{ id: step, name: 'Profile' }] },
      ]);
      expect((await listOutcomePlans(tx, false)).journeys).toEqual([]);
      expect((await listOutcomePlans(tx, false, 60, true, true)).journeys).toEqual(opts.journeys);
      await expect(
        plan(tx, { ...start, startMilestone: 'journey_completed', startJourney: 'missing' }),
      ).rejects.toThrow('Item unavailable.');
      await expect(
        plan(tx, {
          ...open,
          ...goal,
          goalMilestone: 'milestone_completed',
          goalJourney: journey,
          goalStep: 'missing',
        }),
      ).rejects.toThrow('Item unavailable.');
    }));

  it('checks the journey and step on late starts and again on late evidence', () =>
    run(async (tx) => {
      const who = await account(tx, 'tightknit');
      await workflow(tx, who.connection);
      const d = {
        ...start,
        startMilestone: 'milestone_completed',
        startJourney: journey,
        startStep: step,
      };
      const from = await plan(tx, {
        ...d,
        ...goal,
        goalMilestone: 'milestone_completed',
        goalJourney: journey,
      });
      const to = await plan(tx, {
        ...open,
        ...goal,
        goalMilestone: 'milestone_completed',
        goalJourney: journey,
        goalStep: step,
      });
      const hit = { journeyId: journey, milestoneId: step };
      const type = 'tightknit.milestone_completed';
      await enrolActivities(tx, [
        await event(tx, who, 'open', 26),
        await event(tx, who, type, 49, hit),
        await event(tx, who, type, 25, { ...hit, journeyId: 'other' }),
        await event(tx, who, type, 25, { ...hit, milestoneId: 'other' }),
      ]);
      await evaluateOutcomes(tx);
      expect(await cases(tx, from.id)).toEqual([]);
      expect(await cases(tx, to.id)).toMatchObject([{ state: 'incomplete' }]);
      const id = await event(tx, who, type, 25, hit);
      await enrolActivities(tx, [id]);
      await tx.execute(sql`update outcome_cases set next_check=now() where plan_id=${to.id}`);
      await evaluateOutcomes(tx);
      expect(await cases(tx, to.id)).toMatchObject([{ state: 'met', observed_id: id }]);
      expect(await cases(tx, from.id)).toMatchObject([{ activity_id: id, observed_id: null }]);
    }));

  it('separates Tightknit from generic accounts and excludes staff and bots', () =>
    run(async (tx) => {
      const tk = await account(tx, 'tightknit'),
        other = await account(tx, 'generic'),
        staff = await account(tx, 'generic'),
        bot = await account(tx, 'generic');
      await tx.execute(sql`insert into non_person_accounts(connection_id,external_id,evidence,evidence_at,classified_at)
        select connection_id,external_id,'bot',now(),now() from identities where id=${bot.id}`);
      await tx.execute(sql`with tag as (insert into tags(name) values('team') returning id)
 insert into member_tags(member_id,tag_id) select ${staff.member},id from tag`);
      const ids = [
        await event(tx, tk, 'tightknit.event_registered'),
        await event(tx, other, 'event_registered'),
        await event(tx, staff, 'event_registered'),
        await event(tx, bot, 'event_registered'),
      ];
      for (const who of [tk, other, staff, bot]) ids.push(await event(tx, who, 'open', 26));
      for (const [source, who] of [
        ['tightknit', tk],
        ['generic', other],
      ] as const) {
        const a = await plan(tx, { ...start, startSource: source });
        const b = await plan(tx, { ...open, ...goal, source });
        await enrolActivities(tx, ids);
        await evaluateOutcomes(tx);
        expect(await cases(tx, a.id)).toMatchObject([{ member_id: who.member }]);
        expect((await cases(tx, b.id)).filter((c) => c.state === 'met')).toMatchObject([
          { member_id: who.member },
        ]);
        expect((await previewOutcome(tx, { definition: a.definition })).eligible).toBe(1);
      }
    }));

  it('keeps historical imports silent', () =>
    run(async (tx) => {
      const p = await plan(tx, start);
      const connectionId = await seedConnection(tx, 'generic'),
        ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        historical: true,
        fragments: [],
        activities: [
          {
            connectionId,
            ingestRunId,
            source: 'generic',
            externalId: 'one',
            identityExternalId: 'member',
            type: 'event_registered',
            payload: {},
            occurredAt: new Date(Date.now() - 3600000).toISOString(),
          },
        ],
      });
      expect((await previewOutcome(tx, { definition: p.definition })).eligible).toBe(1);
      expect(await cases(tx, p.id)).toEqual([]);
    }));

  it('uses the current accounts after a merge and split, then erases the evidence', async () => {
    const ws = await seedWorkspace(t.system);
    const { member, id } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const kept = await seedIdentity(tx, connection, { activity: 3 }),
        other = await seedIdentity(tx, connection);
      const p = await plan(tx, { ...start, ...goal, goalMilestone: 'award_given' });
      const a = await event(tx, { ...kept, connection }, 'event_registered');
      await enrolActivities(tx, [a]);
      await event(tx, { ...other, connection }, 'badge_granted', 24);
      const merged = await mergeMembers(tx, {
        memberId: kept.memberId,
        otherMemberId: other.memberId,
      });
      if (!merged.linkId) throw new Error('No merge');
      await evaluateOutcomes(tx);
      expect(await cases(tx, p.id)).toMatchObject([{ state: 'met' }]);
      await unmergeLink(tx, merged.linkId, {
        by: { type: 'user' },
        reason: 'Different people',
        allowPinned: true,
      });
      await tx.execute(sql`update outcome_cases set next_check=now()`);
      await evaluateOutcomes(tx);
      expect(await cases(tx, p.id)).toMatchObject([{ observed_id: null }]);
      return { member: kept.memberId, id: p.id };
    });
    await redactMember(t.db, ws, { memberId: member, reason: 'Erasure request' });
    await t.db.tenant(ws, async (tx) =>
      expect(await cases(tx, id)).toMatchObject([
        { state: 'erased', activity_id: null, member_id: null },
      ]),
    );
  });
});
