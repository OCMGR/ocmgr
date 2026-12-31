import { createDb, schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
import { tagActivity } from '../src/activity-tags.js';
import { PASSIVE_EVENT_TYPES } from '../src/activity-types.js';
import { runQuery } from '../src/analytics.js';
import { DigestOutput, type DigestRuntime, digestPeriods, getDigest } from '../src/digest.js';
import { digestKpiSql } from '../src/digest-kpi-sql.js';
import { tagMember } from '../src/labels.js';
import { listMembers } from '../src/members-list.js';
import { mergeMembers } from '../src/merge-members.js';
import { aliasOrganisation } from '../src/organisation-aliases.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { activityTotals } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { stats } from '../src/stats.js';
import { setWorkspaceSettings } from '../src/team.js';
import { type ConnectionSummaryView, listConnections } from '../src/unmerge.js';
import { type DigestPlan, isOrderedLatestSeek, lastEventLimits } from './helpers/digest-plan.js';
import { measurePool } from './measure-pool.js';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing fixture data');
  return value;
}
// Full-history oracle retained to detect drift from the analytics view definitions.
// Active is is_contribution; new is a first *initiated* contribution (no
// reactions, stars or forks: PASSIVE_EVENT_TYPES) inside the period.
const PASSIVE_SQL = [...PASSIVE_EVENT_TYPES].map((type) => `'${type}'`).join(',');
const LEGACY_KPI_SQL = `with bounds as (
    select 'current' as period, $1::timestamptz as lo, $2::timestamptz as hi
    union all select 'previous', $3::timestamptz, $1::timestamptz
  ), act as (
    select activity_id, member_id, occurred_at, thread_id, type, is_team, is_contribution, is_thread_post from analytics.activity
  ), firsts as (
    select member_id, min(occurred_at) as first_at from act
    where not is_team and type not in (${PASSIVE_SQL}) group by member_id
  ), recent as (
    select activity_id, member_id, occurred_at, thread_id from act
    where not is_team and is_contribution and occurred_at >= $3::timestamptz and occurred_at < $2::timestamptz
  ), counts as (
    select b.period, count(distinct a.member_id)::int as active,
      count(distinct a.member_id) filter (where f.first_at >= b.lo and f.first_at < b.hi)::int as newcomers,
      count(a.activity_id)::int as contributions
    from bounds b left join recent a on a.occurred_at >= b.lo and a.occurred_at < b.hi
    left join firsts f on f.member_id=a.member_id group by b.period
  ), starts as (
    select thread_id, min(occurred_at) as started_at from act
    where not is_team and is_thread_post and thread_id in (
      select thread_id from act where not is_team and thread_id is not null
        and occurred_at >= $3::timestamptz and occurred_at < $2::timestamptz)
    group by thread_id having min(occurred_at) >= $3::timestamptz
  ), replies as (
    select b.period, s.thread_id, s.started_at, min(a.occurred_at) as replied_at
    from bounds b join starts s on s.started_at >= b.lo and s.started_at < b.hi
    left join act a on a.thread_id=s.thread_id and a.is_team and a.is_thread_post and a.type <> 'thread_created' and a.occurred_at > s.started_at and a.occurred_at < b.hi
    group by b.period, s.thread_id, s.started_at
  ), reply_stats as (
    select period, count(*)::int as known, count(replied_at)::int as answered,
      percentile_cont(0.5) within group (order by extract(epoch from replied_at-started_at)) as seconds
    from replies group by period
  ) select c.*, r.known, r.answered, r.seconds,
    (select max(occurred_at) from act where not is_team) as last_event_at
    from counts c left join reply_stats r on r.period=c.period order by c.period`;

