import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate } from '../../../fixtures/src/generate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { METRIC_NAMES, refreshAnalytics, runQuery } from '../src/analytics.js';
import { DEFAULT_REPORTS } from '../src/default-reports.js';
import { tagMember } from '../src/labels.js';
import {
  getMetric,
  METRIC_OPTIONS,
  MetricInput,
  MetricName,
  MetricOutput,
  metricQuery,
} from '../src/metrics/index.js';
import { NON_POST_TYPES } from '../src/thread-activity.js';
import { liveMetricQuery } from './helpers/live-metric-query.js';

const recipeRoot = new URL(
  '../../../deploy/claude-plugin/skills/community-metrics/',
  import.meta.url,
);
const recipe = (name: string) =>
  readFileSync(new URL(`sql/${name.replaceAll(' ', '-')}.sql`, recipeRoot), 'utf8');
const analyticsGuide = readFileSync(
  new URL('../../../test/fixtures/site/analytics.md', import.meta.url),
  'utf8',
);
const start = '2026-08-01';
const end = '2026-09-01';
const gap = '2026-07-01';
const month = (value: string) => `${value.slice(0, 7)}-01`;
const week = (value: string) => {
  const d = new Date(value);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
it('keeps the docs table, skill definitions and describe vocabulary in step', () => {
  const skill = readFileSync(new URL('SKILL.md', recipeRoot), 'utf8');
  expect([...skill.matchAll(/^- \*\*([^*]+)\*\*/gm)].map((m) => m[1])).toEqual(METRIC_NAMES);
  expect([...analyticsGuide.matchAll(/^\| ([a-z][^|]+?) \|/gm)].map((m) => m[1])).toEqual(
    METRIC_NAMES,
  );
});

describe.skipIf(databaseUrl() === null)(
  'metric recipes against unchanged fixture ground truth',
  () => {
    const fixture = generate({ humans: 32, seed: 7, noise: 'medium' });
    const humans = [...new Set(fixture.truth.values())];
    const team = new Set(humans.filter((_h, i) => i % 7 === 0));
    const firstSeen = new Map<string, string>();
    const identities = new Map(
      fixture.identities.map((i) => [`${i.connectionId}/${i.externalId}`, i]),
    );
    const events = fixture.activity.map((a) => {
      const identity = identities.get(`${a.connectionId}/${a.identityExternalId}`);
      if (!identity) throw new Error('activity without fixture identity');
      const human = fixture.truth.get(identity.id);
      if (!human) throw new Error('identity without ground truth');
      return { ...a, human, identity };
    });
    for (const i of fixture.identities) {
      const human = fixture.truth.get(i.id);
      if (!human || !i.firstSeen) throw new Error('fixture lacks ground truth/time');
      if (!firstSeen.has(human) || i.firstSeen < (firstSeen.get(human) ?? ''))
        firstSeen.set(human, i.firstSeen);
    }
    const community = humans.filter((h) => !team.has(h));
    const activity = events.filter((a) => !team.has(a.human));
    const inRange = (at: string, lo = start, hi = end) => at >= lo && at < hi;
    const current = activity.filter((a) => inRange(a.occurredAt));
    const active = new Set(current.map((a) => a.human));
    let t: TestDatabase;
    let ws: string;
    let segmentId: string;
    let orgId: string;
    const members = new Map(humans.map((h) => [h, randomUUID()]));
    const connectionIds = new Map(fixture.identities.map((i) => [i.connectionId, randomUUID()]));
    const identityIds = new Map(fixture.identities.map((i) => [i.id, randomUUID()]));
    const withOrg = new Set(humans.filter((_h, i) => i % 2 === 0));
    beforeAll(async () => {
      t = await freshDatabase();
      ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connections = new Map(fixture.identities.map((i) => [i.connectionId, i.sourceKind]));
        for (const [id, kind] of connections)
          await tx
            .insert(schema.connections)
            .values({ id: connectionIds.get(id), kind, name: kind });
        for (const [human, id] of members)
          await tx
            .insert(schema.members)
            .values({ id, createdAt: new Date(firstSeen.get(human) ?? start) });
        for (const i of fixture.identities)
          await tx.insert(schema.identities).values({
            id: identityIds.get(i.id),
            connectionId: connectionIds.get(i.connectionId) as string,
            sourceKind: i.sourceKind,
            externalId: i.externalId,
            memberId: members.get(fixture.truth.get(i.id) ?? '') as string,
            firstSeen: i.firstSeen ? new Date(i.firstSeen) : null,
            lastSeen: i.lastSeen ? new Date(i.lastSeen) : null,
          });
        for (let offset = 0; offset < events.length; offset += 500)
          await tx.insert(schema.activityEvents).values(
            events.slice(offset, offset + 500).map((a) => ({
              identityId: identityIds.get(a.identity.id) as string,
              connectionId: connectionIds.get(a.connectionId) as string,
              externalId: a.externalId,
              type: a.type,
              occurredAt: new Date(a.occurredAt),
              payload: a.payload,
              threadRef: String((a.payload as Record<string, unknown>).thread_ref),
            })),
          );
        const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: 'Fixture cohort' })
          .returning();
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: 'domain:fixture.test', kind: 'email_domain', name: 'Fixture' })
          .returning();
        if (!tag || !segment || !org) throw new Error('missing seeded labels');
        segmentId = segment.id;
        orgId = org.id;
        // Workspace-owned labels overlay the unmodified generator. Expected values
        // below use human truth, never the queried database or matcher decisions.
        for (const human of humans) {
          const memberId = members.get(human);
          if (!memberId) throw new Error('missing member');
          if (team.has(human))
            await tx.insert(schema.memberTags).values({ memberId, tagId: tag.id });
          if (withOrg.has(human))
            await tx
              .insert(schema.organisationMembers)
              .values({ memberId, organisationId: org.id });
          await tx.insert(schema.segmentMemberships).values({
            memberId,
            segmentId,
            enteredAt: new Date('2026-08-03'),
            leftAt: withOrg.has(human) ? new Date('2026-08-10') : null,
          });
        }
        await refreshAnalytics(tx);
      });
    });
    afterAll(async () => t?.close());
    it('matches live SQL for every rollup option on dirty, clean and late-arriving rows', async () => {
      // Separate workspace: late arrivals must not change the ground-truth fixture above.
      const metricWs = await seedWorkspace(t.system);
      const f = await t.db.tenant(metricWs, async (tx) => {
        const connection = await seedConnection(tx);
        const older = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date('2025-12-01'),
        });
        const newcomer = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date('2026-08-03'),
        });
        const staff = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date('2026-01-01'),
        });
        const bot = await seedIdentity(tx, connection, {
          externalId: 'metric-bot',
          memberCreatedAt: new Date('2026-01-01'),
        });
        // A cohort with no contributions must still be in retention's denominator.
        await seedIdentity(tx, connection, { memberCreatedAt: new Date('2026-08-10') });
        const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
        if (!tag) throw new Error('missing team tag');
        await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: tag.id });
        await tx.insert(schema.nonPersonAccounts).values({
          connectionId: connection,
          externalId: 'metric-bot',
          evidence: 'bot',
          evidenceAt: new Date('2026-08-01'),
          classifiedAt: new Date('2026-08-01'),
        });
        const outsideWindow = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date('2026-08-03'),
        });
        const otherSource = await seedConnection(tx, 'discourse');
        const [sameSourceAccount, otherSourceAccount] = await tx
          .insert(schema.identities)
          .values([
            {
              connectionId: connection,
              sourceKind: 'github',
              externalId: 'older-second-account',
              memberId: older.memberId,
            },
            {
              connectionId: otherSource,
              sourceKind: 'discourse',
              externalId: 'older-discourse',
              memberId: older.memberId,
            },
          ])
          .returning();
        if (!sameSourceAccount || !otherSourceAccount) throw new Error('missing linked accounts');
        const event = (
          identityId: string,
          externalId: string,
          at: string,
          threadRef: string | null = null,
          type = 'message',
        ) => ({
          connectionId: connection,
          identityId,
          externalId,
          occurredAt: new Date(at),
          threadRef,
          type,
        });
        await tx.insert(schema.activityEvents).values([
          // These bracket the same-day test window. This member must count as inactive in it.
          event(outsideWindow.id, 'before-window', '2026-08-03T07:59:59Z'),
          event(outsideWindow.id, 'at-window-end', '2026-08-03T18:00:00Z'),
          event(sameSourceAccount.id, 'second-account', '2026-08-03T09:00:00Z'),
          {
            ...event(otherSourceAccount.id, 'other-source', '2026-08-03T09:00:00Z'),
            connectionId: otherSource,
          },
          event(older.id, 'history', '2025-12-31T23:00:00Z'),
          event(older.id, 'at-start', '2026-08-03T00:00:00Z', 'answered'),
          event(staff.id, 'answer', '2026-08-03T02:00:00Z', 'answered'),
          event(newcomer.id, 'new', '2026-08-03T12:00:00Z', 'unanswered'),
          event(newcomer.id, 'same-day-late', '2026-08-03T23:00:00Z'),
          event(newcomer.id, 'next-day', '2026-08-04T00:00:00Z'),
          event(older.id, 'next-month', '2026-09-01T01:00:00Z'),
          event(older.id, 'at-end', '2026-09-16T00:00:00Z'),
          event(bot.id, 'bot-start', '2026-08-03T01:00:00Z', 'bot-thread'),
          event(staff.id, 'bot-answer', '2026-08-03T03:00:00Z', 'bot-thread'),
          // Non-contributions still start threads, but never activate a person.
          event(older.id, 'passive-start', '2026-08-03T04:00:00Z', 'passive', 'membership'),
          event(staff.id, 'passive-answer', '2026-08-03T05:00:00Z', 'passive'),
          event(staff.id, 'staff-start', '2026-08-02T23:00:00Z', 'staff-first'),
          event(newcomer.id, 'community-start', '2026-08-03T06:00:00Z', 'staff-first'),
          event(staff.id, 'staff-later', '2026-08-03T07:00:00Z', 'staff-first'),
        ]);
        return { older, event };
      });
      const periods = [
        { start: '2026-08-03', end: '2026-09-16' }, // partial week/month, exact endpoints
        { start: '2026-08-03', end: '2026-08-04' }, // one day
        { start: '2026-07-01', end: '2026-08-01' }, // quiet window
        { start: '2025-12-30', end: '2026-02-02' }, // year boundary and old cohorts
        { start: '2024-02-28', end: '2024-03-02' }, // leap-day empty buckets
        { start: '2099-01-01', end: '2099-02-01' }, // future retention cells omitted
      ];
      for (const phase of ['dirty', 'clean', 'late'] as const) {
        if (phase === 'clean') await t.db.tenant(metricWs, refreshAnalytics);
        if (phase === 'late')
          await t.db.tenant(metricWs, (tx) =>
            tx.insert(schema.activityEvents).values([
              // Earlier first invalidates the in-window start of an already rolled-up thread.
              f.event(f.older.id, 'late-earlier-start', '2026-08-02T22:00:00Z', 'answered'),
              f.event(f.older.id, 'late-contribution', '2026-08-03T10:00:00Z'),
            ]),
          );
        for (const name of [
          'active_members',
          'new_members',
          'source_mix',
          'responsiveness',
          'retention',
          'contributor_funnel',
        ] as const)
          for (const grain of [undefined, ...METRIC_OPTIONS[name].grains])
            for (const team of [false, true])
              for (const cohort_range of name === 'retention'
                ? [undefined, 'window', 'all']
                : [undefined])
                for (const group_by of name === 'source_mix' ? [undefined, 'source'] : [undefined])
                  for (const period of periods) {
                    const input = MetricInput.parse({
                      name,
                      grain,
                      team,
                      cohort_range,
                      group_by,
                      period,
                    });
                    const actual = await getMetric(t.db, metricWs, input);
                    const oracle = await runQuery(t.db, metricWs, liveMetricQuery(input).query);
                    const label = `${phase} ${JSON.stringify(input)}`;
                    expect(actual.truncated, label).toBe(false);
                    expect(oracle.truncated, label).toBe(false);
                    expect(actual.rows, label).toEqual(oracle.rows);
                    expect(
                      actual.columns.map(({ name, type }) => ({ name, type })),
                      label,
                    ).toEqual(oracle.columns);
                  }
        // Exercise the same-day fallback for every bucket, beyond Home's week/month shapes.
        for (const name of ['active_members', 'new_members', 'source_mix', 'retention'] as const)
          for (const grain of [undefined, ...METRIC_OPTIONS[name].grains]) {
            const input = MetricInput.parse({ name, grain, period: periods[0] });
            const params = { 1: '2026-08-03T08:00:00Z', 2: '2026-08-03T18:00:00Z' };
            const actual = await runQuery(t.db, metricWs, { ...metricQuery(input).query, params });
            const oracle = await runQuery(t.db, metricWs, {
              ...liveMetricQuery(input).query,
              params,
            });
            expect(actual.rows, `${phase} same-day ${name} ${grain}`).toEqual(oracle.rows);
            expect(actual.columns).toEqual(oracle.columns);
          }
      }
    }, 300000);

    const query = async (name: string, params: Record<string, string> = { 1: start, 2: end }) =>
      (await runQuery(t.db, ws, { sql: recipe(name), params })).rows;
    it.each(MetricName.options)(
      'get_metric %s returns the declared aggregate shape on the synthetic fixture',
      async (name) => {
        for (const includeTeam of [false, true]) {
          const result = await getMetric(t.db, ws, {
            name,
            period: { start, end },
            team: includeTeam,
          });
          expect(() => MetricOutput.parse(result)).not.toThrow();
          expect(result.truncated).toBe(false);
          expect(result.columns.length).toBeGreaterThan(0);
          expect(
            result.rows.every((row) => Object.keys(row).length === result.columns.length),
          ).toBe(true);
          const counts = {
            active_members: { members: 'people' },
            new_members: { members: 'people' },
            activity_by_source: { contributions: 'events' },
            retention: { cohort_members: 'people', active_members: 'people' },
            reactivation: { members: 'people' },
            responsiveness: { known_threads: 'threads', answered_threads: 'threads' },
            contributor_funnel: { members: 'people' },
            organisation_coverage: { members: 'people', active_members: 'people' },
            source_mix: { members: 'people' },
            segment_movement: { members: 'people' },
            event_scorecard: { events: 'events', registrations: 'people', attendees: 'people' },
          }[name];
          for (const [column, unit] of Object.entries(counts)) {
            expect(result.columns.find((c) => c.name === column)).toEqual({
              name: column,
              type: 'integer',
              unit,
              label: column.replaceAll('_', ' '),
            });
            for (const row of result.rows) {
              expect(typeof row[column], `${name}.${column}`).toBe('number');
              expect(Number.isSafeInteger(row[column]), `${name}.${column}`).toBe(true);
              expect(row[column]).toBeGreaterThanOrEqual(0);
            }
          }
          expect(result.team).toBe(includeTeam);
        }
      },
    );
    it('get_metric team=true counts the fixture staff and leaves the next query excluded', async () => {
      const input = { name: 'active_members' as const, period: { start, end } };
      const excluded = await getMetric(t.db, ws, input);
      const included = await getMetric(t.db, ws, { ...input, team: true });
      expect(excluded.rows).toEqual([{ members: active.size }]);
      expect(Number(included.rows[0]?.members)).toBeGreaterThan(active.size);
      expect((await getMetric(t.db, ws, input)).rows).toEqual(excluded.rows);
    });
    it('active member counts humans, not accounts, and excludes team', async () => {
      expect(active.size).toBeGreaterThan(0);
      expect(await query('active member')).toEqual([{ members: active.size }]);
    });
    it('new vs returning counts only active people', async () => {
      const groups = new Map<string, number>();
      for (const h of active) {
        const key = (firstSeen.get(h) ?? '') >= start ? 'new' : 'returning';
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      expect(await query('new vs returning')).toEqual(
        [...groups].sort().map(([kind, members]) => ({ kind, members })),
      );
    });
    it('retention includes inactive people in the cohort denominator', async () => {
      const cohorts = new Map<string, string[]>();
      for (const h of community) {
        const first = firstSeen.get(h) ?? '';
        if (first >= end) continue;
        const key = month(first);
        cohorts.set(key, [...(cohorts.get(key) ?? []), h]);
      }
      const rows = await query('retention cohort', { 1: start });
      // A JSON number, not numeric's string: a chart must not plot it as a category.
      for (const r of rows) expect(typeof r.retained_percent).toBe('number');
      expect(rows.map((r) => ({ ...r, retained_percent: Number(r.retained_percent) }))).toEqual(
        [...cohorts].sort().map(([cohort, people]) => {
          const n = people.filter((h) => active.has(h)).length;
          return {
            cohort,
            cohort_members: people.length,
            active_members: n,
            retained_percent: Number(((100 * n) / people.length).toFixed(1)),
          };
        }),
      );
    });
    it('reactivated requires a full gap and earlier contribution', async () => {
      const gapPeople = new Set(
        activity.filter((a) => inRange(a.occurredAt, gap, start)).map((a) => a.human),
      );
      const prior = new Set(activity.filter((a) => a.occurredAt < gap).map((a) => a.human));
      expect(await query('reactivated', { 1: gap, 2: start, 3: end })).toEqual([
        { members: [...active].filter((h) => prior.has(h) && !gapPeople.has(h)).length },
      ]);
    });
    it('responsiveness reports coverage and null when fixture threads have no team answer', async () => {
      const starts = new Map<string, string>();
      for (const a of activity) {
        const ref = (a.payload as Record<string, unknown> | undefined)?.thread_ref;
        if (typeof ref !== 'string' || NON_POST_TYPES.includes(a.type)) continue;
        const key = `${a.connectionId}/${ref}`;
        if (!starts.has(key) || a.occurredAt < (starts.get(key) ?? ''))
          starts.set(key, a.occurredAt);
      }
      const expected = [...starts.values()].filter((at) => inRange(at)).length;
      expect(expected).toBeGreaterThan(0);
      expect(await query('responsiveness')).toEqual([
        { known_threads: expected, answered_threads: 0, median_seconds: null },
      ]);
    });
    it('contributor funnel counts event two and three distinct UTC weeks', async () => {
      const groups = [...active].map((h) => current.filter((a) => a.human === h));
      expect(await query('contributor funnel')).toEqual([
        {
          first: active.size,
          second: groups.filter((a) => a.length >= 2).length,
          sustained: groups.filter((a) => new Set(a.map((e) => week(e.occurredAt))).size >= 3)
            .length,
        },
      ]);
    });
    it('segment movement excludes team in both directions', async () => {
      expect(await query('segment movement')).toEqual([
        {
          segment_id: segmentId,
          segment_name: 'Fixture cohort',
          kind: 'entered',
          week: '2026-08-03',
          members: community.length,
        },
        {
          segment_id: segmentId,
          segment_name: 'Fixture cohort',
          kind: 'left',
          week: '2026-08-10',
          members: community.filter((h) => withOrg.has(h)).length,
        },
      ]);
    });
    it('organisation coverage preserves unknowns and counts active people per organisation', async () => {
      const expected = [true, false].map((known) => {
        const people = community.filter((h) => withOrg.has(h) === known);
        return {
          organisation_id: known ? orgId : null,
          name: known ? 'Fixture' : null,
          members: people.length,
          active_members: people.filter((h) => active.has(h)).length,
        };
      });
      expect(await query('organisation coverage')).toEqual(expect.arrayContaining(expected));
      expect((await query('organisation coverage')).length).toBe(2);
    });
    it('source mix counts overlapping people per source', async () => {
      const sources = [...new Set(current.map((a) => a.source))].sort();
      expect(await query('source mix')).toEqual(
        sources.map((source) => ({
          source,
          members: new Set(current.filter((a) => a.source === source).map((a) => a.human)).size,
        })),
      );
    });
    it('responsiveness uses the first subsequent team reply and a true median', async () => {
      const member = fixture.identities.find(
        (i) => !team.has(fixture.truth.get(i.id) ?? '') && i.sourceKind === 'slack',
      );
      const staff = fixture.identities.find(
        (i) => team.has(fixture.truth.get(i.id) ?? '') && i.connectionId === member?.connectionId,
      );
      if (!member || !staff) throw new Error('fixture needs a community and team Slack identity');
      const at = Date.parse('2027-01-01T00:00:00Z');
      await t.db.tenant(ws, async (tx) => {
        for (const [thread, delay] of [
          ['one', 60],
          ['two', 120],
        ] as const) {
          for (const [identity, seconds] of [
            [member, 0],
            [staff, delay],
            [staff, 240],
          ] as const)
            await tx.insert(schema.activityEvents).values({
              identityId: identityIds.get(identity.id) as string,
              connectionId: connectionIds.get(identity.connectionId) as string,
              externalId: `response-${thread}-${seconds}`,
              type: 'message',
              occurredAt: new Date(at + seconds * 1000),
              threadRef: `response-${thread}`,
            });
        }
      });
      expect(await query('responsiveness', { 1: '2027-01-01', 2: '2027-01-02' })).toEqual([
        { known_threads: 2, answered_threads: 2, median_seconds: 90 },
      ]);
      const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
      if (!report) throw new Error('missing responsiveness');
      expect(
        (
          await runQuery(
            t.db,
            ws,
            {
              sql: report.sql,
              params: { 1: '2027-01-01', 2: '2027-01-02' },
            },
            { defaultReport: report.key },
          )
        ).rows,
      ).toEqual([
        { week: '2026-12-28', known_threads: 2, answered_threads: 2, median_hours: 90 / 3600 },
      ]);
    });
  },
);

