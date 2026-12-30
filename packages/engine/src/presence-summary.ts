import {
  maskEmailsIn,
  PRESENCE_COHORT_LOOKBACK_DAYS,
  PRESENCE_COHORTS,
  parseSegmentFilter,
  SegmentCondition,
} from '@ocmgr/core';
import { type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { notErasureTombstoneSql } from './erasedGuard.js';
import {
  PresenceSourceOutput,
  PresenceWindowInput,
  presenceContext,
  presenceLookback,
} from './presence.js';
import { segmentPredicate } from './segment-filter.js';
import { isTeamMemberSetSql, nonPersonMemberIdsSql } from './team-state.js';

const Cohort = z.strictObject({
  count: z.number().int().nonnegative(),
  // Cohorts return a flat conjunction of the shared segment condition schema.
  filter: z.strictObject({ all: z.array(SegmentCondition).min(1) }),
  sample: z
    .array(
      z.strictObject({
        memberId: z.uuid(),
        name: z.string().nullable(),
        visitedDays30d: z.number().int().nonnegative(),
        lastVisited: z.iso.date().nullable(),
      }),
    )
    .max(5),
});
export const PresenceSummaryOutput = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  people: z.number().int().nonnegative(),
  averageDay: z.number().int().nonnegative().nullable(),
  stickiness: z.number().min(0).max(1).nullable(),
  stickinessPrevious: z.number().min(0).max(1).nullable(),
  visitedWithoutContributing: z.number().int().nonnegative(),
  teamExcluded: z.number().int().nonnegative(),
  sources: z.array(PresenceSourceOutput),
  cohorts: z.strictObject({ regulars: Cohort, lurkers: Cohort, notObservedLately: Cohort }),
});
export async function getPresenceSummary(tx: TenantTx, raw: z.input<typeof PresenceWindowInput>) {
  const input = PresenceWindowInput.parse(raw);
  const {
    from,
    to,
    sources,
    settings,
    recovery,
    contributionWindow,
    activityGuard,
    presenceWindow,
  } = await presenceContext(tx, input);
  const length = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  const start = presenceLookback(from, length);
  // Both windows share the same source and population. Only the current
  // window needs contributions, and a quiet visit on ANY source qualifies.
  // Keep staff for the excluded count, omitting classified bots from both.
  const windows = await withPlanRecovery(tx, recovery && 'joins', () =>
    tx.execute<{
      recent: boolean;
      people: number;
      quiet: number;
      average: number | null;
      staff: number;
    }>(sql`
      with visits as materialized (
        select d.day,d.day>=${from}::date recent,d.connection_id,i.member_id,
          ${input.includeTeam ? sql`false` : isTeamMemberSetSql(settings)} staff
        from presence_days d join identities i on i.id=d.identity_id
        join members m on m.id=i.member_id
        where ${presenceWindow(start)} and m.status='active'
          ${input.includeTeam ? sql`` : sql`and i.member_id not in (${nonPersonMemberIdsSql(settings)})`}
      ), contributors as (
        select distinct ai.member_id,a.connection_id
        from activity_events a join identities ai on ai.id=a.identity_id
        where ${contributionWindow}
          ${activityGuard ? sql`and ${activityGuard}` : sql``}
          and exists (select 1 from visits where recent and not staff)
      ), daily as (
        select recent,day,count(distinct member_id) n from visits
        where not staff group by recent,day
      )
      select v.recent,count(distinct v.member_id) filter(where not v.staff)::int people,
        count(distinct v.member_id) filter(where v.staff)::int staff,
        count(distinct v.member_id) filter(where v.recent and not v.staff and c.member_id is null)::int quiet,
        (select avg(n)::float8 from daily where daily.recent=v.recent) average
      from visits v left join contributors c on v.recent and c.member_id=v.member_id and c.connection_id=v.connection_id
      group by v.recent
    `),
  );
  const current = windows.rows.find((r) => r.recent);
  const previous = windows.rows.find((r) => !r.recent);
  // Only averageDay is rounded for display. Both ratios use the observed-day mean.
  const stickiness = (row: typeof current) =>
    row?.people && row.average != null ? row.average / row.people : null;
  const cohorts: Record<string, z.infer<typeof Cohort>> = {};
  const flags: SQL[] = [];
  const samples: SQL[] = [];
  for (const [key, base] of Object.entries(PRESENCE_COHORTS)) {
    const filter = Cohort.shape.filter.parse({
      all: input.includeTeam ? base.all.filter((c) => c.field !== 'contact.is_team') : base.all,
    });
    cohorts[key] = { count: 0, filter, sample: [] };
    const predicate = await segmentPredicate(
      tx,
      { filter: parseSegmentFilter(filter) },
      {
        settings,
        recovery,
        lastVisited: sql`v.last_day::timestamp at time zone 'UTC'`,
        visitedDays30d: sql`v.days`,
      },
    );
    const flag = sql.identifier(key);
    flags.push(sql`${predicate} as ${flag}`);
    const order = key === 'notObservedLately' ? sql`last_day` : sql`days`;
    samples.push(sql`(select ${key}::text cohort, id, days, last_day, count(*) over()::int total
      from classified where ${flag} order by ${order} desc,id desc limit 5)`);
  }
  // Cohorts are workspace-wide, independent of the chart's dates and source.
  // All require an observed day. Aggregate once across linked accounts, then
  // fetch profiles only for the top five in each cohort.
  const ranked = await withPlanRecovery(tx, recovery && 'joins', () =>
    tx.execute<{
      cohort: string;
      total: number;
      id: string;
      days: number;
      last_day: string;
      name: string | null;
    }>(sql`
      with member_visits as (
        select i.member_id, max(d.day) last_day,
          count(distinct d.day) filter(where d.day between (now() at time zone 'UTC')::date-29
            and (now() at time zone 'UTC')::date)::int days
        from presence_days d join identities i on i.id=d.identity_id
        -- Older days can qualify for neither the 30-day counts nor the
        -- last-visit filter. Keep future observations for max(day).
        where d.redacted_at is null and d.day >= least(
          (now() at time zone 'UTC')::date-29,
          ((statement_timestamp() - make_interval(days => ${PRESENCE_COHORT_LOOKBACK_DAYS}::int)) at time zone 'UTC')::date
        )
        group by i.member_id
      ), classified as materialized (
        select m.id,v.days,v.last_day,${sql.join(flags, sql`, `)}
        from member_visits v join members m on m.id=v.member_id
        where ${notErasureTombstoneSql(sql`m.id`)}
      ), ranked as (${sql.join(samples, sql` union all `)})
      select r.*,p.attrs->>'name' name from ranked r
      left join lateral (select attrs from member_profiles p
        where p.workspace_id=${tx.workspaceId}::uuid and p.member_id=r.id offset 0) p on true
      order by r.cohort,case when r.cohort='notObservedLately' then r.last_day end desc,
        case when r.cohort<>'notObservedLately' then r.days end desc,r.id desc
    `),
  );
  for (const row of ranked.rows) {
    const cohort = cohorts[row.cohort];
    if (!cohort) throw new Error('Unexpected presence cohort');
    cohort.count = row.total;
    cohort.sample.push({
      memberId: row.id,
      name: row.name === null ? null : maskEmailsIn(row.name),
      visitedDays30d: row.days,
      lastVisited: row.last_day,
    });
  }
  return PresenceSummaryOutput.parse({
    from,
    to,
    sources,
    people: current?.people ?? 0,
    averageDay: current?.average == null ? null : Math.round(current.average),
    stickiness: stickiness(current),
    stickinessPrevious: stickiness(previous),
    visitedWithoutContributing: current?.quiet ?? 0,
    teamExcluded: current?.staff ?? 0,
    cohorts,
  });
}