const now = new Date('2026-10-21T12:00:00Z');
describe.skipIf(databaseUrl() === null)('community digest', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  function runtime(ws: string): DigestRuntime {
    return {
      run: (read) => t.db.tenant(ws, read),
      connections: (now, options) =>
        t.db.tenant(ws, (tx) => listConnections(tx, undefined, { ...options, now })),
    };
  }
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const slack = await seedConnection(tx, 'slack');
      const old = await seedIdentity(tx, connection);
      await tx
        .update(schema.identities)
        .set({ firstSeen: new Date('2026-01-01') })
        .where(eq(schema.identities.id, old.id));
      const newcomer = await seedIdentity(tx, connection);
      const second = await seedIdentity(tx, connection);
      const team = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: team.memberId, tag: 'team' });
      const events = await tx
        .insert(schema.activityEvents)
        .values([
          {
            identityId: old.id,
            connectionId: connection,
            externalId: 'prev',
            type: 'issue',
            occurredAt: new Date('2026-10-05T00:00:00Z'),
            threadRef: 'previous',
            ref: 'https://example.org/prev',
          },
          {
            identityId: team.id,
            connectionId: connection,
            externalId: 'prev-answer',
            type: 'comment',
            occurredAt: new Date('2026-10-05T01:00:00Z'),
            threadRef: 'previous',
          },
          {
            identityId: newcomer.id,
            connectionId: connection,
            externalId: 'joined',
            type: 'membership',
            occurredAt: new Date('2026-09-01T00:00:00Z'),
          },
          {
            identityId: newcomer.id,
            connectionId: connection,
            externalId: 'first',
            type: 'issue',
            occurredAt: new Date('2026-10-12T00:00:00Z'),
            threadRef: 'answered',
            ref: 'https://example.org/first',
          },
          {
            identityId: team.id,
            connectionId: connection,
            externalId: 'answer',
            type: 'comment',
            occurredAt: new Date('2026-10-12T02:00:00Z'),
            threadRef: 'answered',
          },
          {
            identityId: old.id,
            connectionId: connection,
            externalId: 'current',
            type: 'comment',
            occurredAt: new Date('2026-10-14T00:00:00Z'),
          },
          {
            identityId: old.id,
            connectionId: connection,
            externalId: 'question',
            type: 'issue',
            occurredAt: new Date('2026-10-01T00:00:00Z'),
            threadRef: 'unanswered',
            ref: 'https://example.org/question',
            payload: { title: 'Help ada@example.org', text: 'never return message words' },
          },
          {
            identityId: old.id,
            connectionId: connection,
            externalId: 'handled',
            type: 'issue',
            occurredAt: new Date('2026-09-01T00:00:00Z'),
            threadRef: 'handled',
            ref: 'https://example.org/handled',
          },
          {
            identityId: second.id,
            connectionId: connection,
            externalId: 'reaction',
            type: 'star',
            occurredAt: new Date('2026-10-13T00:00:00Z'),
          },
          {
            identityId: second.id,
            connectionId: connection,
            externalId: 'exclusive',
            type: 'issue',
            occurredAt: new Date('2026-10-19T00:00:00.123Z'),
          },
        ])
        .returning({ id: schema.activityEvents.id });
      await tagActivity(tx, { eventId: required(events[7]).id, tag: 'handled' });
      const [a, b] = [old.id, newcomer.id].sort() as [string, string];
      await tx.insert(schema.reviewItems).values({
        aIdentityId: a,
        bIdentityId: b,
        score: 0.96,
        logit: 3,
        breakdown: {},
        createdAt: new Date('2026-09-01T00:00:00Z'),
      });
      const run = await seedIngestRun(tx, connection);
      for (const [person, at] of [
        [old, '2026-01-01'],
        [newcomer, '2026-10-12'],
        [second, '2026-10-13'],
      ] as const) {
        await tx.insert(schema.observations).values({
          identityId: person.id,
          field: 'email',
          value: `${person.id}@example.org`,
          valueNorm: `${person.id}@example.org`,
          verified: true,
          observedAt: new Date(at),
          ingestRunId: run,
        });
      }
      await rebuildOrganisations(tx);
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Digest fixture',
          sourceKind: 'github',
          destinationConnectionId: slack,
          destinationChannelId: 'C1',
        })
        .returning();
      await tx.insert(schema.deliveries).values([
        {
          ruleId: required(rule).id,
          activityId: required(events[3]).id,
          status: 'sent',
          postedAt: new Date('2026-10-12'),
          createdAt: new Date('2026-10-11'),
        },
        {
          ruleId: required(rule).id,
          activityId: required(events[5]).id,
          status: 'skipped',
          createdAt: new Date('2026-10-14'),
        },
        {
          ruleId: required(rule).id,
          activityId: required(events[8]).id,
          status: 'sent',
          postedAt: new Date('2026-10-19'),
          createdAt: new Date('2026-10-18'),
        },
      ]);
      return { connection, slack, events, newcomer, second };
    });
    return { ws, ...data };
  }
  it('selects exactly the digest newcomers, ignoring earlier joins and bounding both ends', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      for (const [index, at] of ['2026-10-19T00:00:00Z', '2026-10-20T00:00:00Z'].entries()) {
        const person = await seedIdentity(tx, f.connection);
        await tx.insert(schema.activityEvents).values({
          identityId: person.id,
          connectionId: f.connection,
          externalId: `late-${index}`,
          type: 'issue',
          occurredAt: new Date(at),
        });
      }
    });
    const digest = await getDigest(runtime(f.ws), { sections: ['needs_you'] }, now);
    const result = await t.db.tenant(f.ws, (tx) =>
      listMembers(tx, {
        team: false,
        filter: {
          all: [
            {
              field: 'activity.first_at',
              op: 'after',
              value: digest.period.start,
              where: { initiated_by_member: true },
            },
            {
              field: 'activity.first_at',
              op: 'before',
              value: digest.period.end,
              where: { initiated_by_member: true },
            },
          ],
        },
      }),
    );
    const item = digest.needs_you?.items.find((item) => item.kind === 'newcomers');
    // `second` only starred in the period; their first post lands after it.
    expect(item).toMatchObject({ count: 1 });
    expect(result.total).toBe(1);
    expect(result.members.map((member) => member.memberId)).toEqual([f.newcomer.memberId]);
  });
  it('counts only posts and replies as a first contribution, on the card, the KPI, Activity and See newcomers', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const people = {
        likedThenPosted: await seedIdentity(tx, connection),
        onlyReacted: await seedIdentity(tx, connection),
        posted: await seedIdentity(tx, connection),
        joinedThenPosted: await seedIdentity(tx, connection),
        postedBefore: await seedIdentity(tx, connection),
        staff: await seedIdentity(tx, connection),
      };
      await tagMember(tx, { memberId: people.staff.memberId, tag: 'team' });
      // The digest's week for `now` is 12–19 October; the previous one 5–12.
      const rows: [keyof typeof people, string, string][] = [
        ['likedThenPosted', 'like', '2026-10-06T00:00:00Z'],
        ['likedThenPosted', 'message', '2026-10-13T00:00:00Z'],
        ['onlyReacted', 'reaction', '2026-10-14T00:00:00Z'],
        ['posted', 'message', '2026-10-15T00:00:00Z'],
        ['joinedThenPosted', 'membership', '2026-10-07T00:00:00Z'],
        ['joinedThenPosted', 'message', '2026-10-16T00:00:00Z'],
        ['postedBefore', 'message', '2026-10-08T00:00:00Z'],
        ['postedBefore', 'reaction', '2026-10-14T00:00:00Z'],
        ['staff', 'reaction', '2026-10-17T00:00:00Z'],
      ];
      await tx.insert(schema.activityEvents).values(
        rows.map(([who, type, at], index) => ({
          identityId: people[who].id,
          connectionId: connection,
          externalId: `first-${index}`,
          type,
          occurredAt: new Date(at),
        })),
      );
    });
    const digest = await getDigest(runtime(ws), {}, now);
    expect(digest.period).toMatchObject({
      start: '2026-10-12T00:00:00.000Z',
      end: '2026-10-19T00:00:00.000Z',
    });
    const card = digest.needs_you?.items.find((item) => item.kind === 'newcomers');
    for (const [window, expected] of [
      [digest.period, 3],
      [digest.previous, 1],
    ] as const) {
      const [activity, members] = await t.db.tenant(ws, async (tx) => [
        await activityTotals(tx, {
          firstContribution: true,
          since: window.start,
          until: window.end,
        }),
        await listMembers(tx, {
          team: false,
          filter: {
            all: [
              {
                field: 'activity.first_at',
                op: 'after',
                value: window.start,
                where: { initiated_by_member: true },
              },
              {
                field: 'activity.first_at',
                op: 'before',
                value: window.end,
                where: { initiated_by_member: true },
              },
            ],
          },
        }),
      ]);
      expect(activity.total).toBe(expected);
      expect(members.total).toBe(expected);
    }
    // A like is not a first contribution: the post on 13 October after the
    // like on 6 October is new this week, and a member who has only reacted is
    // never new. Last week's one newcomer is the post on 8 October.
    expect(card).toMatchObject({ count: 3 });
    expect(digest.kpis?.new_members).toEqual({ value: 3, previous: 1 });
    // Reactions still make somebody active, so they are returning: new +
    // returning = active, in both periods.
    expect(digest.kpis?.active_members).toEqual({ value: 5, previous: 2 });
    expect(digest.kpis?.returning_members).toEqual({ value: 2, previous: 1 });
  });
  it('shares closed analytics metrics, filters, counts and tenant boundaries', async () => {
    const f = await fixture();
    const result = DigestOutput.parse(await getDigest(runtime(f.ws), { format: 'text' }, now));
    expect(result.team_excluded).toBe(1);
    expect(result.kpis).toEqual({
      // `second` only starred this week: active and returning, not new.
      active_members: { value: 3, previous: 1 },
      new_members: { value: 1, previous: 0 },
      returning_members: { value: 2, previous: 1 },
      contributions: { value: 3, previous: 1 },
      median_first_reply: {
        seconds: 7200,
        previous_seconds: 3600,
        known_threads: 1,
        answered_threads: 1,
      },
      last_event_at: '2026-10-19T00:00:00.123Z',
    });
    const items = required(result.needs_you).items;
    expect(items.find((i) => i.kind === 'review')).toMatchObject({
      count: 1,
      high_confidence: 1,
      oldest_open_at: '2026-09-01T00:00:00.000Z',
    });
    expect(items.find((i) => i.kind === 'unanswered')).toMatchObject({
      count: 1,
      by_source: { github: 1 },
      oldest: { activity_id: required(f.events[6]).id, title: 'Help a***@example.org' },
    });
    expect(items.find((i) => i.kind === 'newcomers')).toMatchObject({
      count: 1,
      at_known_organisations: 1,
      top_organisation: { key: 'domain:example.org', name: 'Example', count: 1 },
    });
    expect(items.find((i) => i.kind === 'routing')).toMatchObject({
      open: true,
      delivered: 1,
      skipped: 1,
      enabled_rules: 1,
    });
    expect(required(result.needs_you).open).toBe(4);
    expect(required(result.needs_you).open).toBe(items.filter((i) => i.open).length);
    expect(JSON.stringify(result)).not.toMatch(/never return message words|ada@example.org/);
    await t.db.tenant(f.ws, async (tx) => {
      const totals = await activityTotals(tx, {
        needsReply: true,
        team: false,
        excludeActivityTags: ['handled'],
      });
      expect(totals.total).toBe(1);
      const s = await stats(tx);
      expect(s.members.active - s.members.community).toBe(result.team_excluded);
      expect(s.review.open).toBe(1);
    });
    const other = await seedWorkspace(t.system);
    const empty = DigestOutput.parse(await getDigest(runtime(other), {}, now));
    expect(empty.needs_you).toEqual({
      open: 0,
      items: [
        { kind: 'review', open: false, count: 0, high_confidence: 0, oldest_open_at: null },
        {
          kind: 'newcomers',
          open: false,
          count: 0,
          at_known_organisations: 0,
          top_organisation: null,
        },
      ],
    });
    expect(empty.kpis?.active_members.value).toBe(0);
    expect(empty.kpis?.median_first_reply.seconds).toBeNull();
    expect(empty.kpis?.last_event_at).toBeNull();
  });
  it('counts unanswered questions from both sources and resolves the oldest title once for the digest', async () => {
    const f = await fixture();
    const id = '00000000-0000-4000-8000-000000000001';
    const at = new Date('2026-10-01T00:00:00Z');
    await t.db.tenant(f.ws, async (tx) => {
      const [person] = await tx
        .insert(schema.identities)
        .values({
          memberId: f.newcomer.memberId,
          sourceKind: 'slack',
          connectionId: f.slack,
          externalId: 'slack-asker',
        })
        .returning({ id: schema.identities.id });
      await tx.insert(schema.activityEvents).values({
        id,
        identityId: required(person).id,
        connectionId: f.slack,
        externalId: 'msg:123',
        threadRef: 'slack:123',
        ref: 'https://slack.example/123',
        type: 'message',
        occurredAt: at,
      });
      await tx.insert(schema.threadFacts).values({
        connectionId: f.slack,
        threadRef: 'slack:123',
        title: 'Ask robin@example.org',
        source: 'tightknit',
        origin: 'slack',
        postedAt: at,
      });
    });
    const digest = await getDigest(runtime(f.ws), { sections: ['needs_you'] }, now);
    expect(digest.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
      count: 2,
      by_source: { github: 1, slack: 1 },
      oldest: { activity_id: id, at: at.toISOString(), title: 'Ask r***@example.org' },
    });
  });
  it('only counts replies that have occurred by the digest clock', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const author = await seedIdentity(tx, connectionId);
      const responder = await seedIdentity(tx, connectionId);
      const common = { connectionId, threadRef: 'github:Org/App#1', ref: 'support' };
      await tx.insert(schema.activityEvents).values([
        {
          ...common,
          identityId: author.id,
          type: 'issue',
          externalId: 'issue:Org/App#1',
          occurredAt: new Date('2026-10-01'),
        },
        {
          ...common,
          identityId: responder.id,
          type: 'comment',
          externalId: 'comment:Org/App:5',
          occurredAt: now,
        },
      ]);
    });
    const unanswered = async (at: Date) =>
      (await getDigest(runtime(ws), { sections: ['needs_you'] }, at)).needs_you?.items.find(
        (i) => i.kind === 'unanswered',
      );
    expect(await unanswered(new Date(now.getTime() - 1))).toMatchObject({ count: 1 });
    expect(await unanswered(now)).toMatchObject({ count: 0 });
  });

  it.each([99, 100, 101])(
    'caps %i unanswered questions, with oldest outside the capped set',
    async (total) => {
      const ws = await seedWorkspace(t.system);
      const oldestAt = new Date(now.getTime() - 80 * 86_400_000);
      const oldestId = await t.db.tenant(ws, async (tx) => {
        const github = await seedConnection(tx);
        const slack = await seedConnection(tx, 'slack');
        const person = await seedIdentity(tx, github);
        const slackMember = await seedIdentity(tx, slack);
        const [slackIdentity] = await tx
          .insert(schema.identities)
          .values({
            memberId: slackMember.memberId,
            sourceKind: 'slack',
            connectionId: slack,
            externalId: 'slack-cap-asker',
          })
          .returning({ id: schema.identities.id });
        const slackPerson = required(slackIdentity);
        const events = await tx
          .insert(schema.activityEvents)
          .values(
            Array.from({ length: total }, (_, n) => ({
              identityId: n === 0 ? slackPerson.id : person.id,
              connectionId: n === 0 ? slack : github,
              externalId: `cap-${n}`,
              threadRef: `cap-${n}`,
              ref: `https://example.org/cap-${n}`,
              type: 'message',
              occurredAt: new Date(oldestAt.getTime() + n * 60_000),
              payload: { title: n === 0 ? 'Oldest question' : 'Newer question' },
            })),
          )
          .returning({ id: schema.activityEvents.id });
        return required(events[0]).id;
      });
      const result = DigestOutput.parse(
        await getDigest(runtime(ws), { sections: ['needs_you'], format: 'text' }, now),
      );
      expect(result.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
        count: Math.min(total, 100),
        capped: total >= 100,
        window_days: 90,
        by_source: total > 100 ? { github: 100 } : { github: total - 1, slack: 1 },
        oldest: { activity_id: oldestId, at: oldestAt.toISOString(), title: 'Oldest question' },
      });
      const item = result.needs_you?.items.find((i) => i.kind === 'unanswered');
      if (!item || !('count' in item) || item.kind !== 'unanswered')
        throw new Error('Missing questions');
      expect(Object.values(item.by_source).reduce((sum, count) => sum + count, 0)).toBe(item.count);
      expect(result.text).toContain(`${total >= 100 ? '99+' : '99'} unanswered questions`);
      expect(result.text).toContain('(last 90 days)');
    },
  );

  it('bounds questions at 90 days while retaining team, handled, answer and SLA exclusions', async () => {
    const ws = await seedWorkspace(t.system);
    const boundary = now.getTime() - 90 * 86_400_000;
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const team = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: team.memberId, tag: 'team' });
      await setWorkspaceSettings(tx, { replySlaHours: 24 });
      const events = await tx
        .insert(schema.activityEvents)
        .values(
          [
            { externalId: 'outside', occurredAt: new Date(boundary - 1) },
            { externalId: 'boundary', occurredAt: new Date(boundary) },
            { externalId: 'inside', occurredAt: new Date(boundary + 1) },
            { externalId: 'team', occurredAt: new Date(boundary + 2), identityId: team.id },
            { externalId: 'handled', occurredAt: new Date(boundary + 3) },
            { externalId: 'answered', occurredAt: new Date(boundary + 4) },
            // Equality is not past the SLA, even if the test runs after as_of.
            { externalId: 'sla-boundary', occurredAt: new Date(now.getTime() - 86_400_000) },
            { externalId: 'future', occurredAt: new Date(now.getTime() + 86_400_000) },
          ].map((event) => ({
            connectionId: connection,
            identityId: person.id,
            type: 'issue',
            ref: `https://example.org/${event.externalId}`,
            threadRef: event.externalId,
            ...event,
          })),
        )
        .returning({ id: schema.activityEvents.id });
      await tagActivity(tx, { eventId: required(events[4]).id, tag: 'handled' });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: team.id,
        externalId: 'answer',
        type: 'comment',
        threadRef: 'answered',
        occurredAt: new Date(boundary + 5),
      });
      return events;
    });
    for (const period of ['week', 'quarter'] as const) {
      const digest = await getDigest(runtime(ws), { period, sections: ['needs_you'] }, now);
      expect(digest.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
        count: 2,
        capped: false,
        by_source: { github: 2 },
        oldest: { activity_id: required(ids[1]).id, at: new Date(boundary).toISOString() },
      });
    }
    // With a much later as_of the window is empty, not a stale oldest or absent capped flag.
    const empty = await getDigest(
      runtime(ws),
      { sections: ['needs_you'] },
      new Date(now.getTime() + 100 * 86_400_000),
    );
    expect(empty.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
      count: 0,
      open: false,
      capped: false,
      by_source: {},
      oldest: null,
    });
  });

  it('seeks the newest capped questions and the independent oldest using time indexes', async () => {
    const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await setWorkspaceSettings(tx, { replySlaHours: 24 });
      // Spread across many accounts, as a real workspace is: with one account the
      // planner rightly walks that account's own time index instead.
      const people: string[] = [];
      for (let n = 0; n < 200; n++) people.push((await seedIdentity(tx, connection)).id);
      const person = sql`(${sql.param(people)}::uuid[])[n % 200 + 1]`;
      for (let start = 0; start < (benchmark ? 50_000 : 5_000); start += 1_000) {
        await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at, thread_ref, ref)
          select ${connection}::uuid, ${person}, 'old-' || n, 'issue',
            ${now.toISOString()}::timestamptz - interval '180 days' + n * interval '1 second',
            'old-' || n, 'https://example.org/old-' || n
          from generate_series(${start}::int, ${start + 999}::int) n`);
      }
      await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at, thread_ref, ref)
        select ${connection}::uuid, ${person}, 'recent-' || n, 'issue',
          ${now.toISOString()}::timestamptz - interval '2 days' + n * interval '1 second',
          'recent-' || n, 'https://example.org/recent-' || n
        from generate_series(1, 1500) n`);
    });
    await t.superuser.query('analyze');
    const statements: SQL[] = [];
    const r = runtime(ws);
    const dialect = new PgDialect();
    r.run = (read) =>
      t.db.tenant(ws, (tx) =>
        read(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== 'execute') return Reflect.get(target, key, receiver);
              return (query: SQL) => {
                if (dialect.sqlToQuery(query).sql.includes('with questions as materialized'))
                  statements.push(query);
                return target.execute(query);
              };
            },
          }) as TenantTx,
        ),
      );
    const result = await getDigest(r, { sections: ['needs_you'] }, now);
    expect(result.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
      count: 100,
      capped: true,
      oldest: { at: new Date(now.getTime() - 2 * 86_400_000 + 1000).toISOString() },
    });
    // Only the first recent question is old enough at this instant.
    const sparse = await getDigest(
      r,
      { sections: ['needs_you'] },
      new Date(now.getTime() - 86_400_000 + 1500),
    );
    expect(sparse.needs_you?.items.find((i) => i.kind === 'unanswered')).toMatchObject({
      count: 1,
      capped: false,
      oldest: { at: new Date(now.getTime() - 2 * 86_400_000 + 1000).toISOString() },
    });
    expect(statements).toHaveLength(2);
    type Plan = {
      'Node Type': string;
      'Index Name'?: string;
      'Index Cond'?: string;
      'Relation Name'?: string;
      'Actual Rows': number;
      'Actual Loops': number;
      'Shared Hit Blocks': number;
      'Shared Read Blocks': number;
      Plans?: Plan[];
    };
    const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
    await t.db.tenant(ws, async (tx) => {
      const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        sql`explain(analyze,buffers,format json) ${required(statements[0])}`,
      );
      const plan = required(required(explained.rows[0])['QUERY PLAN'][0]).Plan;
      const tree = nodes(plan);
      // Both seeks are bounded by a time index under a Limit. Which one the planner
      // picks depends on the account spread (a 70k-member copy uses the workspace
      // time indexes); it must never scan the activity table.
      expect(
        tree.filter(
          (n) =>
            n['Index Name']?.startsWith('activity_events_') &&
            n['Index Cond']?.includes('occurred_at >='),
        ).length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        tree.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'activity_events'),
      ).toBe(false);
      expect(tree.some((n) => n['Node Type'] === 'Limit')).toBe(true);
      const sparsePlan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        sql`explain(analyze,buffers,format json) ${required(statements[1])}`,
      );
      const sparseTree = nodes(required(required(sparsePlan.rows[0])['QUERY PLAN'][0]).Plan);
      const windowScans = sparseTree.filter(
        (n) =>
          n['Index Name']?.startsWith('activity_events_') &&
          n['Index Cond']?.includes('occurred_at >='),
      );
      expect(windowScans.some((n) => n['Actual Loops'] > 0)).toBe(true);
      expect(windowScans.some((n) => n['Actual Loops'] === 0)).toBe(true);
      if (benchmark) {
        expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(10_000);
        // The oldest title can also seek its single thread root through a time index.
        expect(
          tree
            .filter(
              (n) =>
                n['Index Name'] === 'activity_events_occurred_idx' ||
                n['Index Name'] === 'activity_events_oldest_idx',
            )
            .reduce((sum, n) => sum + n['Actual Rows'], 0),
        ).toBeLessThanOrEqual(102);
      }
    });
  });

  it('uses a true median, known-thread coverage and replies strictly before period end', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const team = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: team.memberId, tag: 'team' });
      const start = new Date('2026-10-12T00:00:00Z');
      // An old thread resurfacing in the current period is not a new start.
      for (const [externalId, occurredAt, identityId] of [
        ['old-root', '2026-10-04', member.id],
        ['old-follow-up', '2026-10-13', member.id],
        ['old-answer', '2026-10-14', team.id],
      ] as const) {
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId,
          externalId,
          type: 'comment',
          threadRef: 'old',
          occurredAt: new Date(occurredAt),
        });
      }
      for (let index = 0; index < 3; index++) {
        await tx.insert(schema.activityEvents).values([
          {
            identityId: member.id,
            connectionId: connection,
            externalId: `root-${index}`,
            type: 'issue',
            occurredAt: start,
            threadRef: `thread-${index}`,
          },
          {
            identityId: team.id,
            connectionId: connection,
            externalId: `reply-${index}`,
            type: 'comment',
            occurredAt:
              index === 2
                ? new Date('2026-10-19T00:00:00Z')
                : new Date(start.getTime() + (index + 1) * 1000),
            threadRef: `thread-${index}`,
          },
        ]);
      }
      // A team post at the same instant as the start, or before it, is not a reply.
      for (const [thread, at] of [
        ['same-instant', start],
        ['team-first', new Date(start.getTime() - 3_600_000)],
      ] as const) {
        await tx.insert(schema.activityEvents).values([
          {
            identityId: member.id,
            connectionId: connection,
            externalId: `root-${thread}`,
            type: 'issue',
            occurredAt: start,
            threadRef: thread,
          },
          {
            identityId: team.id,
            connectionId: connection,
            externalId: `team-${thread}`,
            type: 'comment',
            occurredAt: at,
            threadRef: thread,
          },
        ]);
      }
    });
    const result = await getDigest(runtime(ws), { sections: ['kpis'] }, now);
    expect(result.kpis?.median_first_reply).toEqual({
      seconds: 2,
      previous_seconds: null,
      known_threads: 5,
      answered_threads: 2,
    });
  });
  it.each(['current', 'previous'] as const)(
    'keeps first replies within each %s thread and its own period',
    async (period) => {
      const periods = digestPeriods('week', now);
      const bounds = period === 'current' ? periods.period : periods.previous;
      const lo = new Date(bounds.start).getTime();
      const hi = new Date(bounds.end).getTime();
      const cases = [
        { name: 'no reply', posts: [], seconds: null },
        { name: 'earlier and simultaneous only', posts: [-1, 0, 0], seconds: null },
        { name: 'later after ties', posts: [-1, 0, 0, 2, 2, 9], seconds: 2 },
        { name: 'at period end', posts: [(hi - lo) / 1000], seconds: null },
        { name: 'after period end', posts: [(hi - lo) / 1000 + 1], seconds: null },
        {
          name: 'just before period end',
          posts: [(hi - lo) / 1000 - 1],
          seconds: (hi - lo) / 1000 - 1,
        },
        { name: 'other connection', posts: [1], otherConnection: true, seconds: null },
        { name: 'unknown thread', posts: [1], nullThread: true, seconds: null },
        { name: 'team only', posts: [1, 2], teamOnly: true, seconds: null },
      ];
      for (const c of cases) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          const member = await seedIdentity(tx, connection);
          const teamConnection = c.otherConnection ? await seedConnection(tx) : connection;
          const team = await seedIdentity(tx, teamConnection);
          await tagMember(tx, { memberId: team.memberId, tag: 'team' });
          const threadRef = c.nullThread ? null : 'thread';
          if (!c.teamOnly) {
            // Repeated community activity must still produce exactly one start.
            await tx.insert(schema.activityEvents).values(
              [0, 0, 3].map((offset, n) => ({
                connectionId: connection,
                identityId: member.id,
                externalId: `start-${n}`,
                type: 'comment',
                occurredAt: new Date(lo + offset * 1000),
                threadRef,
              })),
            );
          }
          for (const [n, offset] of c.posts.entries()) {
            await tx.insert(schema.activityEvents).values({
              connectionId: teamConnection,
              identityId: team.id,
              externalId: `team-${n}`,
              type: 'comment',
              occurredAt: new Date(lo + offset * 1000),
              threadRef,
            });
          }
          const actual = await tx.execute(await digestKpiSql(tx, periods));
          expect(
            actual.rows.find((row) => row.period === period),
            c.name,
          ).toMatchObject({
            known: c.nullThread || c.teamOnly ? null : 1,
            answered: c.nullThread || c.teamOnly ? null : c.seconds === null ? 0 : 1,
            seconds: c.seconds,
          });
        });
      }
    },
  );

  it('bounds first-reply work for a long thread under RLS', async () => {
    const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
    const ws = await seedWorkspace(t.system);
    const periods = digestPeriods('week', now);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const team = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: team.memberId, tag: 'team' });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: member.id,
        externalId: 'start',
        type: 'issue',
        occurredAt: new Date(periods.period.start),
        threadRef: 'long',
      });
      await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at, thread_ref)
        select ${connection}::uuid, ${team.id}::uuid, 'reply-' || n, 'comment',
          ${periods.period.start}::timestamptz + n * interval '1 second', 'long'
        from generate_series(1, ${benchmark ? 20000 : 200}::int) n`);
    });
    await t.superuser.query('analyze');
    await t.db.tenant(ws, async (tx) => {
      const statement = await digestKpiSql(tx, periods);
      const actual = await tx.execute(statement);
      expect(actual.rows.find((row) => row.period === 'current')).toMatchObject({
        known: 1,
        answered: 1,
        seconds: 1,
      });
      if (benchmark) {
        const explained = await tx.execute<{ 'QUERY PLAN': { 'Execution Time': number }[] }>(
          sql`explain(analyze,buffers,format json) ${statement}`,
        );
        expect(
          required(required(explained.rows[0])['QUERY PLAN'][0])['Execution Time'],
        ).toBeLessThan(5000);
      }
    });
  });
  it.each([['needs_you'], ['kpis'], ['needs_you', 'kpis']] as const)(
    'omits connection counts for digest sections %j without changing the result',
    async (...sections) => {
      const f = await fixture();
      const meter = measurePool(t.pool);
      const db = createDb(meter.pool);
      const r = runtime(f.ws);
      let calls = 0;
      r.connections = (at, options) => {
        calls++;
        expect(options).toEqual({ counts: false });
        return db.tenant(f.ws, (tx) => listConnections(tx, undefined, { ...options, now: at }));
      };
      const result = await getDigest(r, { sections }, now);
      expect(calls).toBe(1);
      // This meter sees only runtime.connections(), not the digest's other SQL.
      expect(meter.statements.some((q) => /\b(identities|observations)\b/.test(q.text))).toBe(
        false,
      );
      r.connections = (at) =>
        t.db.tenant(f.ws, (tx) => listConnections(tx, undefined, { now: at }));
      expect(result).toEqual(await getDigest(r, { sections }, now));
    },
  );

  it('keeps paused/import sources closed, opens stale polled sources, and selects the Slack repair target', async () => {
    const f = await fixture();
    const base = required((await runtime(f.ws).connections(now, { counts: false }))[0]);
    const source = (overrides: Partial<ConnectionSummaryView>): ConnectionSummaryView => ({
      ...base,
      lastSuccessAt: '2026-10-01T00:00:00.000Z',
      ...overrides,
    });
    const r = runtime(f.ws);
    r.connections = async () => [
      source({ connector: 'github', health: { state: 'paused' } }),
      source({ connector: 'csv', health: { state: 'no_recent_data' } }),
      source({ connector: 'generic', health: { state: 'no_recent_data' } }),
      source({ connector: 'github', health: { state: 'no_recent_data' }, name: 'Old github' }),
      source({
        connector: 'slack',
        id: f.slack,
        health: { state: 'healthy' },
        lastVerify: {
          ok: true,
          message: 'Verified fixture',
          checkedAt: now.toISOString(),
          details: { chatWrite: false, imWrite: true },
        },
      }),
      source({ internal: true, health: { state: 'attention', reason: 'verify_failed' } }),
    ];
    const result = await getDigest(r, { sections: ['needs_you'] }, now);
    expect(result.kpis).toBeUndefined();
    expect(result.needs_you?.items.find((i) => i.kind === 'sources')).toMatchObject({
      total: 5,
      needing_attention: 1,
      problems: [{ name: 'Old github' }],
    });
    expect(result.needs_you?.items.find((i) => i.kind === 'routing')).toMatchObject({
      connection_id: f.slack,
      can_post: false,
      can_dm: true,
    });
  });
  it('omits destinations and judgment from source checks and KPI warnings', async () => {
    const f = await fixture();
    const r = runtime(f.ws);
    const base = required((await r.connections(now, { counts: false }))[0]);
    const hidden: ConnectionSummaryView = {
      ...base,
      connector: 'bigquery',
      direction: 'sink',
      health: { state: 'attention', reason: 'disconnected' },
      lastEventAt: '2026-10-18T00:00:00.000Z',
    };
    r.connections = async () => [hidden, { ...hidden, connector: 'judgment', direction: 'source' }];
    const result = await getDigest(r, {}, new Date('2026-10-26T00:00:00Z'));
    expect(result.needs_you?.items.some((i) => i.kind === 'sources')).toBe(false);
    expect(result.kpis?.active_members).toEqual({ value: 1, previous: 3 });
  });

  it('prefers the known problem start over activity and verification timestamps', async () => {
    const f = await fixture();
    const r = runtime(f.ws);
    const base = required((await r.connections(now, { counts: false }))[0]);
    const since = '2026-10-20T17:00:00.000Z';
    r.connections = async () => [
      {
        ...base,
        connector: 'discourse',
        health: { state: 'attention', reason: 'presence_failed', since },
        lastSuccessAt: '2026-10-20T15:00:00.000Z',
      },
      {
        ...base,
        connector: 'generic',
        health: { state: 'attention', reason: 'gateway_rotation_pending', since },
        lastVerify: {
          ok: false,
          message: 'Failed check',
          checkedAt: now.toISOString(),
          details: {},
        },
      },
    ];
    const result = await getDigest(r, { sections: ['needs_you'] }, now);
    expect(result.needs_you?.items.find((i) => i.kind === 'sources')).toMatchObject({
      problems: [{ since }, { since }],
    });
  });

  it('uses successful import finishes for the oldest sync, even if the connection timestamp lags', async () => {
    const f = await fixture();
    const r = runtime(f.ws);
    const base = required((await r.connections(now, { counts: false }))[0]);
    const startedAt = '2026-10-20T15:00:00.000Z';
    const finishedAt = '2026-10-20T15:00:46.000Z';
    const csv: ConnectionSummaryView = {
      ...base,
      connector: 'csv',
      health: { state: 'no_recent_data' },
      lastRun: { kind: 'backfill', status: 'succeeded', startedAt, finishedAt },
      lastSuccessAt: startedAt,
    };
    const history = {
      ...csv,
      id: f.slack,
      connector: 'slack-export',
      lastRun: { kind: 'backfill', status: 'succeeded', startedAt, finishedAt: now.toISOString() },
    };
    delete history.lastSuccessAt;
    r.connections = async () => [csv, history];
    const result = await getDigest(r, { sections: ['needs_you'] }, now);
    expect(result.needs_you?.items.find((i) => i.kind === 'sources')).toMatchObject({
      total: 2,
      oldest_success_at: finishedAt,
    });
    // Without a completed run or a connection success we cannot say every source synced.
    r.connections = async () => [
      csv,
      { ...history, health: { state: 'never' }, lastRun: undefined },
    ];
    const unknown = await getDigest(r, { sections: ['needs_you'] }, now);
    expect(unknown.needs_you?.items.find((i) => i.kind === 'sources')).toMatchObject({
      oldest_success_at: null,
    });
  });

  it.each([
    // The October 19 event leaves one active member, down from three.
    ['2026-10-26T00:00:00Z', 1, 3, '2026-10-18T00:00:00.000Z'],
    ['2026-11-02T00:00:00Z', 0, 1, '2026-10-19T00:00:00.000Z'],
  ] as const)(
    'includes the source warning at %s for a drop to %i',
    async (at, value, previous, quietSince) => {
      const f = await fixture();
      const base = required((await runtime(f.ws).connections(now, { counts: false }))[0]);
      const r = runtime(f.ws);
      r.connections = async () => [
        {
          ...base,
          name: 'Quiet GitHub',
          lastEventAt: quietSince,
          health: { state: 'attention', reason: 'verify_failed' },
        },
      ];
      const result = await getDigest(r, { sections: ['kpis'] }, new Date(at));
      expect(result.kpis?.active_members).toMatchObject({
        value,
        previous,
        quiet_source: {
          connection_id: base.id,
          name: 'Quiet GitHub',
          last_event_at: quietSince,
        },
      });
      expect(result.needs_you).toBeUndefined();
    },
  );

  it('blames only a source that went quiet between the two periods', async () => {
    const f = await fixture();
    const r = runtime(f.ws);
    const base = required((await r.connections(now, { counts: false }))[0]);
    const failing = (name: string, lastEventAt: string): ConnectionSummaryView => ({
      ...base,
      name,
      lastEventAt,
      health: { state: 'attention', reason: 'verify_failed' },
    });
    // Compares 19 to 25 October with 12 to 18 October.
    const at = new Date('2026-10-26T00:00:00Z');
    const longSilent = failing('Long silent', '2026-10-11T23:59:59.999Z');
    const stillSending = failing('Still sending', '2026-10-19T00:00:00.000Z');
    r.connections = async () => [longSilent, stillSending];
    const unexplained = await getDigest(r, { sections: ['kpis'] }, at);
    expect(unexplained.kpis?.active_members).toEqual({ value: 1, previous: 3 });
    r.connections = async () => [
      longSilent,
      stillSending,
      failing('Went quiet', '2026-10-12T00:00:00.000Z'),
    ];
    const explained = await getDigest(r, { sections: ['kpis'] }, at);
    expect(explained.kpis?.active_members.quiet_source?.name).toBe('Went quiet');
  });

  it('tests the exact decline for each KPI before rounding the percentage', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const first = await seedIdentity(tx, connectionId);
      const second = await seedIdentity(tx, connectionId);
      // Active members fall by half. Contributions fall by just under half.
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 152 }, (_, i) => ({
          identityId: i === 0 ? second.id : first.id,
          connectionId,
          externalId: `issue-${i}`,
          type: 'issue',
          occurredAt: new Date(i < 101 ? '2026-10-06' : '2026-10-13'),
        })),
      );
    });
    const r = runtime(ws);
    const base = required((await r.connections(now, { counts: false }))[0]);
    r.connections = async () => [
      {
        ...base,
        health: { state: 'attention', reason: 'verify_failed' },
        lastEventAt: '2026-10-06T00:00:00.000Z',
      },
    ];
    const result = await getDigest(r, { sections: ['kpis'] }, now);
    expect(result.kpis?.active_members).toMatchObject({
      previous: 2,
      value: 1,
      quiet_source: { connection_id: base.id },
    });
    expect(result.kpis?.contributions).toEqual({ previous: 101, value: 51 });
  });

  it.each([
    // A 49.5% drop rounds to 50%, but Home and the digest warn from half.
    [51, 101, false],
    [50, 100, true],
  ] as const)('warns of a quiet source from %i against %i: %s', async (value, previous, warned) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const rows = (count: number, day: string) =>
        Array.from({ length: count }, (_, n) => ({
          identityId: person.id,
          connectionId: connection,
          externalId: `${day}-${n}`,
          type: 'issue',
          occurredAt: new Date(`${day}T12:00:00Z`),
        }));
      await tx
        .insert(schema.activityEvents)
        .values([...rows(value, '2026-10-13'), ...rows(previous, '2026-10-06')]);
    });
    const base = required((await runtime(ws).connections(now, { counts: false }))[0]);
    const r = runtime(ws);
    r.connections = async () => [
      {
        ...base,
        lastEventAt: '2026-10-06T12:00:00.000Z',
        health: { state: 'attention', reason: 'verify_failed' },
      },
    ];
    const kpi = required((await getDigest(r, { sections: ['kpis'] }, now)).kpis).contributions;
    expect(kpi).toMatchObject({ value, previous });
    expect(kpi.quiet_source !== undefined).toBe(warned);
  });

  it('does not blame a never-connected source or a zero-to-zero KPI', async () => {
    const f = await fixture();
    const base = required((await runtime(f.ws).connections(now, { counts: false }))[0]);
    const r = runtime(f.ws);
    const neverConnected = { ...base };
    delete neverConnected.lastEventAt;
    r.connections = async () => [
      { ...neverConnected, health: { state: 'attention', reason: 'verify_failed' } },
    ];
    const drop = await getDigest(r, { sections: ['kpis'] }, new Date('2026-10-26T00:00:00Z'));
    expect(drop.kpis?.active_members.quiet_source).toBeUndefined();
    r.connections = async () => [
      {
        ...base,
        lastEventAt: '2026-12-22T00:00:00.000Z',
        health: { state: 'attention', reason: 'verify_failed' },
      },
    ];
    const empty = await getDigest(r, { sections: ['kpis'] }, new Date('2027-01-04T00:00:00Z'));
    expect(empty.kpis?.active_members).toMatchObject({ value: 0, previous: 0 });
    expect(empty.kpis?.active_members.quiet_source).toBeUndefined();
  });

  it('isolates a real SQL failure to its queue item and skips unrelated reads for kpis', async () => {
    const ws = await seedWorkspace(t.system);
    const r = runtime(ws);
    const read = r.run;
    let calls = 0;
    r.run = (fn) =>
      ++calls === 2
        ? read((tx) =>
            tx.execute(sql`select 1/0`).then(() => {
              throw new Error('unreachable');
            }),
          )
        : read(fn);
    const result = await getDigest(r, { sections: ['needs_you'], format: 'text' }, now);
    expect(result.needs_you?.items[0]).toMatchObject({
      kind: 'review',
      open: false,
      error: { message: "Couldn't check. Try again." },
    });
    expect(result.needs_you?.items[1]).toMatchObject({ kind: 'newcomers', count: 0 });
    r.connections = async () => {
      throw new Error('source health unavailable');
    };
    expect((await getDigest(r, { sections: ['kpis'] }, now)).needs_you).toBeUndefined();
  });
  it.each(['vanilla', 'slack-export'] as const)(
    'uses effective %s verification for KPIs, newcomers and first replies',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const sourceKind = kind === 'slack-export' ? 'slack' : kind;
        const connection = await seedConnection(tx, sourceKind);
        await tx
          .update(schema.connections)
          .set({ config: { trustEmailConfirmed: false, connector: kind } })
          .where(eq(schema.connections.id, connection));
        const account = async (externalId: string) => {
          const [member] = await tx.insert(schema.members).values({}).returning();
          return required(
            (
              await tx
                .insert(schema.identities)
                .values({
                  connectionId: connection,
                  sourceKind,
                  externalId,
                  memberId: required(member).id,
                })
                .returning()
            )[0],
          );
        };
        const person = await account('person');
        const asker = await account('asker');
        const run = await seedIngestRun(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: person.id,
          field: 'email',
          value: 'person@staff.example',
          valueNorm: 'person@staff.example',
          verified: true,
          observedAt: new Date('2026-01-01'),
          ingestRunId: run,
        });
        if (kind === 'slack-export')
          await tx.insert(schema.observations).values({
            identityId: person.id,
            field: 'email',
            value: 'person@staff.example',
            valueNorm: 'person@staff.example',
            verified: false,
            observedAt: new Date('2026-10-01'),
            ingestRunId: run,
          });
        await setWorkspaceSettings(tx, { teamDomains: ['staff.example'] });
        await tx.insert(schema.activityEvents).values([
          {
            identityId: asker.id,
            connectionId: connection,
            externalId: 'question',
            type: 'message',
            threadRef: 'question',
            occurredAt: new Date('2026-10-12'),
          },
          {
            identityId: person.id,
            connectionId: connection,
            externalId: 'reply',
            type: 'message',
            threadRef: 'question',
            occurredAt: new Date('2026-10-12T01:00:00Z'),
          },
        ]);
      });
      const result = await getDigest(runtime(ws), {}, now);
      const newcomers = result.needs_you?.items.find((i) => i.kind === 'newcomers');
      expect(newcomers).toMatchObject({ count: 2 });
      expect(result.kpis?.new_members.value).toBe(2);
      expect(result.kpis?.active_members.value).toBe(2);
      expect(result.team_excluded).toBe(0);
      expect(result.kpis?.median_first_reply).toMatchObject({
        known_threads: 1,
        answered_threads: 0,
        seconds: null,
      });
    },
  );

  it.each(['2026-01-02', '2026-10-12', '2026-10-13'])(
    'dates known organisations by relationship evidence at %s through the real rebuild',
    async (at) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const old = await seedIdentity(tx, connection);
        const newcomer = await seedIdentity(tx, connection);
        await tx
          .update(schema.identities)
          .set({ firstSeen: new Date('2026-01-01') })
          .where(eq(schema.identities.id, old.id));
        const run = await seedIngestRun(tx, connection);
        for (const [person, date] of [
          [old, at],
          [newcomer, '2026-10-13'],
        ] as const) {
          await tx.insert(schema.observations).values({
            identityId: person.id,
            field: 'email',
            value: `${person.id}@newco.example`,
            valueNorm: `${person.id}@newco.example`,
            verified: true,
            observedAt: new Date(date),
            ingestRunId: run,
          });
        }
        await tx.insert(schema.activityEvents).values([
          {
            identityId: old.id,
            connectionId: connection,
            externalId: 'old',
            type: 'issue',
            occurredAt: new Date('2026-01-01'),
          },
          {
            identityId: newcomer.id,
            connectionId: connection,
            externalId: 'new',
            type: 'issue',
            occurredAt: new Date('2026-10-13'),
          },
        ]);
        await rebuildOrganisations(tx);
      });
      const result = await getDigest(runtime(ws), { sections: ['needs_you'] }, now);
      expect(result.needs_you?.items.find((i) => i.kind === 'newcomers')).toMatchObject({
        count: 1,
        at_known_organisations: at === '2026-01-02' ? 1 : 0,
        top_organisation: at === '2026-01-02' ? { key: 'domain:newco.example', count: 1 } : null,
      });
    },
  );

  it.each(['2026-01-02', '2026-10-13', null])(
    'requires dated GitHub membership evidence (%s), including through an alias',
    async (at) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ config: { org: 'example' } })
          .where(eq(schema.connections.id, connection));
        const old = await seedIdentity(tx, connection);
        const newcomer = await seedIdentity(tx, connection);
        await tx
          .update(schema.identities)
          .set({ firstSeen: new Date('2026-01-01') })
          .where(eq(schema.identities.id, old.id));
        const run = await seedIngestRun(tx, connection);
        if (at !== null)
          await tx.insert(schema.observations).values({
            identityId: old.id,
            field: 'github_org',
            value: 'example',
            valueNorm: 'example',
            verified: true,
            observedAt: new Date(at),
            ingestRunId: run,
          });
        await tx.insert(schema.observations).values({
          identityId: newcomer.id,
          field: 'email',
          value: 'new@example.org',
          valueNorm: 'new@example.org',
          verified: true,
          observedAt: new Date('2026-10-13'),
          ingestRunId: run,
        });
        await tx.insert(schema.activityEvents).values({
          identityId: newcomer.id,
          connectionId: connection,
          externalId: 'new',
          type: 'issue',
          occurredAt: new Date('2026-10-13'),
        });
        await rebuildOrganisations(tx);
        // Without membership evidence there is no GitHub organisation to alias.
        if (at !== null)
          await aliasOrganisation(tx, { canonical: 'domain:example.org', alias: 'github:example' });
      });
      const result = await getDigest(runtime(ws), { sections: ['needs_you'] }, now);
      expect(result.needs_you?.items.find((i) => i.kind === 'newcomers')).toMatchObject({
        count: 1,
        at_known_organisations: at === '2026-01-02' ? 1 : 0,
        top_organisation: at === '2026-01-02' ? { key: 'domain:example.org', count: 1 } : null,
      });
    },
  );

  async function boundedFixture(history = 0) {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const second = await seedConnection(tx);
      const slack = await seedConnection(tx, 'slack');
      const people = {} as Record<string, Awaited<ReturnType<typeof seedIdentity>>>;
      for (const name of ['new', 'previous', 'old', 'passive', 'merged', 'older', 'team', 'erased'])
        people[name] = await seedIdentity(tx, connection, { externalId: name });
      people.live = await seedIdentity(tx, second, { externalId: 'live' });
      const person = (name: string) => required(people[name]);
      const original = await seedIdentity(tx, connection, { externalId: 'twin' });
      const twin = await seedIdentity(tx, second, { externalId: 'twin' });
      // ocmgr_app cannot change an identity's source kind, so seed Slack accounts directly.
      const slackIdentity = async (externalId: string) => {
        const [member] = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows;
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: slack,
            externalId,
            sourceKind: 'slack',
            memberId: required(member).id,
          })
          .returning({ id: schema.identities.id, memberId: schema.identities.memberId });
        return { id: required(identity).id, memberId: required(required(identity).memberId) };
      };
      const bot = await slackIdentity('bot');
      const mixed = await slackIdentity('mixed');
      await tx.insert(schema.identities).values({
        connectionId: connection,
        externalId: 'mixed-human',
        sourceKind: 'github',
        memberId: mixed.memberId,
      });
      for (const externalId of ['bot', 'mixed'])
        await tx.insert(schema.nonPersonAccounts).values({
          connectionId: slack,
          externalId,
          evidence: 'bot',
          evidenceAt: new Date('2026-01-01'),
          classifiedAt: new Date('2026-01-01'),
        });
      await tagMember(tx, { memberId: person('team').memberId, tag: 'team' });
      const add = async (
        name: string,
        at: string,
        type = 'issue',
        threadRef: string | null = null,
      ) =>
        tx.insert(schema.activityEvents).values({
          connectionId: person(name).connectionId,
          identityId: person(name).id,
          externalId: `${name}-${at}-${type}`,
          type,
          occurredAt: new Date(at),
          threadRef,
        });
      await add('new', '2026-01-01', 'membership');
      await add('new', '2026-10-12', 'star', 'inside');
      await add('new', '2026-10-13', 'comment', 'old-thread');
      await add('previous', '2026-10-05', 'issue', 'previous');
      await add('previous', '2026-10-12', 'comment');
      await add('old', '2026-01-01', 'issue', 'old-thread');
      await add('old', '2026-10-06', 'comment');
      await add('old', '2026-10-14', 'comment');
      await add('older', '2026-01-02');
      await add('merged', '2026-10-06');
      await add('merged', '2026-10-14');
      await add('passive', '2026-10-06', 'membership');
      // Passive activity can supply last_event_at but cannot start a conversation.
      await add('passive', '2026-10-14', 'joined', 'passive-thread');
      await add('passive', '2026-10-20', 'membership');
      await add('team', '2026-01-01', 'issue', 'inside');
      // Opening a Discord thread on the post is not the first reply to it.
      await add('team', '2026-10-05T00:10:00Z', 'thread_created', 'previous');
      await add('team', '2026-10-05T01:00:00Z', 'comment', 'previous');
      await add('team', '2026-10-12T02:00:00Z', 'comment', 'inside');
      await add('team', '2026-10-19', 'comment', 'passive-thread');
      await add('team', '2026-11-01');
      await add('erased', '2026-01-01', 'issue', 'passive-thread');
      await add('erased', '2026-10-06');
      await add('erased', '2026-10-14');
      await add('erased', '2026-12-01');
      await add('live', '2026-10-12', 'issue', 'twin-thread');
      await tx.insert(schema.activityEvents).values([
        {
          connectionId: second,
          identityId: twin.id,
          externalId: 'twin-old',
          type: 'issue',
          occurredAt: new Date('2026-01-01'),
          threadRef: 'twin-thread',
        },
        // Same thread_ref on a different connection is a different thread.
        {
          connectionId: slack,
          identityId: mixed.id,
          externalId: 'mixed-new',
          type: 'message',
          occurredAt: new Date('2026-10-13'),
          threadRef: 'old-thread',
        },
        {
          connectionId: slack,
          identityId: bot.id,
          externalId: 'bot-new',
          type: 'message',
          occurredAt: new Date('2026-12-02'),
          threadRef: 'bot',
        },
        {
          connectionId: slack,
          identityId: bot.id,
          externalId: 'bot-old',
          type: 'message',
          occurredAt: new Date('2026-01-01'),
          threadRef: 'old-thread',
        },
      ]);
      await mergeMembers(tx, {
        memberId: person('merged').memberId,
        otherMemberId: person('older').memberId,
        reason: 'Older current account',
      });
      await mergeMembers(tx, {
        memberId: person('live').memberId,
        otherMemberId: twin.memberId,
        reason: 'Erased twin on a live holder',
      });
      if (history > 0) {
        // Give the planner real cardinality for the member index as well as activity.
        await tx.execute(sql`with seeded as (
          insert into members(status) select 'active' from generate_series(1, 1000) returning id
        ) insert into identities(connection_id, external_id, source_kind, member_id)
          select ${connection}::uuid, 'history-person-' || (row_number() over () - 1), 'github', id from seeded`);
        for (let start = 1; start <= history; start += 5000)
          await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at, thread_ref)
            select ${connection}::uuid, i.id, 'history-' || n, 'issue',
              '2025-01-01'::timestamptz + n * interval '1 second', 'history-thread-' || n
            from generate_series(${start}::int, ${Math.min(start + 4999, history)}::int) n
            join identities i on i.connection_id=${connection}::uuid
              and i.external_id='history-person-' || (n % 1000)`);
      }
      return { original, erased: person('erased') };
    });
    await redactMember(t.db, ws, { memberId: f.original.memberId, reason: 'Exclude twin history' });
    await redactMember(t.db, ws, {
      memberId: f.erased.memberId,
      reason: 'Exclude retained activity',
    });
    return ws;
  }

  it('uses erasures committed after the KPI SQL is prepared', async () => {
    const ws = await seedWorkspace(t.system);
    const { original, statement } = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx);
      const second = await seedConnection(tx);
      const original = await seedIdentity(tx, first, { externalId: 'shared' });
      const twin = await seedIdentity(tx, second, { externalId: 'shared' });
      const live = await seedIdentity(tx, second, { externalId: 'other' });
      await mergeMembers(tx, {
        memberId: live.memberId,
        otherMemberId: twin.memberId,
        reason: 'Two current accounts',
      });
      await tx.insert(schema.activityEvents).values([
        {
          connectionId: second,
          identityId: twin.id,
          externalId: 'old-twin',
          type: 'issue',
          occurredAt: new Date('2026-10-01'),
        },
        {
          connectionId: second,
          identityId: live.id,
          externalId: 'live',
          type: 'issue',
          occurredAt: new Date('2026-10-13'),
        },
        {
          connectionId: second,
          identityId: twin.id,
          externalId: 'new-twin',
          type: 'issue',
          occurredAt: new Date('2026-10-14'),
        },
      ]);
      return { original, statement: await digestKpiSql(tx, digestPeriods('week', now)) };
    });
    await redactMember(t.db, ws, { memberId: original.memberId, reason: 'Remove twin activity' });
    const { rows } = await t.db.tenant(ws, (tx) => tx.execute(statement));
    const current = rows.find((row) => row.period === 'current');
    expect(current).toMatchObject({ active: 1, newcomers: 1, contributions: 1 });
    expect(new Date(String(current?.last_event_at)).toISOString()).toBe('2026-10-13T00:00:00.000Z');
  });

  it('matches the lifetime oracle across periods, merges, passive events, bots and erasure', async () => {
    const ws = await boundedFixture();
    const periods = digestPeriods('week', now);
    const legacy = await runQuery(t.db, ws, {
      sql: LEGACY_KPI_SQL,
      params: { 1: periods.period.start, 2: periods.period.end, 3: periods.previous.start },
    });
    const actual = await t.db.tenant(ws, async (tx) => tx.execute(await digestKpiSql(tx, periods)));
    expect(
      actual.rows.map((row) => ({
        ...row,
        last_event_at: new Date(String(row.last_event_at)).toISOString(),
      })),
    ).toEqual(legacy.rows);
    const digest = await getDigest(runtime(ws), {}, now);
    expect(digest.kpis).toMatchObject({
      active_members: { value: 6, previous: 3 },
      new_members: { value: 3, previous: 1 },
      returning_members: { value: 3, previous: 2 },
      contributions: { value: 7, previous: 3 },
      median_first_reply: {
        seconds: null,
        previous_seconds: 3600,
        known_threads: 2,
        answered_threads: 0,
      },
      last_event_at: '2026-10-20T00:00:00.000Z',
    });
    expect(digest.needs_you?.items.find((i) => i.kind === 'newcomers')).toEqual({
      kind: 'newcomers',
      open: true,
      count: 3,
      at_known_organisations: 0,
      top_organisation: null,
    });
    const previous = await getDigest(
      runtime(ws),
      { sections: ['needs_you'] },
      new Date('2026-10-14'),
    );
    expect(previous.needs_you?.items.find((i) => i.kind === 'newcomers')).toMatchObject({
      count: 1,
    });
  });

  it('uses period scans, current-account probes, thread probes and an ordered latest seek', async () => {
    const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
    const ws = await boundedFixture(benchmark ? 100000 : 20000);
    await t.superuser.query('analyze');
    const statements: SQL[] = [];
    const r = runtime(ws);
    const dialect = new PgDialect();
    r.run = (read) =>
      t.db.tenant(ws, (tx) =>
        read(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== 'execute') return Reflect.get(target, key, receiver);
              return (query: SQL) => {
                const text = dialect.sqlToQuery(query).sql;
                if (
                  text.includes('earlier_relationships as materialized') ||
                  text.includes('reply_stats as')
                )
                  statements.push(query);
                return target.execute(query);
              };
            },
          }) as TenantTx,
        ),
      );
    const digest = await getDigest(r, {}, now);
    expect(digest.kpis?.new_members).toEqual({ value: 3, previous: 1 });
    expect(digest.needs_you?.items.find((i) => i.kind === 'newcomers')).toMatchObject({ count: 3 });
    expect(statements).toHaveLength(2);
    type Plan = DigestPlan & {
      'Node Type': string;
      'Relation Name'?: string;
      'Index Name'?: string;
      'Index Cond'?: string;
      'Shared Hit Blocks': number;
      'Shared Read Blocks': number;
      Plans?: Plan[];
    };
    const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
    await t.db.tenant(ws, async (tx) => {
      for (const statement of statements) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,verbose,format json) ${statement}`,
        );
        const plan = required(required(result.rows[0])['QUERY PLAN'][0]).Plan;
        const tree = nodes(plan);
        const scans = tree.filter((n) => n['Relation Name'] === 'activity_events');
        expect(scans.length).toBeGreaterThan(0);
        expect(scans.every((n) => n['Node Type'] !== 'Seq Scan')).toBe(true);
        expect(tree.some((n) => n['Index Name'] === 'identities_member_idx')).toBe(true);
        expect(
          tree.some(
            (n) =>
              n['Index Name'] === 'activity_events_identity_occurred_idx' &&
              n['Index Cond']?.includes('occurred_at <'),
          ),
        ).toBe(true);
        expect(
          tree.some(
            (n) =>
              n['Index Cond']?.includes('occurred_at >=') &&
              n['Index Cond']?.includes('occurred_at <'),
          ),
        ).toBe(true);
        if (dialect.sqlToQuery(statement).sql.includes('reply_stats as')) {
          expect(
            tree.some(
              (n) =>
                n['Index Name'] === 'activity_events_thread_idx' &&
                n['Index Cond']?.includes('occurred_at <'),
            ),
          ).toBe(true);
          const latest = lastEventLimits(plan);
          expect(latest).toHaveLength(1);
          expect(isOrderedLatestSeek(required(latest[0]))).toBe(true);
        }
        if (benchmark)
          expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(15000);
      }
    });
  });

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'bounds routing reads with substantial out-of-period sent and skipped history',
    async () => {
      const f = await fixture();
      await t.db.tenant(f.ws, async (tx) => {
        const person = await seedIdentity(tx, f.connection);
        // Seed in batches so the setup also respects the tenant statement timeout.
        for (let start = 1; start <= 50_000; start += 5_000)
          await tx.execute(sql`with events as (
        insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        select ${f.connection}::uuid, ${person.id}::uuid, 'history-' || n, 'issue', '2026-09-01'::timestamptz
        from generate_series(${start}::int, ${start + 4_999}::int) n returning id
      ) insert into deliveries(rule_id, activity_id, status, posted_at, created_at)
      select r.id, e.id, case when row_number() over () % 2 = 0 then 'sent' else 'skipped' end::delivery_status,
        '2026-09-01'::timestamptz, '2026-09-01'::timestamptz
      from events e cross join routing_rules r`);
        // Archived rules' historical deliveries still count; enabled count is independent.
        await tx.update(schema.routingRules).set({ enabled: false, deletedAt: new Date() });
      });
      await t.superuser.query('analyze');
      const statements: SQL[] = [];
      const r = runtime(f.ws);
      const dialect = new PgDialect();
      r.run = (read) =>
        t.db.tenant(f.ws, (tx) =>
          read(
            new Proxy(tx, {
              get(target, key, receiver) {
                if (key !== 'execute') return Reflect.get(target, key, receiver);
                return (query: SQL) => {
                  if (dialect.sqlToQuery(query).sql.includes('as delivered'))
                    statements.push(query);
                  return target.execute(query);
                };
              },
            }) as TenantTx,
          ),
        );
      const result = await getDigest(r, { sections: ['needs_you'] }, now);
      expect(result.needs_you?.items.find((i) => i.kind === 'routing')).toMatchObject({
        delivered: 1,
        skipped: 1,
        enabled_rules: 0,
      });
      expect(statements).toHaveLength(1);
      type Plan = {
        'Relation Name'?: string;
        'Node Type': string;
        'Index Cond'?: string;
        'Shared Hit Blocks': number;
        'Shared Read Blocks': number;
        Plans?: Plan[];
      };
      const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
      await t.db.tenant(f.ws, async (tx) => {
        const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${required(statements[0])}`,
        );
        const plan = required(required(explained.rows[0])['QUERY PLAN'][0]).Plan;
        const tree = nodes(plan);
        expect(
          tree
            .filter((n) => n['Relation Name'] === 'deliveries')
            .every((n) => n['Node Type'] !== 'Seq Scan'),
        ).toBe(true);
        expect(tree.some((n) => n['Index Cond']?.includes('posted_at'))).toBe(true);
        expect(tree.some((n) => n['Index Cond']?.includes('created_at'))).toBe(true);
        expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(200);
      });
    },
  );
});