describe.skipIf(databaseUrl() === null)('event and closed-week scorecards', () => {
  let t: TestDatabase;
  let ws: string;
  let segment: string;
  let members: string[];
  const monday = '2026-08-03';
  const weekly = () =>
    runQuery(t.db, ws, {
      sql: recipe('weekly-scorecard'),
      params: { 1: monday, 2: 'Scorecard cohort' },
    });
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    members = await t.db.tenant(ws, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'luma', name: 'Events' })
        .returning();
      const [slack] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Chat' })
        .returning();
      const [s] = await tx.insert(schema.segments).values({ name: 'Scorecard cohort' }).returning();
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!connection || !slack || !s || !team) throw new Error('seed missing');
      segment = s.id;
      const people = await tx.insert(schema.members).values([{}, {}, {}, {}]).returning();
      const ids = people.map((p) => p.id);
      for (const [i, p] of people.entries()) {
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: connection.id,
            externalId: `p${i}`,
            sourceKind: 'luma',
            memberId: p.id,
          })
          .returning();
        const [chat] = await tx
          .insert(schema.identities)
          .values({
            connectionId: slack.id,
            externalId: `U${i}`,
            sourceKind: 'slack',
            memberId: p.id,
          })
          .returning();
        if (!identity || !chat) throw new Error('identity missing');
        await tx.insert(schema.segmentMemberships).values({
          memberId: p.id,
          segmentId: segment,
          enteredAt: new Date('2026-08-01'),
          leftAt: i === 2 ? new Date('2026-08-05') : null,
        });
        if (i === 3) await tx.insert(schema.memberTags).values({ memberId: p.id, tagId: team.id });
        for (const e of ['one', 'two']) {
          await tx.insert(schema.activityEvents).values({
            connectionId: connection.id,
            identityId: identity.id,
            externalId: `reg-${e}-${i}`,
            type: 'event_registered',
            threadRef: `event:${e}`,
            occurredAt: new Date('2026-07-01'),
          });
          if (i === 0 || i === 3)
            await tx.insert(schema.activityEvents).values({
              connectionId: connection.id,
              identityId: identity.id,
              externalId: `att-${e}-${i}`,
              type: 'event_attended',
              threadRef: `event:${e}`,
              occurredAt: new Date('2026-08-04'),
            });
        }
        await tx.insert(schema.activityEvents).values([
          {
            connectionId: slack.id,
            identityId: chat.id,
            externalId: `root-${i}`,
            type: 'message',
            threadRef: `slack:root-${i}`,
            occurredAt: new Date('2026-08-05'),
          },
          {
            connectionId: slack.id,
            identityId: chat.id,
            externalId: `reply-${i}`,
            type: 'message',
            threadRef: `slack:root-${i}`,
            occurredAt: new Date('2026-08-06'),
          },
          {
            connectionId: slack.id,
            identityId: chat.id,
            externalId: `old-${i}`,
            type: 'message',
            threadRef: `slack:old-${i}`,
            occurredAt: new Date('2026-07-01'),
          },
          {
            connectionId: slack.id,
            identityId: chat.id,
            externalId: `old-reply-${i}`,
            type: 'message',
            threadRef: `slack:old-${i}`,
            occurredAt: new Date('2026-08-06'),
          },
        ]);
      }
      /*
       * Readers: presence for a member who posted, for one who
       * only read, for the reader again after the week, and for staff.
       */
      const [reader] = await tx.insert(schema.members).values({}).returning();
      if (!reader) throw new Error('reader missing');
      const [readerChat] = await tx
        .insert(schema.identities)
        .values({
          connectionId: slack.id,
          externalId: 'UREADER',
          sourceKind: 'slack',
          memberId: reader.id,
        })
        .returning();
      const chats = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const chatOf = (externalId: string) => {
        const found = chats.find((c) => c.externalId === externalId);
        if (!found) throw new Error(`no identity ${externalId}`);
        return found.id;
      };
      if (!readerChat) throw new Error('reader identity missing');
      await tx.insert(schema.presenceDays).values([
        {
          connectionId: slack.id,
          identityId: readerChat.id,
          day: '2026-08-04',
          basis: 'daily_active',
        },
        {
          connectionId: slack.id,
          identityId: readerChat.id,
          day: '2026-08-11',
          basis: 'daily_active',
        },
        { connectionId: slack.id, identityId: chatOf('U0'), day: '2026-08-05', basis: 'last_seen' },
        {
          connectionId: slack.id,
          identityId: chatOf('U3'),
          day: '2026-08-05',
          basis: 'daily_active',
        },
      ]);
      /*
       * Content: thread facts, by origin. Two site threads and a
       * Slack-origin one in the week, one Slack thread before it, and one in
       * it whose root author is staff.
       */
      for (const [ref, origin, at, author] of [
        ['slack:C1:1.1', 'site', '2026-08-04T10:00:00Z', 'U0'],
        ['slack:C1:1.2', 'site', '2026-08-09T23:00:00Z', 'U1'],
        ['slack:C1:1.3', 'slack', '2026-08-05T10:00:00Z', 'U2'],
        ['slack:C1:1.4', 'slack', '2026-07-30T10:00:00Z', 'U1'],
        ['slack:C1:1.5', 'site', '2026-08-06T10:00:00Z', 'U3'],
      ] as const)
        await tx.insert(schema.threadFacts).values({
          connectionId: slack.id,
          threadRef: ref,
          title: `Thread ${ref}`,
          origin,
          postedAt: new Date(at),
          rootIdentityId: chatOf(author),
          source: 'tightknit',
        });
      for (const [id, venue, status, at] of [
        ['one', 'online', 'scheduled', '2026-08-04'],
        ['two', 'online', 'scheduled', '2026-08-05'],
        ['empty', 'in_person', 'scheduled', '2026-08-06'],
        ['cancelled', 'online', 'cancelled', '2026-08-07'],
        ['future', 'online', 'scheduled', '2099-08-07'],
      ] as const)
        await tx.insert(schema.communityEvents).values({
          connectionId: connection.id,
          externalId: id,
          threadRef: `event:${id}`,
          title: id,
          startsAt: new Date(at),
          venue,
          status,
        });
      return ids;
    });
  });
  afterAll(async () => t?.close());
  it('passes the guard and counts events and distinct people by event week and venue', async () => {
    const r = await runQuery(t.db, ws, {
      sql: recipe('event-scorecard'),
      params: { 1: monday, 2: '2026-08-10' },
    });
    expect(r.rows).toEqual([
      {
        week: monday,
        venue: 'in_person',
        events: 1,
        registrations: 0,
        attendees: 0,
        attendance_rate: null,
      },
      {
        week: monday,
        venue: 'online',
        events: 2,
        registrations: 3,
        attendees: 1,
        attendance_rate: 0.3333,
      },
    ]);
  });
  it('keeps a closed week stable after later joins and departures; counts readers from presence and content from thread facts by origin', async () => {
    const before = await weekly();
    expect(before.rows).toEqual([
      {
        week: monday,
        line: 'active_members',
        source: null,
        venue: null,
        // Three who posted and one who only read; staff are left out.
        total: 4,
        registrations: null,
        attendees: null,
        attendance_rate: null,
      },
      // Threads posted in the week, by origin; staff's and earlier ones left out.
      ...(
        [
          ['site', 2],
          ['slack', 1],
        ] as const
      ).map(([source, total]) => ({
        week: monday,
        line: 'content',
        source,
        venue: null,
        total,
        registrations: null,
        attendees: null,
        attendance_rate: null,
      })),
      {
        week: monday,
        line: 'events',
        source: null,
        venue: 'in_person',
        total: 1,
        registrations: 0,
        attendees: 0,
        attendance_rate: null,
      },
      {
        week: monday,
        line: 'events',
        source: null,
        venue: 'online',
        total: 2,
        registrations: 3,
        attendees: 1,
        attendance_rate: '0.33333333333333333333',
      },
      {
        week: monday,
        line: 'members',
        source: null,
        venue: null,
        total: 2,
        registrations: null,
        attendees: null,
        attendance_rate: null,
      },
      ...(
        [
          ['posted', 3],
          ['visited', 2],
          ['visited_without_posting', 1],
        ] as const
      ).map(([line, total]) => ({
        week: monday,
        line,
        source: null,
        venue: null,
        total,
        registrations: null,
        attendees: null,
        attendance_rate: null,
      })),
    ]);
    await t.db.tenant(ws, async (tx) => {
      const { eq, and } = await import('drizzle-orm');
      await tx
        .update(schema.segmentMemberships)
        .set({ leftAt: new Date('2026-08-12') })
        .where(
          and(
            eq(schema.segmentMemberships.segmentId, segment),
            eq(schema.segmentMemberships.memberId, members[0] as string),
          ),
        );
      await tx.insert(schema.segmentMemberships).values({
        segmentId: segment,
        memberId: members[2] as string,
        enteredAt: new Date('2026-08-13'),
      });
    });
    expect((await weekly()).rows).toEqual(before.rows);
    const futureMonday = new Date();
    futureMonday.setUTCDate(futureMonday.getUTCDate() + 14 - ((futureMonday.getUTCDay() + 6) % 7));
    for (const invalid of ['2026-08-04', futureMonday.toISOString().slice(0, 10)])
      expect(
        (
          await runQuery(t.db, ws, {
            sql: recipe('weekly-scorecard'),
            params: { 1: invalid, 2: 'Scorecard cohort' },
          })
        ).rows,
      ).toEqual([]);
  });
  /*
   * A Slack poll's daily refresh writes a `membership` row, stamped with the
   * ingest clock, for each new channel member. Counting it as a contribution
   * would move a join-only newcomer from `visited_without_posting` to `posted`.
   * The scorecard excludes the same non-contributing types as listPresence.
   */
  it('does not count a channel join or an account event as posting', async () => {
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const [slack] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Chat' })
        .returning();
      if (!slack) throw new Error('seed missing');
      await tx.insert(schema.segments).values({ name: 'Scorecard cohort' });
      const people = await tx.insert(schema.members).values([{}, {}]).returning();
      const ids = await tx
        .insert(schema.identities)
        .values(
          people.map((p, i) => ({
            connectionId: slack.id,
            externalId: `UJ${i}`,
            sourceKind: 'slack' as const,
            memberId: p.id,
          })),
        )
        .returning();
      const [joiner, poster] = ids;
      if (!joiner || !poster) throw new Error('identity missing');
      await tx.insert(schema.activityEvents).values([
        {
          connectionId: slack.id,
          identityId: joiner.id,
          externalId: 'member:C1:UJ0',
          type: 'membership',
          occurredAt: new Date('2026-08-04T09:00:00Z'),
        },
        {
          connectionId: slack.id,
          identityId: joiner.id,
          externalId: 'joined:UJ0',
          type: 'member_joined',
          occurredAt: new Date('2026-08-04T09:00:00Z'),
        },
        {
          connectionId: slack.id,
          identityId: poster.id,
          externalId: 'msg:C1:1',
          type: 'message',
          occurredAt: new Date('2026-08-05T09:00:00Z'),
        },
      ]);
      await tx.insert(schema.presenceDays).values(
        ids.map((i) => ({
          connectionId: slack.id,
          identityId: i.id,
          day: '2026-08-05',
          basis: 'daily_active' as const,
        })),
      );
    });
    const r = await runQuery(t.db, other, {
      sql: recipe('weekly-scorecard'),
      params: { 1: monday, 2: 'Scorecard cohort' },
    });
    const line = (name: string) => r.rows.find((x) => x.line === name)?.total;
    expect(line('posted')).toBe(1);
    expect(line('visited')).toBe(2);
    expect(line('visited_without_posting')).toBe(1);
    expect(line('active_members')).toBe(2);
  });

  it('counts native roots without mistaking replies for this week’s community posts', async () => {
    const ws = await seedWorkspace(t.system);
    const roots = [
      ['flarum', 'discussion_created'],
      ['verint', 'discussion_created'],
      ['vanilla', 'vanilla.discussion.created'],
      ['gainsight-cc', 'gainsight-cc.question.created'],
      ['discord', 'thread_created'],
      ['bettermode', 'bettermode.post.published'],
      ['gradual', 'gradual.forum_post_created'],
      ['circle', 'post_created'],
      ['dev', 'article'],
    ] as const;
    await t.db.tenant(ws, async (tx) => {
      for (const [sourceKind, type] of roots) {
        const connectionId = await seedConnection(tx, sourceKind);
        const account = async (externalId: string) => {
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('Missing member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({ connectionId, sourceKind, externalId, memberId: member.id })
            .returning();
          if (!identity) throw new Error('Missing identity');
          return identity;
        };
        const author = await account('member');
        const root = {
          connectionId,
          identityId: author.id,
          type,
          externalId: 'new',
          threadRef: 'new',
          occurredAt: new Date('2026-08-04T09:00:00Z'),
        };
        await tx.insert(schema.activityEvents).values(root);
        if (sourceKind === 'flarum')
          await tx
            .insert(schema.activityEvents)
            .values({ ...root, externalId: 'orphan', threadRef: 'orphan', type: 'post_created' });
        if (sourceKind === 'discord') {
          const staff = await account('staff');
          await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
          await tx.insert(schema.activityEvents).values([
            { ...root, externalId: 'old', threadRef: 'old', occurredAt: new Date('2026-07-01') },
            { ...root, externalId: 'staff', threadRef: 'staff', identityId: staff.id },
            ...['old', 'staff'].map((threadRef) => ({
              ...root,
              threadRef,
              type: 'message',
              externalId: `reply-${threadRef}`,
              occurredAt: new Date('2026-08-05'),
            })),
          ]);
        }
      }
    });
    const report = await runQuery(t.db, ws, {
      sql: recipe('weekly-scorecard'),
      params: { 1: monday, 2: 'Example' },
    });
    expect(
      Object.fromEntries(
        report.rows.filter((r) => r.line === 'content').map((r) => [String(r.source), r.total]),
      ),
    ).toEqual(Object.fromEntries(roots.map(([kind]) => [kind, 1])));
  });

  it('counts content from first-known roots for a connection no thread fact describes, and never twice', async () => {
    // A workspace without thread facts counts first-known roots as content.
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const conns = await tx
        .insert(schema.connections)
        .values([
          { kind: 'slack', name: 'Plain Slack' },
          { kind: 'github', name: 'Repos' },
          { kind: 'slack', name: 'Slack with Tightknit' },
        ])
        .returning();
      const [plain, repos, described] = conns;
      if (!plain || !repos || !described) throw new Error('seed missing');
      await tx.insert(schema.segments).values({ name: 'Scorecard cohort' });
      const [person] = await tx.insert(schema.members).values({}).returning();
      if (!person) throw new Error('member missing');
      const ids = await tx
        .insert(schema.identities)
        .values(
          [plain, repos, described].map((c) => ({
            connectionId: c.id,
            externalId: `x-${c.id}`,
            sourceKind: c.kind,
            memberId: person.id,
          })),
        )
        .returning();
      const row = (c: number, ref: string, type: string, at: string) => ({
        connectionId: conns[c]?.id as string,
        identityId: ids[c]?.id as string,
        externalId: `${c}-${ref}-${at}`,
        type,
        threadRef: ref,
        occurredAt: new Date(at),
      });
      await tx.insert(schema.activityEvents).values([
        row(0, 'slack:C9:1', 'message', '2026-08-04T09:00:00Z'),
        row(0, 'slack:C9:1', 'message', '2026-08-05T09:00:00Z'),
        row(0, 'slack:C9:2', 'message', '2026-07-20T09:00:00Z'),
        row(1, 'gh:1', 'issue', '2026-08-06T09:00:00Z'),
        // The described connection's roots are counted from its facts only.
        row(2, 'slack:C8:1', 'message', '2026-08-04T09:00:00Z'),
        row(2, 'slack:C8:2', 'message', '2026-08-04T10:00:00Z'),
      ]);
      await tx.insert(schema.threadFacts).values({
        connectionId: described.id,
        threadRef: 'slack:C8:1',
        title: 'Described',
        origin: 'site',
        postedAt: new Date('2026-08-04T09:00:00Z'),
        rootIdentityId: ids[2]?.id ?? null,
        source: 'tightknit',
      });
    });
    const r = await runQuery(t.db, other, {
      sql: recipe('weekly-scorecard'),
      params: { 1: monday, 2: 'Scorecard cohort' },
    });
    expect(r.rows.filter((x) => x.line === 'content').map((x) => [x.source, x.total])).toEqual([
      ['github', 1],
      ['site', 1],
      ['slack', 1],
    ]);
  });
});

