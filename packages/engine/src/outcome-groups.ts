import { OUTCOME_MILESTONES, type OutcomeMilestone } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { instantKey } from './instant.js';
import { resolveMemberIds } from './member-resolution.js';
import { difference, interval, wilson } from './outcome-trend.js';

// "Compare groups": each person who qualifies is put in one group at random and
// that group's workflow, if it has one, is started for them. One group alone is
// not a test. It starts its workflow for everyone who qualifies.
export const outcomeGroups = z
  .array(
    z.strictObject({
      workflow: z
        .string()
        .regex(/^cr_/)
        .max(160)
        .optional()
        .describe('A destination ID from `starts` in list_outcomes. Leave out for no action.'),
    }),
  )
  .min(1)
  .max(4);

/**
 * Who an entry `c` is about. An activity follows its account through a split.
 * For member-only entries resolveMemberIds follows merge chains and recovers
 * stale anchors from history.
 */
export const entryMember = sql`case when c.activity_id is null then c.member_id else
  (select i.member_id from activity_events a join identities i on i.id = a.identity_id
    where a.id = c.activity_id) end`;

/** Entry id to who holds its account now, after merges and splits. */
export async function entryHolders(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
  const { rows } = await tx.execute<{ id: string; member: string | null }>(
    sql`select c.id,${entryMember} member from outcome_cases c
      where c.member_id is not null and c.id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`,
  );
  const members = await resolveMemberIds(
    tx,
    rows.flatMap((r) => r.member ?? []),
    'omit',
  );
  return new Map(
    rows.flatMap((r) => {
      const member = r.member && members.get(r.member);
      return member ? [[r.id, member] as const] : [];
    }),
  );
}
type Plan = { groups?: z.infer<typeof outcomeGroups> | undefined; people?: number | undefined };
export const isTest = (d: Plan) => (d.groups?.length ?? 0) > 1;

export const outcomeStart = z.object({ id: z.string(), name: z.string(), provider: z.string() });
export type OutcomeStart = z.infer<typeof outcomeStart>;
/** Workflows Datum can start itself, by the name their owner gave them. */
export async function outcomeStarts(tx: TenantTx, enabled = true) {
  const { rows } = await tx.execute<
    OutcomeStart & { topics: string[]; filters: Record<string, Record<string, string>> }
  >(sql`select r.id,r.provider,r.topics,r.filters,coalesce(r.provider_config->>'workflow',
      (select plan->>'name' from workflow_definitions f where f.subscription_id=r.id order by revision desc limit 1),
      'Claude routine'||case when count(*) over(partition by r.provider)>1 then ' '||right(split_part(r.url,'/',7),6) else '' end) as name
    from routine_destinations r where ${enabled ? sql`r.disabled_at is null and r.archived_at is null` : sql`true`}
    order by name,r.id`);
  return rows;
}

/**
 * Workflows of this test that their own events would also start, for every
 * group. Read conservatively: a filter on tags or segments may still match.
 */
export function outcomeClashes(
  d: Plan & {
    start: string;
    startMilestone?: OutcomeMilestone | undefined;
    startActivity?: string | undefined;
    startSource?: string | undefined;
    startSegment?: string | undefined;
  },
  starts: Awaited<ReturnType<typeof outcomeStarts>>,
) {
  const topic = d.start === 'segment' ? 'segment.member_entered' : 'activity.created';
  const differs = (filter: string | undefined, value: string | undefined) =>
    filter !== undefined && value !== undefined && filter !== value;
  return starts
    .filter((s) => {
      const f = s.filters[topic] ?? {};
      if (
        !d.groups?.some((g) => g.workflow === s.id) ||
        !(s.topics.includes('*') || s.topics.includes(topic))
      )
        return false;
      if (d.start === 'segment') return !differs(f.segment_id, d.startSegment);
      if (d.start === 'milestone' && d.startMilestone) {
        // Tightknit activity.created events carry the generic identity source.
        const source = d.startSource === 'tightknit' ? 'generic' : d.startSource;
        return (
          !differs(f.source, source) &&
          (!f.activity_type || OUTCOME_MILESTONES[d.startMilestone].includes(f.activity_type))
        );
      }
      return !differs(f.source, d.startSource) && !differs(f.activity_type, d.startActivity);
    })
    .map((s) => ({ workflow: s.id, topic }));
}

