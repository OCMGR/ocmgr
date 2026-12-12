import { maskEmailsIn, PRESENCE_COHORTS, parseSegmentFilter, SegmentCondition } from '@ocmgr/core';
import { type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { notErasureTombstoneSql } from './erasedGuard.js';
import { PresenceSourceOutput, PresenceWindowInput, presenceRead } from './presence.js';
import { segmentPredicate } from './segment-filter.js';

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
async function windowSummary(
  tx: TenantTx,
  raw: z.input<typeof PresenceWindowInput>,
  withoutNonPersons = false,
) {
  const read = await presenceRead(tx, raw, withoutNonPersons);
  const row = await withPlanRecovery(
    tx,
    read.recovery && 'joins',
    async () =>
      (
        await tx.execute<{
          people: number;
          quiet: number;
          average: number | null;
        }>(sql`${read.matching}
    select count(distinct member_id)::int people,
      count(distinct member_id) filter(where contributions=0)::int quiet,
      (select avg(n)::float8 from (select count(distinct member_id) n from summarized group by day) d) average
    from summarized`)
      ).rows[0],
  );
  const people = row?.people ?? 0;
  // The public average is an integer; stickiness is that average divided by people.
  return {
    read,
    people,
    quiet: row?.quiet ?? 0,
    average: row?.average ?? null,
    stickiness: people && row?.average != null ? Math.round(row.average) / people : null,
  };
}
export async function getPresenceSummary(tx: TenantTx, raw: z.input<typeof PresenceWindowInput>) {
  const input = PresenceWindowInput.parse(raw);
  const current = await windowSummary(tx, input);
  const { from, to, sources } = current.read;
  const length = Date.parse(to) - Date.parse(from) + 86400000;
  const previous = await windowSummary(tx, {
    ...input,
    from: new Date(Date.parse(from) - length).toISOString().slice(0, 10),
    to: new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10),
  });
  const teamExcluded = input.includeTeam
    ? 0
    : (await windowSummary(tx, { ...input, from, to, includeTeam: true }, true)).people -
      current.people;
  const cohorts: Record<string, z.infer<typeof Cohort>> = {};
  for (const [key, base] of Object.entries(PRESENCE_COHORTS)) {
    const filter = Cohort.shape.filter.parse({
      all: input.includeTeam ? base.all.filter((c) => c.field !== 'contact.is_team') : base.all,
    });
    const predicate = await segmentPredicate(tx, { filter: parseSegmentFilter(filter) });
    // Correlate both workspace and member to bound the composite identity probe,
    // then enumerate those identities before reading their days.
    // The OFFSET fence keeps stale tenant estimates from reversing this join
    // into a full tenant presence scan for every member before the sample LIMIT.
    const rows = (
      await tx.execute<{ count: number; sample: z.infer<typeof Cohort>['sample'] }>(sql`
      with selected as materialized (select m.id,m.workspace_id from members m where ${predicate} and ${notErasureTombstoneSql(sql`m.id`)}),
      ranked as (
        select s.id,v.days,v.last_day from selected s
        cross join lateral (
          select count(distinct pd.day) filter(where pd.day between (now() at time zone 'UTC')::date-29
            and (now() at time zone 'UTC')::date)::int days,max(pd.day) last_day
          from identities i cross join lateral (
            select pd.day from presence_days pd
            where pd.workspace_id=i.workspace_id and pd.identity_id=i.id
              and pd.redacted_at is null offset 0
          ) pd
          where i.workspace_id=s.workspace_id and i.member_id=s.id
        ) v order by ${key === 'notObservedLately' ? sql`v.last_day` : sql`v.days`} desc,s.id desc limit 5
      ) select (select count(*)::int from selected) count,
        coalesce((select jsonb_agg(jsonb_build_object('memberId',r.id,'name',p.attrs->>'name',
          'visitedDays30d',r.days,'lastVisited',r.last_day) order by ${key === 'notObservedLately' ? sql`r.last_day` : sql`r.days`} desc,r.id desc)
          from ranked r left join lateral (select attrs from member_profiles p
            where p.workspace_id=${tx.workspaceId}::uuid and p.member_id=r.id offset 0) p on true),'[]'::jsonb) sample
    `)
    ).rows[0];
    cohorts[key] = {
      count: rows?.count ?? 0,
      filter,
      sample: (rows?.sample ?? []).map((person) => ({
        ...person,
        name: person.name === null ? null : maskEmailsIn(person.name),
      })),
    };
  }
  return PresenceSummaryOutput.parse({
    from,
    to,
    sources,
    people: current.people,
    averageDay: current.average === null ? null : Math.round(current.average),
    stickiness: current.stickiness,
    stickinessPrevious: previous.stickiness,
    visitedWithoutContributing: current.quiet,
    teamExcluded,
    cohorts,
  });
}