/*
 * One definition of a contribution. A channel join (`membership`,
 * which the Slack poll stamps with the ingest clock) or an account event
 * (`member_joined`) is not activity in any recipe or default report that
 * counts active, contributor, returning or reactivated people: each filters on
 * analytics.activity.is_contribution.
 */
describe.skipIf(databaseUrl() === null)('a channel join is not a contribution anywhere', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [slack] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Chat' })
        .returning();
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:join.test', kind: 'email_domain', name: 'Join' })
        .returning();
      if (!slack || !org) throw new Error('seed missing');
      // joiner: only joins in August. poster: one message in August.
      // returner1/2: a June message, only a channel join in the July gap, a
      // message in August (reactivated). priorJoiner: only a June join, then
      // an August message (not reactivated: nothing contributed before the gap).
      const names = ['joiner', 'poster', 'returner1', 'returner2', 'priorJoiner'] as const;
      const people = await tx
        .insert(schema.members)
        .values(names.map(() => ({ createdAt: new Date('2026-08-02T00:00:00Z') })))
        .returning();
      const ids = await tx
        .insert(schema.identities)
        .values(
          people.map((p, i) => ({
            connectionId: slack.id,
            externalId: `U${i}`,
            sourceKind: 'slack' as const,
            memberId: p.id,
            firstSeen: new Date('2026-08-02T00:00:00Z'),
          })),
        )
        .returning();
      for (const p of people)
        await tx
          .insert(schema.organisationMembers)
          .values({ memberId: p.id, organisationId: org.id });
      const id = (name: (typeof names)[number]) => ids[names.indexOf(name)]?.id as string;
      const rows: [string, string, string][] = [
        ['joiner', 'membership', '2026-08-04T09:00:00Z'],
        ['joiner', 'member_joined', '2026-08-04T09:00:00Z'],
        ['poster', 'message', '2026-08-05T09:00:00Z'],
        ['returner1', 'message', '2026-06-10T09:00:00Z'],
        ['returner1', 'membership', '2026-07-10T09:00:00Z'],
        ['returner1', 'message', '2026-08-05T10:00:00Z'],
        ['returner2', 'message', '2026-06-11T09:00:00Z'],
        ['returner2', 'membership', '2026-07-11T09:00:00Z'],
        ['returner2', 'message', '2026-08-06T10:00:00Z'],
        ['priorJoiner', 'membership', '2026-06-12T09:00:00Z'],
        ['priorJoiner', 'message', '2026-08-06T11:00:00Z'],
      ];
      await tx.insert(schema.activityEvents).values(
        rows.map(([who, type, at], i) => ({
          connectionId: slack.id,
          identityId: id(who as (typeof names)[number]),
          externalId: `e${i}`,
          type,
          occurredAt: new Date(at),
        })),
      );
      await refreshAnalytics(tx);
    });
  });
  afterAll(async () => t?.close());
  const run = async (sql: string, params: Record<string, string | null>) =>
    (await runQuery(t.db, ws, { sql, params })).rows;
  const sum = (rows: Record<string, unknown>[], key: string) =>
    rows.reduce((n, r) => n + Number(r[key]), 0);
  const august = { 1: '2026-08-01', 2: '2026-09-01' };
  it('marks joins and account events false and everything else true', async () => {
    const rows = await run(
      'select type, is_contribution from analytics.activity group by type, is_contribution order by type',
      {},
    );
    expect(rows).toEqual([
      { type: 'member_joined', is_contribution: false },
      { type: 'membership', is_contribution: false },
      { type: 'message', is_contribution: true },
    ]);
  });
  it('leaves the joiner out of every recipe that counts people', async () => {
    expect(await run(recipe('active-member'), august)).toEqual([{ members: 4 }]);
    expect(await run(recipe('source-mix'), august)).toEqual([{ source: 'slack', members: 4 }]);
    expect(sum(await run(recipe('new-vs-returning'), august), 'members')).toBe(4);
    expect(await run(recipe('contributor-funnel'), august)).toEqual([
      { first: 4, second: 0, sustained: 0 },
    ]);
    expect(sum(await run(recipe('organisation-coverage'), august), 'active_members')).toBe(4);
    expect(sum(await run(recipe('retention-cohort'), { 1: '2026-08-01' }), 'active_members')).toBe(
      4,
    );
    // Two returners whose gap held only a channel join; the June join alone
    // gives priorJoiner nothing to return from.
    expect(
      await run(recipe('reactivated'), { 1: '2026-07-01', 2: '2026-08-01', 3: '2026-09-01' }),
    ).toEqual([{ members: 2 }]);
  });
  it('counts contributors in the analytics guide’s query and saved report', async () => {
    const guide = analyticsGuide.replaceAll(/\\\r?\n\s*/g, ' ');
    const query = /ocmgr analytics query\s+'([^']+)'/.exec(guide)?.[1];
    const report = /ocmgr reports create 'Contributors'\s+--sql\s+'([^']+)'/.exec(guide)?.[1];
    if (!query || !report) throw new Error('Missing contributor SQL in analytics guide');
    expect(await run(query, {})).toEqual([{ members: 4 }]);
    expect(await run(report, {})).toEqual([{ source: 'slack', members: 4 }]);
  });
  it('leaves the joiner out of every default report that counts people', async () => {
    const report = (key: string) => {
      const found = DEFAULT_REPORTS.find((r) => r.key === key);
      if (!found) throw new Error(`no default report ${key}`);
      return run(found.sql, august);
    };
    const weekly = (await report('active-weekly')) as Array<{ week: string; members: number }>;
    expect(weekly).toHaveLength(6);
    expect(weekly.filter((r) => r.members > 0)).toEqual([{ week: '2026-08-03', members: 4 }]);
    expect(sum(await report('new-vs-returning'), 'members')).toBe(4);
    expect(await report('source-mix')).toEqual([{ source: 'slack', members: 4 }]);
    expect((await report('contributor-funnel'))[0]).toEqual({ stage: '≥1 event', members: 4 });
    const cohort = await report('retention-cohorts');
    expect(cohort.find((r) => r.month_number === 0)).toMatchObject({
      cohort_members: 5,
      active_members: 4,
    });
  });
});