// Two-sided 95% confidence, shared between every pair of groups (Bonferroni).
const critical = [0, 0, 1.959964, 2.39398, 2.638257];
const zFor = (groups: number) => critical[groups] ?? 1.959964;
const power80 = 0.841621;
/** Baseline and change are proportions. Returns the total across groups for 80% power. */
export function peopleNeeded(observed: number | null, change: number, groups: number) {
  // Both variance terms are largest when the two rates straddle 50% equally.
  // Also use this bound if neither direction fits the observed rate.
  const baseline =
    observed === null || (observed + change > 1 && observed < change) ? (1 - change) / 2 : observed;
  const other = baseline + change <= 1 ? baseline + change : baseline - change;
  const mean = (baseline + other) / 2;
  const spread = (p: number) => p * (1 - p);
  const each =
    (zFor(groups) * Math.sqrt(2 * spread(mean)) +
      power80 * Math.sqrt(spread(baseline) + spread(other))) **
      2 /
    change ** 2;
  // A handful of people cannot support the interval, however large the change.
  return Math.max(10, Math.ceil(each - 1e-6)) * groups;
}
export const outcomeForecast = z.object({
  baseline: z
    .number()
    .nullable()
    .describe('Share of recent people who reached the goal. Null without enough history.'),
  monthly: z.number().describe('People who qualify in 30 days.'),
  sizes: z.array(
    z.object({
      change: z.number().describe('Smallest change to look for, in percentage points.'),
      people: z.number().describe('People to measure across every group. Save this as `people`.'),
      joinDays: z.number().nullable(),
      days: z.number().nullable().describe('Days until an answer, or null when nobody qualifies.'),
    }),
  ),
  clashes: z
    .array(z.object({ workflow: z.string(), topic: z.string() }))
    .describe('Workflows whose own events would start them for every group.'),
});
export function forecastGroups(
  q: { eligible: number; measured: number; met: number; days: number },
  groups: number,
  hours: number,
  requestedChange?: number,
): Omit<z.infer<typeof outcomeForecast>, 'clashes'> {
  const baseline = q.measured >= 10 ? q.met / q.measured : null;
  const changes = new Set([5, 10, 15, 20, 25, 30, 40]);
  if (requestedChange !== undefined) changes.add(requestedChange);
  return {
    baseline,
    monthly: Math.round((q.eligible * 30) / q.days),
    sizes: [...changes]
      .sort((a, b) => a - b)
      .map((change) => {
        const people = peopleNeeded(baseline, change / 100, groups);
        const joinDays = q.eligible ? Math.ceil((people * q.days) / q.eligible) : null;
        return {
          change,
          people,
          joinDays,
          days: joinDays === null ? null : joinDays + Math.ceil(hours / 24),
        };
      }),
  };
}

const group = z.object({
  workflow: z.string().nullable(),
  name: z.string().nullable(),
  joined: z.number(),
  finished: z.number(),
  met: z.number(),
  waiting: z.number(),
  reached: z.number().describe('People whose workflow run was delivered.'),
  failed: z.number(),
  rate: z.number().nullable(),
  likely: interval.nullable(),
  difference: interval
    .extend({ estimate: z.number(), clear: z.boolean() })
    .nullable()
    .describe('Against the first group. `clear` stays false until the test is done.'),
});
export const outcomeTest = z.object({
  status: z.enum(['collecting', 'winner', 'no_difference']),
  winner: z.number().nullable().describe('Position in `groups`, once a group beats every other.'),
  people: z.number(),
  joined: z.number(),
  finished: z.number().describe('People the verdict reads: the first `people` to finish.'),
  measured: z.number().describe('Everyone who has finished, even after the verdict.'),
  waiting: z.number(),
  leftOut: z.object({ already: z.number(), merged: z.number(), unmeasured: z.number() }),
  started: z.string().nullable(),
  ended: z.string().nullable().describe('When the last person in the verdict finished.'),
  expected: z.string().nullable().describe('When the answer is likely, at the current pace.'),
  groups: z.array(group),
});
type Row = {
  plan: string;
  verdict: { groups: { met: number; measured: number }[]; ended: string } | null;
  group: number | null;
  joined: number;
  finished: number;
  measured: number;
  met: number;
  waiting: number;
  already: number;
  merged: number;
  unmeasured: number;
  reached: number;
  failed: number;
  started: string | null;
  last: string | null;
  ended: string | null;
};

