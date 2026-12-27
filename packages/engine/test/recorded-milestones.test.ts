import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Connector, type ProviderOutcome, RECORDED_MILESTONE_TYPES } from '@ocmgr/core';
import { MIGRATIONS_FOLDER, runMigrations, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tightknitConnector } from '../../connectors/registry/src/community-outcomes.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { NON_CONTRIBUTION_TYPES } from '../src/analytics-contribution.js';
import { recordAttendance } from '../src/attendance.js';
import {
  ingest,
  memberTimeline,
  operationsAccess,
  redactMember,
  runBackfill,
} from '../src/index.js';
import { writeJourneyProgress } from '../src/journey-progress.js';
import { evaluateOutcomes, saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { writeProviderOutcomes } from '../src/provider-outcomes.js';
import { recordQuizResults } from '../src/quiz-results.js';
import { routingCandidate } from '../src/routing/evaluation.js';
import { descriptiveActivity } from '../src/sinks/analytics-taxonomy.js';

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

  it('announces a quiz again only when its result changes', async () => {
    const c = await community();
    await c.readCircle({ attendance: [], quizResults: [quiz('1', null, 7)] });
    await c.readCircle({ attendance: [], quizResults: [quiz('1', 'passed', 7)] });
    await c.readCircle({ attendance: [], quizResults: [quiz('1', 'passed', 7)] });
    expect((await c.announced()).map((row) => row.type)).toEqual([
      'circle.quiz_passed',
      'circle.quiz_taken',
    ]);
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
      await runMigrations(old.pool);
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