describe.skipIf(databaseUrl() === null)(
  'metric classified-bot inclusion is local and tenant-scoped',
  () => {
    let t: TestDatabase;
    let ws: string;
    let other: string;
    beforeAll(async () => {
      t = await freshDatabase();
      ws = await seedWorkspace(t.system);
      other = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [connection] = await tx
          .insert(schema.connections)
          .values({ kind: 'slack', name: 'Population' })
          .returning();
        if (!connection) throw new Error('missing connection');
        const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
        if (!tag) throw new Error('missing tag');
        for (const name of ['human', 'staff', 'bot', 'mixed']) {
          const [member] = await tx
            .insert(schema.members)
            .values({ createdAt: new Date(start) })
            .returning();
          if (!member) throw new Error('missing member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              connectionId: connection.id,
              externalId: name,
              sourceKind: 'slack',
              memberId: member.id,
              firstSeen: new Date(start),
            })
            .returning();
          if (!identity) throw new Error('missing identity');
          await tx.insert(schema.activityEvents).values({
            connectionId: connection.id,
            identityId: identity.id,
            externalId: name,
            type: 'message',
            occurredAt: new Date('2026-08-10'),
          });
          if (name === 'staff')
            await tx.insert(schema.memberTags).values({ memberId: member.id, tagId: tag.id });
          if (name === 'bot' || name === 'mixed')
            await tx.insert(schema.nonPersonAccounts).values({
              connectionId: connection.id,
              externalId: name,
              evidence: 'bot',
              evidenceAt: new Date(start),
              classifiedAt: new Date(start),
            });
          if (name === 'mixed')
            await tx.insert(schema.identities).values({
              connectionId: connection.id,
              externalId: 'mixed-human',
              sourceKind: 'slack',
              memberId: member.id,
              firstSeen: new Date(start),
            });
        }
      });
    });
    afterAll(async () => t?.close());

    it('excludes staff and all-bot holders, includes mixed holders, and resets inclusion', async () => {
      const input = { name: 'active_members' as const, period: { start, end } };
      expect((await getMetric(t.db, ws, input)).rows).toEqual([{ members: 2 }]);
      expect((await getMetric(t.db, ws, { ...input, team: true })).rows).toEqual([{ members: 4 }]);
      expect((await getMetric(t.db, ws, input)).rows).toEqual([{ members: 2 }]);
      expect((await getMetric(t.db, other, { ...input, team: true })).rows).toEqual([
        { members: 0 },
      ]);
      expect(
        (
          await runQuery(t.db, ws, {
            sql: 'select count(*)::int as members from analytics.members',
          })
        ).rows,
      ).toEqual([{ members: 3 }]);
    });
  },
);