const early = sql`state='pending' or state='incomplete' and next_check<=deadline+interval '1 day'`;
/**
 * Every entry of a test as `counted`, in one bucket: finished, waiting or
 * left_out. Two kinds need care.
 *
 * - `merged`: accounts merged after they joined. Someone who was in two groups
 *   saw both, and an entry left on the old profile can no longer be measured.
 * - A success counts at its deadline and a miss up to a day later. Results from
 *   that last stretch wait, as they do in the trend, so no group looks better early.
 */
export const testEntries = (scope: ReturnType<typeof sql>) => sql`entries as materialized (
    select c.* from outcome_cases c where c.member_id is not null and ${scope}
  ), holders as not materialized (
    select m.id,coalesce(i.member_id,m.merged_into) merged_into from members m
    left join identities i on m.status='tombstone' and i.id=m.anchor_identity_id
  ), chain as (
    select m.id as member,m.id,m.merged_into from holders m where m.id in (select member_id from entries)
    -- UNION stops a cycle without limiting the depth of a merge.
    union select h.member,m.id,m.merged_into from chain h join holders m on m.id=h.merged_into
  ), held as materialized (
    select e.*,e.group_index is not null and (h.id is distinct from e.member_id
      or min(e.group_index) over w<>max(e.group_index) over w) merged
    from entries e left join chain h on h.member=e.member_id and h.merged_into is null
    window w as (partition by e.plan_id,h.id)
  ), settled as (
    select plan_id,min(deadline) held from held
    where not merged and group_index is not null and deadline<=now() and (${early}) group by 1
  ), counted as (
    select h.*,case when merged or state='excluded' then 'left_out'
      when ${early} then 'waiting'
      when state='incomplete' then 'left_out'
      when h.deadline>=s.held then 'waiting' else 'finished' end bucket
    from held h left join settled s using(plan_id)
  )`;

// Keep the report's three fractional digits. A deadline can fall in year
// 10000, which Date cannot read in PostgreSQL's spelling.
export const outcomeMilliseconds = (at: SQL) =>
  sql<string | null>`regexp_replace(${instantKey(at)}, '[0-9]{3}Z$', 'Z')`;

/**
 * Results of each test, over its whole life. The verdict reads the first
 * `people` who finished and nothing after them, so it is looked at once and
 * later arrivals cannot change it.
 */
