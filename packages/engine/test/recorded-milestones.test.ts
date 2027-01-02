import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Connector, type ProviderOutcome, RECORDED_MILESTONE_TYPES } from '@ocmgr/core';
import { link, MIGRATIONS_FOLDER, runMigrations, type TenantTx, unlink } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tightknitConnector } from '../../connectors/registry/src/community-outcomes.js';
import { activityByIdentity } from '../../db/src/cluster-persist.js';
import { countUsageDay } from '../../db/src/usage.js';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { NON_CONTRIBUTION_TYPES } from '../src/analytics-contribution.js';
import { recordAttendance } from '../src/attendance.js';
import { hasEnrichmentActivity } from '../src/enrichment-state.js';
import {
  getMember,
  getOrganisation,
  ingest,
  memberTimeline,
  operationsAccess,
  redactMember,
  runBackfill,
  segmentPredicate,
} from '../src/index.js';
import { writeJourneyProgress } from '../src/journey-progress.js';
import { activitySummaries } from '../src/judgment.js';
import { activityShapes } from '../src/match.js';
import { listMembers, refreshMemberActivityRanks } from '../src/members-list.js';
import { evaluateOutcomes, saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { writeProviderOutcomes } from '../src/provider-outcomes.js';
import { communityPulse } from '../src/pulse.js';
import { recordQuizResults } from '../src/quiz-results.js';
import { routingCandidate } from '../src/routing/evaluation.js';
import { unroutedActivityIds } from '../src/routing/queries.js';
import { descriptiveActivity } from '../src/sinks/analytics-taxonomy.js';
import { memberActivityFields } from '../src/sinks-render.js';
import { unmergeLink } from '../src/unmerge.js';
import { memberActivityCounts } from '../src/v2-queries.js';

const ada = 'prof_SAMPLE000001';
const journey = {
  id: 'jour_SAMPLE000001',
  name: 'Onboarding',
  milestones: [{ id: 'mile_SAMPLE000001', name: 'Say hello' }],
};
const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`;
const outcomes = [
  { kind: 'award_given', key: 'alog_SAMPLE000001', at: at(1) },
  { kind: 'event_registered', key: 'alog_SAMPLE000002', at: at(2) },
  { kind: 'event_unregistered', key: 'alog_SAMPLE000003', at: at(3) },
  // The log's word for what the journeys below name.
  { kind: 'milestone_completed', key: 'alog_SAMPLE000004', at: at(4) },
  { kind: 'journey_completed', key: 'alog_SAMPLE000005', at: at(5) },
].map((row) => ({ ...row, provider: 'tightknit', externalId: ada })) as ProviderOutcome[];
const journeyProgress = [
  { journeyId: journey.id, externalId: ada, milestoneId: 'mile_SAMPLE000001', at: at(4) },
  { journeyId: journey.id, externalId: ada, at: at(5) },
];
const attendance = [
  {
    externalId: '42:user:77',
    eventId: '30',
    spaceId: '20',
    observedAt: at(6),
    occurredAt: null,
    basis: 'circle_attended_live_event_workflow' as const,
  },
];
const quiz = (attemptId: string, result: 'passed' | 'failed' | null, day: number) => ({
  externalId: '42:user:77',
  courseId: '7',
  quizId: attemptId,
  attemptId,
  attemptCreatedAt: at(day),
  result,
  observedAt: at(10),
});
const quizResults = [quiz('1', 'passed', 7), quiz('2', 'failed', 8), quiz('3', null, 9)];
const events = [
  {
    externalId: '42:event:30',
    threadRef: 'circle:event:30',
    title: 'Community call',
    startsAt: at(6),
    endsAt: null,
    timezone: null,
    venue: 'online' as const,
    platform: null,
    url: null,
    status: 'scheduled' as const,
  },
];

const stored = [
  { type: 'circle.event_attended', title: 'Community call', dated: 'received' },
  { type: 'circle.quiz_failed', title: null, dated: null },
  { type: 'circle.quiz_passed', title: null, dated: null },
  { type: 'circle.quiz_taken', title: null, dated: null },
  { type: 'tightknit.award_given', title: null, dated: null },
  { type: 'tightknit.event_registered', title: null, dated: null },
  { type: 'tightknit.event_unregistered', title: null, dated: null },
  { type: 'tightknit.journey_completed', title: 'Onboarding', dated: null },
  { type: 'tightknit.milestone_completed', title: 'Say hello', dated: null },
];

describe.skipIf(databaseUrl() === null)('milestones recorded elsewhere, as activity', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  async function community(db = t) {
    const ws = await seedWorkspace(db.system);
    const seeded = await db.db.tenant(ws, async (tx) => {
      const circle = await seedConnection(tx, 'circle');
      const tightknit = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit","communityName":"Sample"}'::jsonb where id=${tightknit}`,
      );
      return {
        circle,
        tightknit,
        person: await seedIdentity(tx, circle, { externalId: '42:user:77' }),
        ada: await seedIdentity(tx, tightknit, { externalId: ada }),
      };
    });
    const activity = async () =>
      (
        await db.db.tenant(ws, (tx) =>
          tx.execute<{ type: string; title: string | null; dated: string | null }>(
            sql`select type,payload->>'title' as title,payload->>'datedBy' as dated from activity_events order by type`,
          ),
        )
      ).rows;
    const announced = async () =>
      (
        await db.db.tenant(ws, (tx) =>
          tx.execute<{ type: string; member: string }>(
            sql`select payload->>'type' as type,payload->>'member_id' as member from outbound_events where topic='activity.created' order by 1`,
          ),
        )
      ).rows;
    const readCircle = (over: Partial<Parameters<typeof ingest>[1]> = {}) =>
      db.db.tenant(ws, async (tx) =>
        ingest(tx, {
          connectionId: seeded.circle,
          ingestRunId: await seedIngestRun(tx, seeded.circle),
          fragments: [],
          activities: [],
          attendance,
          quizResults,
          events,
          ...over,
        }),
      );
    const readTightknit = () =>
      runBackfill(
        db.db,
        ws,
        seeded.tightknit,
        {
          ...tightknitConnector,
          backfill: async () => ({
            fragments: [],
            activities: [],
            outcomes,
            journeys: [journey],
            journeyProgress,
            journeysThrough: at(10),
            stats: {},
            nextCursor: null,
          }),
        } as unknown as Connector,
        { apiKey: 'test' },
        { cursor: null },
      );
    const savePlans = (definitions: Record<string, unknown>[]) =>
      db.db.tenant(ws, async (tx) => {
        await writeJourneyProgress(tx, seeded.tightknit, 'tightknit', { journeys: [journey] });
        const ids: string[] = [];
        for (const definition of definitions) {
          const { id } = await saveOutcome(
            tx,
            saveOutcomeInput.parse({
              name: 'Progress',
              state: 'active',
              request_key: randomUUID(),
              definition: { hours: 240, ...definition },
            }),
          );
          ids.push(id);
        }
        await tx.execute(sql`update outcome_plans set since=${at(1)}`);
        return ids;
      });
    const tenant = <T>(run: (tx: TenantTx) => Promise<T>) => db.db.tenant(ws, run);
    return { ws, ...seeded, activity, announced, savePlans, tenant, readCircle, readTightknit };
  }

  it('counts none of them as a contribution', () => {
    expect(NON_CONTRIBUTION_TYPES).toEqual(expect.arrayContaining([...RECORDED_MILESTONE_TYPES]));
  });

  it('gives each a plain name for charts', () => {
    const names = RECORDED_MILESTONE_TYPES.map((type) => {
      const source = type.startsWith('circle.') ? 'circle' : 'generic';
      const { name, properties } = descriptiveActivity({
        adapter: 'amplitude',
        source,
        connector: source === 'generic' ? 'tightknit' : undefined,
        type,
        payload: {},
        tags: [],
        ref: undefined,
        url: undefined,
        title: undefined,
        container: undefined,
      });
      return [properties['Community Source'], name, properties['Community Activity Category']];
    });
    expect(names).toEqual([
      ['Tightknit', 'Community: Event Registered', 'Event'],
      ['Tightknit', 'Community: Event Unregistered', 'Event'],
      ['Tightknit', 'Community: Award Given', 'Learning'],
      ['Tightknit', 'Community: Milestone Completed', 'Learning'],
      ['Tightknit', 'Community: Journey Completed', 'Learning'],
      ['Circle', 'Community: Event Attended', 'Event'],
      ['Circle', 'Community: Quiz Passed', 'Learning'],
      ['Circle', 'Community: Quiz Failed', 'Learning'],
      ['Circle', 'Community: Quiz Taken', 'Learning'],
    ]);
  });

  it('announces each once, with its member, and not again when it is read again', async () => {
    const c = await community();
    for (let i = 0; i < 2; i++) {
      await c.readCircle();
      await c.readTightknit();
      expect(await c.activity()).toEqual(stored);
      expect(await c.announced()).toEqual(
        stored.map(({ type }) => ({
          type,
          member: type.startsWith('circle.') ? c.person.memberId : c.ada.memberId,
        })),
      );
    }
  });

  it('keeps identical attempt IDs on different accounts separate, including across a split', async () => {
    const c = await community();
    const other = await t.db.tenant(c.ws, (tx) =>
      seedIdentity(tx, c.circle, { externalId: '42:user:78' }),
    );
    const linkId = await t.db.tenant(
      c.ws,
      async (tx) => (await link(tx, c.person.id, other.id, linkMeta())).linkId,
    );
    const row = quiz('same:"\\雪', null, 7);
    await c.readCircle({
      attendance: [],
      quizResults: [row, { ...row, externalId: '42:user:78' }],
    });
    expect(await c.announced()).toHaveLength(2);
    await t.db.tenant(c.ws, async (tx) => {
      await unmergeLink(tx, linkId, { by: userActor, reason: 'different people' });
      const owners = await tx.execute(sql`select distinct i.member_id from activity_events a
        join identities i on a.identity_id=i.id`);
      expect(owners.rows).toHaveLength(2);
    });
  });

  it('does not publish a stale attempt or a stale correction rejected by the quiz writer', async () => {
    const c = await community();
    const current = quiz('2', 'passed', 8);
    await c.readCircle({ attendance: [], quizResults: [current] });
    await c.readCircle({
      attendance: [],
      quizResults: [{ ...quiz('1', 'failed', 7), quizId: '2', observedAt: at(11) }],
    });
    await c.readCircle({
      attendance: [],
      quizResults: [{ ...current, result: 'failed', observedAt: at(9) }],
    });
    expect((await c.announced()).map((r) => r.type)).toEqual(['circle.quiz_passed']);
  });

  it('repairs a page written by an old replica without announcing the page', async () => {
    const c = await community();
    await t.db.tenant(c.ws, async (tx) => {
      await recordAttendance(tx, c.circle, await seedIngestRun(tx, c.circle), attendance);
      await recordQuizResults(tx, c.circle, quizResults);
      await writeProviderOutcomes(tx, c.tightknit, 'tightknit', outcomes);
      await writeJourneyProgress(tx, c.tightknit, 'tightknit', {
        journeys: [journey],
        journeyProgress,
        journeysThrough: at(10),
      });
    });
    await c.readCircle({
      attendance: attendance.map((r) => ({ ...r, observedAt: at(11) })),
      quizResults: quizResults.map((r) => ({ ...r, courseId: '8', observedAt: at(11) })),
    });
    await c.readTightknit();
    expect(await c.activity()).toHaveLength(9);
    expect(await c.announced()).toEqual([]);
    expect(await t.db.tenant(c.ws, (tx) => unroutedActivityIds(tx))).toEqual([]);
  });

  it('erases copy keys and payloads without restoring them on replay', async () => {
    const c = await community();
    await c.readCircle();
    await c.readTightknit();
    for (const { memberId } of [c.person, c.ada])
      await redactMember(t.db, c.ws, { memberId, reason: 'synthetic erasure' });
    await c.readCircle();
    await c.readTightknit();
    await t.db.tenant(c.ws, async (tx) => {
      expect(
        (
          await tx.execute(sql`select id from activity_events
        where payload is not null or external_id not like 'erased:%'`)
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(sql`select id from outbound_events
        where topic='activity.created' and redacted_at is null`)
        ).rows,
      ).toEqual([]);
    });
  });

  it('leaves seen times, activity counts, rankings, segments and sink fields alone', async () => {
    const c = await community();
    const id = c.person.memberId;
    const recent = new Date(Date.now() - 3600000).toISOString();
    await c.readCircle({
      quizResults: quizResults.map((q) => ({ ...q, attemptCreatedAt: recent, observedAt: recent })),
    });
    await c.readTightknit();
    await t.db.tenant(c.ws, refreshMemberActivityRanks);
    await t.db.tenant(c.ws, async (tx) => {
      expect(
        (
          await tx.execute(sql`select id from identities
        where first_seen is not null or last_seen is not null`)
        ).rows,
      ).toEqual([]);
      const accounts = [c.person.id, c.ada.id];
      expect((await activityByIdentity(tx, accounts)).size).toBe(0);
      expect((await activityShapes(tx, accounts)).size).toBe(0);
      expect((await activitySummaries(tx, accounts)).size).toBe(0);
      expect((await getMember(tx, id)).activityCount).toBe(0);
      expect((await memberActivityCounts(tx, [id])).size).toBe(0);
      expect((await memberActivityFields(tx, [id], undefined)).get(id)).toEqual({
        activity_90d: 0,
      });
      expect((await tx.execute(sql`select * from member_activity_ranks`)).rows).toEqual([]);
      const page = await listMembers(tx, { include: ['activity'] });
      expect(page.members.map((m) => m.activityCount)).toEqual([0, 0]);
      expect(await hasEnrichmentActivity(tx, id, new Date())).toBe(false);
      expect((await communityPulse(tx)).activeMembers).toBe(0);
      const predicate = await segmentPredicate(tx, {
        filter: { field: 'activity.count', op: 'gte', value: 1, where: { within_last_days: 7 } },
      });
      expect((await tx.execute(sql`select id from members m where ${predicate}`)).rows).toEqual([]);
      await tx.execute(sql`with org as (
        insert into organisations(key,kind,name) values ('github:demo','github_org','Demo') returning id
      ) insert into organisation_members(organisation_id,member_id) select id,${id} from org`);
      expect((await getOrganisation(tx, 'github:demo', { team: false })).activity90d).toBe(0);
    });
    await t.db.tenant(c.ws, (tx) => tx.execute(sql`select analytics_private.refresh()`));
    for (const name of [
      'daily_activity',
      'member_months',
      'contribution_weeks_v5',
      'contribution_days',
    ])
      expect(
        (
          await t.superuser.query(`select * from analytics_private.${name} where workspace_id=$1`, [
            c.ws,
          ])
        ).rows,
      ).toEqual([]);
  });

  it('announces a quiz again only when its result changes', async () => {
    const c = await community();
    await c.readCircle({ attendance: [], quizResults: [quiz('1', null, 7)] });
    await c.readCircle({ attendance: [], quizResults: [quiz('1', 'passed', 7)] });
    await c.readCircle({ attendance: [], quizResults: [quiz('1', 'passed', 7)] });
    const result = await t.db.tenant(c.ws, (tx) =>
      tx.execute(sql`select result from identity_quiz_results`),
    );
    expect(result.rows).toEqual([{ result: 'passed' }]);
    expect((await c.announced()).map((row) => row.type)).toEqual([
      'circle.quiz_passed',
      'circle.quiz_taken',
    ]);
  });

  it('announces each return to an earlier quiz result once, even across duplicate pages', async () => {
    const c = await community();
    const read = (result: 'passed' | 'failed', day: number) => {
      const row = { ...quiz('1', result, 7), observedAt: at(day) };
      return c.readCircle({ attendance: [], quizResults: [row, row] });
    };
    await read('failed', 10);
    await read('passed', 11);
    const retries = await Promise.all([read('failed', 12), read('failed', 12)]);
    expect(retries.map((r) => r.activityEvents).sort()).toEqual([0, 1]);
    await read('passed', 11); // stale
    await read('failed', 13);
    expect((await c.announced()).map((row) => row.type)).toEqual([
      'circle.quiz_failed',
      'circle.quiz_failed',
      'circle.quiz_passed',
    ]);
    await read('passed', 14);
    await read('failed', 15);
    expect(await c.announced()).toHaveLength(5);
    expect(await c.activity()).toHaveLength(5);
  });

  it('announces nothing when Circle withholds a quiz result and gives the same one again', async () => {
    const c = await community();
    const read = (result: 'passed' | 'failed' | null, day: number) =>
      c.readCircle({
        attendance: [],
        quizResults: [{ ...quiz('1', result, 7), observedAt: at(day) }],
      });
    await read(null, 10);
    await read('passed', 11);
    await read(null, 12);
    await read('passed', 13);
    expect((await c.announced()).map((row) => row.type)).toEqual([
      'circle.quiz_passed',
      'circle.quiz_taken',
    ]);
    await read('failed', 14);
    await read('passed', 15);
    expect(await c.announced()).toHaveLength(4);
  });

  it('starts and finishes an outcome when Tightknit and Circle report milestones', async () => {
    const c = await community();
    const plans = await c.savePlans([
      {
        start: 'milestone',
        startMilestone: 'milestone_completed',
        startJourney: journey.id,
        startStep: 'mile_SAMPLE000001',
        goal: 'milestone',
        goalMilestone: 'journey_completed',
        goalJourney: journey.id,
      },
      {
        start: 'milestone',
        startMilestone: 'event_attended',
        goal: 'milestone',
        goalMilestone: 'quiz_passed',
      },
      { start: 'first', goal: 'contribution' },
    ]);
    await c.readTightknit();
    await c.readCircle();
    await c.readTightknit();
    const state = await c.tenant(async (tx) => {
      await tx.execute(sql`update outcome_cases set next_check=now()`);
      await evaluateOutcomes(tx);
      return (
        await tx.execute<{ plan: string; member: string; state: string; type: string | null }>(
          sql`select c.plan_id as plan,c.member_id as member,c.state,a.type from outcome_cases c
              left join activity_events a on a.id=c.observed_id`,
        )
      ).rows;
    });
    expect(state).toHaveLength(2);
    expect(state).toEqual(
      expect.arrayContaining([
        {
          plan: plans[0],
          member: c.ada.memberId,
          state: 'met',
          type: 'tightknit.journey_completed',
        },
        { plan: plans[1], member: c.person.memberId, state: 'met', type: 'circle.quiz_passed' },
      ]),
    );
  });

  it('lists each milestone once, and never as a first contribution', async () => {
    const c = await community();
    await c.readCircle();
    await c.readTightknit();
    await t.db.tenant(c.ws, async (tx) => {
      const owner = operationsAccess({ type: 'user', id: 'owner' }, true, true);
      const timeline = await memberTimeline(tx, owner, { id: c.person.memberId, limit: 50 });
      expect(timeline.items.map((item) => item.kind).sort()).toEqual([
        'event_attended',
        'quiz_taken',
        'quiz_taken',
        'quiz_taken',
      ]);
      const { rows } = await tx.execute<{ id: string }>(sql`select id from activity_events`);
      for (const { id } of rows)
        expect(await routingCandidate(tx, id)).toMatchObject({ firstOnSource: false });
    });
  });

  it('does not read attendance as a sign that somebody was here when Datum heard of it', async () => {
    const c = await community();
    const seen = () =>
      t.db.tenant(
        c.ws,
        async (tx) =>
          (
            await tx.execute<{ last: string | null }>(
              sql`select last_seen::text as last from identities where id=${c.person.id}`,
            )
          ).rows[0]?.last,
      );
    const before = await seen();
    await c.readCircle({ quizResults: [] });
    expect(await seen()).toBe(before);
  });

  it('never creates an account, and stores nothing for an erased one', async () => {
    const c = await community();
    const unknown = { ...quiz('9', 'passed', 7), externalId: '42:user:404' };
    await c.readCircle({ attendance: [], quizResults: [unknown] });
    expect(await c.activity()).toEqual([]);
    await redactMember(t.db, c.ws, { memberId: c.person.memberId, reason: 'synthetic erasure' });
    await c.readCircle();
    expect(await c.activity()).toEqual([]);
  });

  it('copies what was stored before the upgrade, and announces none of it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-migrations-'));
    await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
    const path = join(folder, 'meta/_journal.json');
    const journal = JSON.parse(await readFile(path, 'utf8'));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 397);
    await writeFile(path, JSON.stringify(journal));
    const old = await freshDatabase({ migrationsFolder: folder });
    try {
      // A merge by today's code looks at what 0407 and 0416 add. Both add it only once.
      await old.system.execute(sql`alter table segment_memberships
        add column follow_up jsonb, add column waits_behind uuid, add column pending_for uuid`);
      await old.system.execute(
        sql`grant update (follow_up, waits_behind, pending_for) on segment_memberships to ocmgr_app`,
      );
      const c = await community(old);
      await old.db.tenant(c.ws, async (tx) => {
        await tx.execute(sql`insert into community_events(connection_id,external_id,thread_ref,title,starts_at,venue,status)
          values (${c.circle},'42:event:30','circle:event:30','Community call',now(),'online','scheduled')`);
        await recordAttendance(tx, c.circle, await seedIngestRun(tx, c.circle), attendance);
        await recordQuizResults(tx, c.circle, quizResults);
        await writeProviderOutcomes(tx, c.tightknit, 'tightknit', outcomes);
        await writeJourneyProgress(tx, c.tightknit, 'tightknit', {
          journeys: [journey],
          journeyProgress,
          journeysThrough: at(10),
        });
      });
      // An award recorded while two accounts shared a member cannot be
      // assigned to the single account left on that member after a split.
      const split = await community(old);
      const merged = await old.db.tenant(split.ws, async (tx) => {
        const second = await seedIdentity(tx, split.tightknit, { externalId: 'prof_SAMPLE000002' });
        return link(tx, split.ada.id, second.id, linkMeta());
      });
      await old.db.tenant(split.ws, (tx) =>
        writeProviderOutcomes(tx, split.tightknit, 'tightknit', outcomes),
      );
      await old.db.tenant(split.ws, (tx) =>
        // The engine's undo reads columns that this older database does not have.
        unlink(tx, merged.linkId, { by: userActor, reason: 'different people' }),
      );
      const bulk = await community(old);
      const externalId = '42:user:MiXeD:"\\雪';
      const observations = attendance.flatMap((row) =>
        Array.from({ length: 501 }, (_, n) => ({
          ...row,
          externalId,
          eventId: `Call:"\\雪:${n}`,
          observedAt: '2026-12-06T11:00:00.123456+01:00',
        })),
      );
      const attempts = [{ ...quiz('Quiz:"\\雪', null, 7), externalId }];
      await old.db.tenant(bulk.ws, async (tx) => {
        const account = await seedIdentity(tx, bulk.circle, { externalId });
        await tx.execute(sql`with staff as (insert into tags(name) values ('team') returning id)
          insert into member_tags(member_id,tag_id) select ${account.memberId},id from staff`);
        await recordAttendance(tx, bulk.circle, await seedIngestRun(tx, bulk.circle), observations);
        await recordQuizResults(tx, bulk.circle, attempts);
      });
      // Lose the journal write after the migration SQL has committed. Both
      // replicas must still be able to complete startup on the same database.
      const migration = await readFile(join(folder, '0397_recorded_milestones.sql'), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint'))
        if (statement.trim()) await old.pool.query(statement);
      await Promise.all([runMigrations(old.pool), runMigrations(old.pool)]);
      expect(await bulk.activity()).toHaveLength(502);
      await bulk.readCircle({
        attendance: observations.map((row) => ({ ...row, spaceId: 'changed', observedAt: at(11) })),
        quizResults: attempts.map((row) => ({ ...row, observedAt: at(11) })),
      });
      expect(await bulk.activity()).toHaveLength(502);
      expect(await bulk.announced()).toEqual([]);
      expect(await split.activity()).toEqual([]);
      await split.readTightknit();
      await old.db.tenant(split.ws, async (tx) => {
        expect(
          (
            await tx.execute(sql`select id from activity_events
          where external_id like 'outcome:%' and identity_id=${split.ada.id}
            and payload->>'historical'='true'`)
          ).rows,
        ).toHaveLength(3);
      });
      await old.db.tenant(c.ws, async (tx) => {
        const predicate = await segmentPredicate(tx, {
          filter: {
            field: 'activity.count',
            op: 'gte',
            value: 1,
            where: { is_contribution: false },
          },
        });
        expect((await tx.execute(sql`select id from members m where ${predicate}`)).rows).toEqual(
          [],
        );
        expect(await unroutedActivityIds(tx)).toEqual([]);
        const usage = await countUsageDay(tx, new Date().toISOString().slice(0, 10));
        expect(usage.filter((r) => r.metric.startsWith('events_in') && r.count)).toEqual([]);
        expect(
          (await tx.execute(sql`select id from connections where last_event_at is not null`)).rows,
        ).toEqual([]);
        await tx.execute(sql`with plan as (
          insert into outcome_plans(name,request_key,state,definition)
          values ('Quiz','quiz','active','{"start":"first","goal":"activity","goalActivity":"circle.quiz_passed","hours":24}')
          returning id,revision,definition
        ) insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
          select id,revision,definition,gen_random_uuid(),${c.person.memberId},${at(6)},${at(7)},now() from plan`);
        // A goal asks what the member did, so a real pass inside its window counts.
        await evaluateOutcomes(tx);
        expect((await tx.execute(sql`select state from outcome_cases`)).rows).toEqual([
          { state: 'met' },
        ]);
      });
      expect(await c.activity()).toEqual(stored);
      await c.readCircle();
      await c.readTightknit();
      expect(await c.activity()).toEqual(stored);
      expect(await c.announced()).toEqual([]);
    } finally {
      await old.close();
      await rm(folder, { recursive: true, force: true });
    }
  }, 120_000);
});