describe.skipIf(databaseUrl() === null)('complete shared metric calendars', () => {
  let t: TestDatabase;
  let ws: string;
  let empty: string;
  // August and September both have activity; October proves monthly zero filling.
  const period = { start: '2026-08-15', end: '2026-11-01' };
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    empty = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [slack, github] = await tx
        .insert(schema.connections)
        .values([
          { kind: 'slack', name: 'Calendar chat' },
          { kind: 'github', name: 'Calendar code' },
        ])
        .returning();
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      const [segment] = await tx
        .insert(schema.segments)
        .values({ name: 'Calendar group' })
        .returning();
      if (!slack || !github || !team || !segment) throw new Error('missing labels');
      const ids = new Map<string, string>();
      for (const name of ['human', 'staff', 'bot']) {
        const [member] = await tx
          .insert(schema.members)
          .values({ createdAt: new Date('2026-08-01') })
          .returning();
        if (!member) throw new Error('missing member');
        for (const c of name === 'human' ? [slack, github] : [slack]) {
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              memberId: member.id,
              connectionId: c.id,
              sourceKind: c.kind,
              externalId: name,
              firstSeen: new Date('2026-08-01'),
            })
            .returning();
          if (!identity) throw new Error('missing identity');
          ids.set(`${name}/${c.kind}`, identity.id);
        }
        if (name === 'staff')
          await tx.insert(schema.memberTags).values({ memberId: member.id, tagId: team.id });
        if (name === 'bot')
          await tx.insert(schema.nonPersonAccounts).values({
            connectionId: slack.id,
            externalId: name,
            evidence: 'bot',
            evidenceAt: new Date('2026-08-01'),
            classifiedAt: new Date('2026-08-01'),
          });
        await tx.insert(schema.segmentMemberships).values({
          memberId: member.id,
          segmentId: segment.id,
          enteredAt: new Date('2026-08-20'),
        });
      }
      for (const [name, kind, at, thread] of [
        ['human', 'slack', '2026-08-20T10:00:00Z', 'one'],
        ['staff', 'slack', '2026-08-20T11:00:00Z', 'one'],
        ['bot', 'slack', '2026-08-21T10:00:00Z', 'bot'],
        ['human', 'github', '2026-09-05T10:00:00Z', null],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          identityId: ids.get(`${name}/${kind}`) as string,
          connectionId: kind === 'slack' ? slack.id : github.id,
          externalId: `${name}/${at}`,
          type: 'message',
          occurredAt: new Date(at),
          threadRef: thread,
        });
    });
  });
  afterAll(async () => t?.close());
  const expectedBuckets = {
    day: Array.from({ length: 78 }, (_, n) =>
      new Date(Date.parse(period.start) + n * 86400000).toISOString().slice(0, 10),
    ),
    week: [
      '2026-08-10',
      '2026-08-17',
      '2026-08-24',
      '2026-08-31',
      '2026-09-07',
      '2026-09-14',
      '2026-09-21',
      '2026-09-28',
      '2026-10-05',
      '2026-10-12',
      '2026-10-19',
      '2026-10-26',
    ],
    month: ['2026-08-01', '2026-09-01', '2026-10-01'],
  };
  it.each(['day', 'week', 'month'] as const)(
    'fills %s counts, dimensions and null response times in UTC',
    async (grain) => {
      const dates = expectedBuckets[grain];
      for (const name of [
        'active_members',
        'new_members',
        'activity_by_source',
        'source_mix',
        'segment_movement',
        'responsiveness',
      ] as const) {
        const result = await getMetric(t.db, ws, { name, grain, period });
        expect(result.truncated).toBe(false);
        const bucket = name === 'segment_movement' ? 'week' : 'period';
        expect([...new Set(result.rows.map((r) => r[bucket]))].sort()).toEqual(dates);
        const grouped = [
          'new_members',
          'activity_by_source',
          'source_mix',
          'segment_movement',
        ].includes(name);
        expect(result.rows).toHaveLength(dates.length * (grouped ? 2 : 1));
        const count =
          name === 'activity_by_source'
            ? 'contributions'
            : name === 'responsiveness'
              ? 'known_threads'
              : 'members';
        const countColumns = name === 'responsiveness' ? [count, 'answered_threads'] : [count];
        for (const column of countColumns) {
          expect(result.columns.find((c) => c.name === column)).toMatchObject({
            type: 'integer',
            unit:
              name === 'responsiveness'
                ? 'threads'
                : name === 'activity_by_source'
                  ? 'events'
                  : 'people',
          });
          for (const row of result.rows) {
            expect(typeof row[column], `${name}.${column}`).toBe('number');
            expect(Number.isSafeInteger(row[column]), `${name}.${column}`).toBe(true);
          }
        }
        expect(result.rows.reduce((n, r) => n + (r[count] as number), 0)).toBe(
          ['segment_movement', 'responsiveness'].includes(name) ? 1 : 2,
        );
        expect(result.rows.some((r) => r[count] === 0)).toBe(true);
        if (name === 'new_members') {
          expect(new Set(result.rows.map((r) => r.kind))).toEqual(new Set(['new', 'returning']));
          // The human was first seen on August 1, before the August 15 window.
          expect(result.rows.filter((r) => r.kind === 'new').every((r) => r.members === 0)).toBe(
            true,
          );
        }
        if (name === 'segment_movement')
          expect(result.rows.filter((r) => r.kind === 'left').every((r) => r.members === 0)).toBe(
            true,
          );
        if (name === 'responsiveness') {
          expect(result.rows.filter((r) => r.answered_threads === 1)).toHaveLength(1);
          expect(result.rows.find((r) => r.answered_threads === 1)?.median_seconds).toBe(3600);
          expect(
            result.rows
              .filter((r) => r.answered_threads === 0)
              .every((r) => r.median_seconds === null),
          ).toBe(true);
        }
      }
    },
  );
  it.each([
    ['0001-01-10', '0001-12-23 BC'],
    ['0003-01-01', '0002-01-02 BC'],
  ])(
    'binds the entire reactivation gap before year one for a period ending %s',
    async (end, gapStart) => {
      const result = await getMetric(t.db, empty, {
        name: 'reactivation',
        period: { start: '0001-01-01', end },
      });
      expect(result.params).toEqual({ 1: gapStart, 2: '0001-01-01', 3: end });
      expect(result.rows).toEqual([{ members: 0 }]);
    },
  );

  it('fills an empty community but never invents source/segment groups, including implicit weekly movement', async () => {
    for (const name of ['active_members', 'new_members', 'responsiveness'] as const) {
      const { rows } = await getMetric(t.db, empty, { name, period, grain: 'month' });
      expect(rows).toHaveLength(expectedBuckets.month.length * (name === 'new_members' ? 2 : 1));
      expect(
        rows.every((r) =>
          name === 'responsiveness'
            ? r.known_threads === 0 && r.answered_threads === 0 && r.median_seconds === null
            : r.members === 0,
        ),
      ).toBe(true);
    }
    for (const name of ['source_mix', 'activity_by_source', 'segment_movement'] as const)
      expect((await getMetric(t.db, empty, { name, period, grain: 'month' })).rows).toEqual([]);
    expect((await getMetric(t.db, ws, { name: 'segment_movement', period })).rows).toHaveLength(
      expectedBuckets.week.length * 2,
    );
    const included = await getMetric(t.db, ws, {
      name: 'active_members',
      period,
      grain: 'month',
      team: true,
    });
    expect(included.rows).toEqual([
      { period: '2026-08-01', members: 3 },
      { period: '2026-09-01', members: 1 },
      { period: '2026-10-01', members: 0 },
    ]);
  });
});