export async function outcomeTests(
  tx: TenantTx,
  tests: { id: string; revision: number; definition: Plan & { hours: number } }[],
  names: Map<string, string>,
) {
  const out = new Map<string, z.infer<typeof outcomeTest>>();
  if (!tests.length) return out;
  const asked = JSON.stringify(
    tests.map((t) => ({ id: t.id, revision: t.revision, people: t.definition.people ?? 0 })),
  );
  const { rows } = await tx.execute<Row>(sql`with recursive asked as (
    select * from jsonb_to_recordset(${asked}::jsonb) q(id uuid,revision int,people int)
  ), ${testEntries(sql`c.workspace_id=${tx.workspaceId} and (c.plan_id,c.revision) in (select id,revision from asked)`)}, ranked as (
    -- Rank the finished sample first, then the outstanding deadlines needed to fill it.
    select *,row_number() over(partition by plan_id order by
      case bucket when 'finished' then 0 when 'waiting' then 1 else 2 end,
      case when bucket='waiting' then deadline else started_at end,id) pos from counted
  )
  select q.id as plan,group_index as "group",
    (select verdicts->q.revision::text from outcome_plans where id=q.id) verdict,
    count(*) filter(where group_index is not null and not merged)::int joined,
    count(*) filter(where bucket='finished' and pos<=q.people)::int finished,
    count(*) filter(where bucket='finished' and pos<=q.people and state='met')::int met,
    count(*) filter(where bucket='finished')::int measured,
    count(*) filter(where bucket='waiting')::int waiting,
    count(*) filter(where state='excluded')::int already,
    count(*) filter(where merged)::int merged,
    count(*) filter(where not merged and state='incomplete' and bucket='left_out')::int unmeasured,
    count(*) filter(where not merged and workflow_state='success')::int reached,
    count(*) filter(where not merged and workflow_state in ('failed','skipped'))::int failed,
    ${outcomeMilliseconds(sql`min(started_at) filter(where group_index is not null)`)} started,
    -- A miss past its deadline still waits for its recheck, so the answer does too.
    ${outcomeMilliseconds(sql`max(case when state='incomplete' then next_check else deadline end) filter(where bucket='waiting' and pos<=q.people)`)} as last,
    ${outcomeMilliseconds(sql`max(deadline) filter(where bucket='finished' and pos<=q.people)`)} ended
  from asked q left join ranked r on q.id=r.plan_id group by 1,2,q.revision`);
  for (const t of tests) {
    const mine = rows.filter((r) => r.plan === t.id);
    const sum = (key: 'joined' | 'measured' | 'waiting' | 'already' | 'merged' | 'unmeasured') =>
      mine.reduce((n, r) => n + r[key], 0);
    const groups = t.definition.groups ?? [];
    const people = t.definition.people ?? 0;
    const z = zFor(groups.length);
    const verdict = mine[0]?.verdict;
    const samples =
      verdict?.groups ??
      groups.map((_, i) => {
        const r = mine.find((row) => row.group === i);
        return { met: r?.met ?? 0, measured: r?.finished ?? 0 };
      });
    const finished = samples.reduce((n, s) => n + s.measured, 0);
    const done = people > 0 && finished >= people;
    const beats = (a: number, b: number) => {
      const [x, y] = [samples[a], samples[b]];
      return !!x && !!y && (difference(x, y, z)?.lower ?? 0) > 0;
    };
    const winner = done
      ? groups.findIndex((_, i) => groups.every((_, j) => i === j || beats(i, j)))
      : -1;
    const started = mine.map((r) => r.started).sort()[0] ?? null;
    out.set(t.id, {
      status: !done ? 'collecting' : winner < 0 ? 'no_difference' : 'winner',
      winner: winner < 0 ? null : winner,
      people,
      joined: sum('joined'),
      finished,
      measured: sum('measured'),
      waiting: sum('waiting'),
      leftOut: { already: sum('already'), merged: sum('merged'), unmeasured: sum('unmeasured') },
      started,
      ended:
        verdict?.ended ??
        (done
          ? (mine
              .map((r) => r.ended ?? '')
              .sort()
              .at(-1) ?? null)
          : null),
      expected: done
        ? null
        : expectedAt({
            missing: people - finished - sum('waiting'),
            joined: sum('joined'),
            started,
            hours: t.definition.hours,
            last:
              mine
                .map((r) => r.last ?? '')
                .sort()
                .at(-1) || null,
          }),
      groups: groups.map((g, i) => {
        const r = mine.find((row) => row.group === i);
        const s = samples[i] ?? { met: 0, measured: 0 };
        const base = samples[0];
        const diff = i && base ? difference(s, base, z) : null;
        return {
          workflow: g.workflow ?? null,
          name: g.workflow ? (names.get(g.workflow) ?? null) : null,
          joined: r?.joined ?? 0,
          finished: s.measured,
          met: s.met,
          waiting: r?.waiting ?? 0,
          reached: r?.reached ?? 0,
          failed: r?.failed ?? 0,
          rate: s.measured ? s.met / s.measured : null,
          likely: s.measured ? wilson(s) : null,
          difference: diff && { ...diff, clear: done && (diff.lower > 0 || diff.upper < 0) },
        };
      }),
    });
  }
  return out;
}

function expectedAt(q: {
  missing: number;
  joined: number;
  started: string | null;
  hours: number;
  last: string | null;
}) {
  if (q.missing <= 0) return q.last;
  // Too few people to judge the pace.
  if (!q.started || q.joined < 5) return null;
  const now = Date.now();
  const elapsed = Math.max(86400_000, now - Date.parse(q.started));
  const left = (q.missing * elapsed) / q.joined;
  const at = now + left + q.hours * 3600_000;
  // Beyond five years the pace says "not in practice".
  return left > 5 * 365 * 86400_000 ? null : new Date(at).toISOString();
}
