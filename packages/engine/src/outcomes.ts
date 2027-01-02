import { outcomeMilestone } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { allPieceMappings, isSinkOnlyPiece } from '@ocmgr/pieces-host';
import { lockWorkspace } from '@ocmgr/vault';
import { and, desc, eq, getTableColumns, inArray, isNotNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { initiatedByMemberSql, QUESTION_EVENT_TYPES } from './activity-types.js';
import { carrierConnectionSql, provenanceConnectionSql } from './carriers.js';
import { memberNotErasedSql, notErasedIdentitySql } from './erasedGuard.js';
import { instantKey } from './instant.js';

import { memberAliasIds, resolveMemberIds } from './member-resolution.js';
import { conflict, operationKey, pageInput, unavailable } from './operations-access.js';
import {
  entryHolders,
  forecastGroups,
  isTest,
  outcomeClashes,
  outcomeForecast,
  outcomeGroups,
  outcomeMilliseconds,
  outcomeStart,
  outcomeStarts,
  outcomeTest,
  outcomeTests,
  testEntries,
} from './outcome-groups.js';
import {
  journeyOptions,
  milestoneOptions,
  milestoneProviderSql,
  milestoneSql,
  tightknitMilestones,
} from './outcome-milestones.js';
import { buildTrend, outcomeTrend } from './outcome-trend.js';
import { firstContributionSql } from './query.js';
import { FULL_READ, piecePollFailedSql } from './runs.js';
import { carriedSql } from './segment-carried.js';
import { deterministicId } from './sinks/shared.js';
import { getWorkspaceSettings, isOutsideCommunitySql, isTeamMemberSql } from './team-state.js';
import { conversationTypeSql, threadReplyContributionSql } from './thread-activity.js';
import { threadScope } from './thread-scope.js';

const plans = schema.outcomePlans,
  cases = schema.outcomeCases;
const key = z.string().trim().min(1).max(160);
const state = z.enum(['draft', 'active', 'paused', 'archived']);
export const outcomeDefinition = z
  .strictObject({
    start: z.enum(['first', 'activity', 'milestone', 'segment', 'question', 'workflow']),
    startSegment: z.uuid().optional(),
    startActivity: key.optional(),
    startMilestone: outcomeMilestone.optional(),
    startJourney: key.optional(),
    startStep: key.optional(),
    startSource: key.optional(),
    rule: z.uuid().optional(),
    workflow: key.optional(),
    goal: z.enum(['contribution', 'activity', 'milestone', 'segment', 'reply', 'team_reply']),
    goalActivity: key.optional(),
    goalMilestone: outcomeMilestone.optional(),
    goalJourney: key.optional(),
    goalStep: key.optional(),
    goalSegment: z.uuid().optional(),
    source: key.optional(),
    manual: z.boolean().default(false),
    hours: z.int().min(1).max(8760),
    audience: z
      .array(
        z.strictObject({
          type: z.enum(['segment', 'tag']),
          id: z.uuid(),
          exclude: z.boolean().default(false),
        }),
      )
      .max(20)
      .default([]),
    match: z.enum(['all', 'any']).default('all'),
    follow: key.optional(),
    action: z.enum(['welcome', 'invitation', 'thanks', 'resource', 'contact']).default('welcome'),
    once: z.boolean().default(true),
    groups: outcomeGroups
      .optional()
      .describe(
        'Two to four groups to compare. Each person is put in one at random, and its workflow starts for them. A single group starts its workflow for everyone.',
      ),
    change: z
      .int()
      .min(1)
      .max(90)
      .optional()
      .describe('Groups only: the smallest change worth finding, in percentage points.'),
    people: z
      .int()
      .min(20)
      .max(1000000)
      .optional()
      .describe(
        'Groups only: people to measure before the verdict. Use the number preview_outcome gives for `change`.',
      ),
  })
  .superRefine((q, c) => {
    for (const side of ['start', 'goal'] as const) {
      const kind = q[`${side}Milestone`],
        journey = q[`${side}Journey`],
        step = q[`${side}Step`];
      if ((q[side] === 'milestone') !== !!kind)
        c.addIssue({
          code: 'custom',
          path: [`${side}Milestone`],
          message: kind ? 'Remove the milestone kind.' : 'Choose a milestone kind.',
        });
      if (journey && kind !== 'journey_completed' && kind !== 'milestone_completed')
        c.addIssue({
          code: 'custom',
          path: [`${side}Journey`],
          message: 'Choose a journey only for a journey or one of its milestones.',
        });
      if (step && (!journey || kind !== 'milestone_completed'))
        c.addIssue({
          code: 'custom',
          path: [`${side}Step`],
          message: 'Choose a journey milestone before choosing a step.',
        });
    }
    if (
      q.groups &&
      (!['first', 'activity', 'milestone', 'segment'].includes(q.start) || q.follow || !q.once)
    )
      c.addIssue({
        code: 'custom',
        path: ['groups'],
        message:
          'Groups need a contribution, activity, milestone or segment start, count each person once and start their own workflows.',
      });
    if (q.groups && new Set(q.groups.map((g) => g.workflow)).size !== q.groups.length)
      c.addIssue({
        code: 'custom',
        path: ['groups'],
        message: 'Give each group a different workflow. Only one group can have no action.',
      });
    if (q.groups?.length === 1 && !q.groups[0]?.workflow)
      c.addIssue({
        code: 'custom',
        path: ['groups'],
        message: 'Choose a workflow, or leave out groups.',
      });
    if (!isTest(q) && (q.change !== undefined || q.people !== undefined))
      c.addIssue({
        code: 'custom',
        path: ['change'],
        message: 'Set a change and a number of people only when comparing groups.',
      });
    if (
      (q.start === 'question' && !q.rule) ||
      (q.start === 'activity' && !q.startActivity) ||
      (q.start === 'segment' && !q.startSegment) ||
      (q.start === 'workflow' && !q.workflow) ||
      (q.goal === 'activity' && !q.goalActivity) ||
      (q.goal === 'segment' && !q.goalSegment)
    )
      c.addIssue({
        code: 'custom',
        message: 'Choose the specific activity, workflow, alert rule or segment.',
      });
    if (
      (q.start === 'milestone' &&
        q.goal === 'milestone' &&
        q.startMilestone === q.goalMilestone &&
        q.startSource === q.source &&
        q.startJourney === q.goalJourney &&
        q.startStep === q.goalStep) ||
      (q.goal === 'team_reply' && q.start !== 'question') ||
      (q.goal === 'segment' && q.start === 'segment' && q.goalSegment === q.startSegment)
    )
      c.addIssue({
        code: 'custom',
        message: 'Choose a compatible goal distinct from the starting event.',
      });
  });
export const saveOutcomeInput = z.strictObject({
  id: z.uuid().optional(),
  revision: z.int().positive().optional(),
  request_key: operationKey,
  name: key,
  state,
  definition: outcomeDefinition,
});
export const outcomePlan = z.object({
  id: z.uuid(),
  revision: z.int(),
  state,
  name: key,
  definition: outcomeDefinition,
  since: z.string(),
});
/** Applies to both a plan and the definition saved with an older revision. */
function visibleDefinition(admin: boolean, demo: boolean) {
  if (admin) return sql<boolean>`true`;
  if (!demo)
    return sql<boolean>`not (definition ? 'follow' or definition ? 'groups') and definition->>'start'<>'workflow'`;
  // Any private revision hides the workflow. A routine can have no definition,
  // but a missing subscription definition cannot establish who set it up.
  return sql<boolean>`not exists (
    select 1 from (
      select definition->>'follow' id union all select definition->>'workflow'
      union all select g->>'workflow' from jsonb_array_elements(definition->'groups') g
    ) w left join workflow_definitions f on f.subscription_id=w.id
    where (f.subscription_id is null and starts_with(w.id,'sub_'))
       or (f.principal not like 'api:%' and f.principal not like 'provider:%')
  )`;
}
function view(p: typeof plans.$inferSelect) {
  return outcomePlan.parse({ ...p, since: p.since.toISOString() });
}
const option = z.object({ id: z.string(), name: z.string() });
const counts = z.object({
  met: z.number(),
  missed: z.number(),
  pending: z.number(),
  incomplete: z.number(),
  excluded: z.number(),
  acted: z.number(),
  before: z.number(),
});
const totals = sql`count(*) filter(where state='met')::int met,
 count(*) filter(where state='missed')::int missed,count(*) filter(where state='pending')::int pending,
 count(*) filter(where state='excluded')::int excluded,count(*) filter(where state='incomplete')::int incomplete,
 count(*) filter(where action_at<=deadline)::int acted,count(*) filter(where action_at<observed_at)::int before`;
export const outcomeListInput = z.strictObject({ days: z.int().min(1).max(730).optional() });
export const outcomeOptions = z.object({
  plans: z.array(outcomePlan),
  summary: z.array(counts.extend({ plan: z.uuid(), current: z.boolean() })),
  segments: z.array(option),
  tags: z.array(option),
  rules: z.array(option),
  workflows: z.array(option),
  starts: z.array(outcomeStart).describe('Workflows Datum can start for a group.'),
  tests: z
    .array(outcomeTest.extend({ plan: z.uuid() }))
    .describe('Results of each outcome that compares groups, for its current version.'),
  milestones: z.array(z.object({ id: outcomeMilestone, sources: z.array(z.string()) })),
  journeys: z.array(option.extend({ steps: z.array(option) })),
  activities: z.array(option),
  sources: z.array(option),
});
// A workflow that is now off or archived still names its group.
async function startNames(tx: TenantTx, tests: unknown[]) {
  return new Map(tests.length ? (await outcomeStarts(tx, false)).map((s) => [s.id, s.name]) : []);
}
export async function listOutcomePlans(
  tx: TenantTx,
  admin: boolean,
  days = 60,
  summary = true,
  demo = false,
) {
  const all = await tx
    .select({ plan: plans, visible: visibleDefinition(admin, demo) })
    .from(plans)
    .orderBy(desc(plans.createdAt))
    .limit(500);
  const options = async (stmt: SQL) => (await tx.execute<{ id: string; name: string }>(stmt)).rows;
  const visible = all.filter((p) => p.visible).map((p) => view(p.plan));
  const starts = admin || demo ? await outcomeStarts(tx) : [];
  const named = new Set(visible.flatMap((p) => p.definition.groups?.map((g) => g.workflow) ?? []));
  const running = summary ? visible.filter((p) => isTest(p.definition)) : [];
  const tests = await outcomeTests(tx, running, await startNames(tx, running));
  return {
    plans: visible,
    starts: starts
      .filter((s) => admin || named.has(s.id))
      .map(({ id, name, provider }) => ({ id, name, provider })),
    tests: running.flatMap((p) => {
      const t = tests.get(p.id);
      return t ? [{ plan: p.id, ...t }] : [];
    }),
    summary:
      summary && visible.length
        ? (
            await tx.execute<z.infer<typeof counts> & { plan: string; current: boolean }>(
              sql`select plan_id as plan,started_at>=now()-make_interval(days=>${days}::int) as current,${totals} from outcome_cases c where c.workspace_id=${tx.workspaceId} and c.member_id is not null and started_at>=now()-make_interval(days=>${days * 2}::int) and (plan_id,revision) in (select id,revision from outcome_plans where id in(select jsonb_array_elements_text(${JSON.stringify(visible.map((v) => v.id))}::jsonb)::uuid)) group by 1,2`,
            )
          ).rows
        : [],
    segments: await options(
      sql`select id,name from segments where deleted_at is null order by name limit 1000`,
    ),
    tags: await options(
      sql`select id,name from tags where deleted_at is null order by name limit 1000`,
    ),
    rules: await options(
      sql`select id,name from routing_rules where enabled and deleted_at is null and filter ? 'needs_reply' order by name`,
    ),
    workflows:
      admin || demo
        ? await options(
            sql`select id,name from (select distinct on(subscription_id) subscription_id id,plan->>'name' as name,enabled,principal from workflow_definitions order by subscription_id,revision desc) w where enabled and (${admin} or principal like 'api:%')`,
          )
        : [],
    milestones: await milestoneOptions(tx),
    journeys: admin || demo ? await journeyOptions(tx) : [],
    activities: await options(
      sql`select distinct type id,type as name from (select type from activity_events where workspace_id=${tx.workspaceId} and type !~ '^erased:[0-9a-f]{64}$' order by occurred_at desc limit 5000) a order by name`,
    ),
    sources: await options(
      sql`select distinct kind::text id,kind::text as name from connections c where status='active' and not ${provenanceConnectionSql(sql`c`)} order by name`,
    ),
  };
}
export async function saveOutcome(tx: TenantTx, q: z.infer<typeof saveOutcomeInput>) {
  // Serialize edits to this plan without fencing workspace ingestion.
  if (q.id) await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, q.id)).for('update');
  const [repeat] = await tx.select().from(plans).where(eq(plans.key, q.request_key));
  if (repeat) {
    if (
      repeat.id !== (q.id ?? repeat.id) ||
      repeat.name !== q.name ||
      repeat.state !== q.state ||
      JSON.stringify(view(repeat).definition) !== JSON.stringify(q.definition)
    )
      return conflict('That operation key has already been used.');
    return view(repeat);
  }
  const d = q.definition;
  if (
    new Set(d.audience.map((a) => a.id)).size !== d.audience.length ||
    d.audience.some((a) => a.id === d.startSegment || (a.id === d.goalSegment && !a.exclude))
  )
    return conflict('Remove duplicate or conflicting audience conditions.');
  if (q.state === 'active') {
    const opts = await listOutcomePlans(tx, true, 60, false);
    const has = (list: { id: string }[], id: string | undefined) =>
      !id || list.some((v) => v.id === id);
    const available = (journey?: string, step?: string) =>
      !journey || opts.journeys.some((j) => j.id === journey && has(j.steps, step));
    if (
      !available(d.startJourney, d.startStep) ||
      !available(d.goalJourney, d.goalStep) ||
      !has(opts.segments, d.goalSegment) ||
      !has(opts.segments, d.startSegment) ||
      !has(opts.rules, d.rule) ||
      !has(opts.workflows, d.workflow) ||
      !has(opts.workflows, d.follow) ||
      d.groups?.some((g) => !has(opts.starts, g.workflow)) ||
      d.audience.some((x) => !has(x.type === 'tag' ? opts.tags : opts.segments, x.id))
    )
      return unavailable();
    if (isTest(d) && (!d.change || !d.people))
      return conflict(
        'Set the smallest change worth finding and the people it needs. A preview gives both.',
      );
  }
  const values = { definition: { ...d }, name: q.name, state: q.state, key: q.request_key };
  if (!q.id) {
    const [p] = await tx
      .insert(plans)
      .values({ ...values, id: deterministicId('outcome', tx.workspaceId, q.request_key) })
      .onConflictDoNothing()
      .returning();
    return p
      ? view(p)
      : conflict('This creation request was already processed. Refresh the outcome list.');
  }
  const [old] = await tx.select().from(plans).where(eq(plans.id, q.id));
  if (!old) return unavailable();
  if (old.revision !== q.revision) return conflict('Tracking changed. Refresh before saving.');
  const changed = JSON.stringify(view(old).definition) !== JSON.stringify(d);
  // Changing a running test would mix people who saw different things. Ending it
  // is still possible: keep one group, or none.
  if (
    changed &&
    isTest(view(old).definition) &&
    isTest(d) &&
    (
      await tx
        .select({ id: cases.id })
        .from(cases)
        .where(
          and(
            eq(cases.planId, old.id),
            eq(cases.revision, old.revision),
            isNotNull(cases.groupIndex),
          ),
        )
        .limit(1)
    ).length
  )
    return conflict(
      'People have already joined this test, so its settings are fixed. Archive it and create another to compare something else.',
    );
  const [p] = await tx
    .update(plans)
    .set({
      ...values,
      revision: old.revision + Number(changed),
      // Match the database clock used on creation. Leave other edits alone:
      // a round trip through Date would truncate the cutoff to milliseconds.
      ...(changed || (old.state !== 'active' && q.state === 'active')
        ? { since: sql`clock_timestamp()` }
        : {}),
    })
    .where(eq(plans.id, q.id))
    .returning();
  return p ? view(p) : unavailable();
}

// The first recorded move after a post names its owner when posted. Compute
// the windows once per batch. Keep the present member as the case owner.
// Audit record shapes follow membershipRecord in @ocmgr/db.
function holders(history: boolean) {
  if (!history)
    return sql`matches as materialized (select r.*,member_id holder from raw_matches r)`;
  return sql`changes as materialized (
    select created_at,action,subjects from audit_events
    where action in ('member.merged','member.split','identity.split','cache.rebuilt')
      and created_at>(select min(at_time) from raw_matches)
  ), moves as (
    select created_at,account,(subjects->>'loser')::uuid holder from changes
      cross join lateral jsonb_array_elements_text(subjects->'moved') account where action='member.merged'
    union all
    select created_at,account,coalesce(move->>'from',subjects->>'from')::uuid holder from changes
      cross join lateral jsonb_array_elements(subjects->'moves') move
      cross join lateral jsonb_array_elements_text(move->'identities') account where action<>'member.merged'
  ), windows as (
    select *,lag(created_at) over(partition by account order by created_at) since from moves
      where account in (select identity_id::text from raw_matches)
  ), matches as materialized (
    select r.*,coalesce(w.holder,r.member_id) holder from raw_matches r left join windows w
    on w.account=r.identity_id::text and w.created_at>r.at_time and (w.since is null or w.since<=r.at_time)
  )`;
}

// Same first-across-identities predicate as Home. Do not replay historical imports.
export async function enrolActivities(tx: TenantTx, ids: string[]) {
  if (!ids.length) return;
  // Share the page scan across plans. Only audience and segment plans
  // require historical ownership. Recheck the group against the live plan
  // in the enrolling statement, since plan edits do not fence ingestion.
  const history = sql`(coalesce(jsonb_array_length(p.definition->'audience'),0) > 0 or p.definition->>'goal'='segment')`;
  const { rows } = await tx.execute<{ kind: 'first' | 'activity' | 'milestone'; history: boolean }>(
    sql`select distinct p.definition->>'start' kind,${history} history from outcome_plans p
        where p.state='active' and p.definition->>'start' in ('first','activity','milestone')`,
  );
  if (!rows.length) return;
  const settings = await getWorkspaceSettings(tx);
  const outside = isOutsideCommunitySql(settings, sql`i.member_id`);
  const first = rows.some((r) => r.kind === 'first')
    ? await firstContributionSql(tx, settings, outside)
    : undefined;
  const page = JSON.stringify(ids);
  for (const group of rows) {
    const milestone = group.kind === 'milestone';
    const match = milestone
      ? milestoneSql(sql`p.definition`, 'start', sql`a.source`)
      : sql`
      (p.definition->>'startSource' is null or p.definition->>'startSource'=a.source)
      ${group.kind === 'activity' ? sql`and p.definition->>'startActivity'=a.type` : sql``}`;
    // Materialize before the join so that erasure and first-contribution
    // checks run once per event. Keep the outbound_events_activity_idx predicate.
    await tx.execute(sql`with candidates as materialized (
      select i.member_id,i.id identity_id,e.id anchor,a.id,a.connection_id,a.occurred_at at_time,
        i.source_kind::text source,a.type ${milestone ? sql`,a.payload` : sql.empty()}
      from activity_events a join identities i on i.id=a.identity_id
      join outbound_events e on e.workspace_id=a.workspace_id and e.activity_id=a.id::text
        and e.topic='activity.created' and e.redacted_at is null
      where a.workspace_id=${tx.workspaceId} and a.id in (select jsonb_array_elements_text(${page}::jsonb)::uuid)
        and ${group.kind === 'first' ? first : sql`not ${outside}`} and ${notErasedIdentitySql(sql`i.id`)}
    ), raw_matches as materialized (
      select a.*,p.id plan_id from candidates a join outcome_plans p on p.state='active'
        and p.definition->>'start'=${group.kind} and ${history}=${group.history}
        and p.since<=a.at_time and ${match}
    ), ${holders(group.history)}
    select enrol_outcome_for_holder(p,m.member_id,m.anchor,m.id,m.connection_id,m.at_time,m.holder)
    from matches m join outcome_plans p on p.id=m.plan_id order by p.id,m.at_time,m.id`);
  }
}
export const previewOutcomeInput = z.strictObject({ definition: outcomeDefinition });
export const outcomePreview = z.object({
  breakdown: z.array(z.object({ reason: z.string(), count: z.number() })).optional(),
  examples: z.array(z.object({ reason: z.string(), name: z.string() })).optional(),
  candidates: z.number().nullable(),
  eligible: z.number().nullable(),
  note: z.string(),
  forecast: outcomeForecast.optional().describe('Only when comparing groups.'),
});
export async function previewOutcome(
  tx: TenantTx,
  { definition: d }: z.infer<typeof previewOutcomeInput>,
  showNames = false,
): Promise<z.infer<typeof outcomePreview>> {
  // Match the dispatch subject lookup in capture_outcome_workflow. Using
  // the UUID key keeps both event and member-send lookups indexable.
  const workflowSubject = sql`coalesce((e.payload->>'member_id')::uuid,rd.member_id,ms.member_id)`;
  const triggerId = sql`case when w.event_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then w.event_key::uuid end`;
  const tags = d.audience.filter((a) => a.type === 'tag').map((a) => a.id);
  const settings = await getWorkspaceSettings(tx);
  const start =
    d.start === 'workflow'
      ? sql`select ${workflowSubject} member_id,r.created_at at_time,null::uuid activity_id
        from workflow_runs r join workflow_dispatches w on w.id=r.dispatch_id
        left join outbound_events e on e.id=${triggerId} and e.redacted_at is null
        left join routine_deliveries rd on w.tenant='routine' and rd.id=w.transport_id and not rd.test
        left join agent_member_sends ms on ms.id=${triggerId} and ms.subscription_id=w.destination_id
        where w.destination_id=${d.workflow} and ${memberNotErasedSql(workflowSubject)}`
      : d.start === 'segment'
        ? sql`select coalesce(i.member_id,s.member_id) member_id,s.member_id holder,
            s.entered_at at_time,null::uuid activity_id from segment_memberships s
            join members m on m.id=s.member_id
            left join identities i on i.id=m.anchor_identity_id
            where s.segment_id=${d.startSegment} and not ${carriedSql.entered('s')}
              and (m.merged_into is null or i.member_id is not null)`
        : d.start === 'question'
          ? sql`select i.member_id,r.created_at at_time,a.id activity_id from deliveries r join activity_events a on a.id=r.activity_id join identities i on i.id=a.identity_id where r.rule_id=${d.rule} and ${notErasedIdentitySql(sql`i.id`)}`
          : sql`select i.member_id,i.id identity_id,a.id activity_id,a.occurred_at at_time from activity_events a join identities i on i.id=a.identity_id where a.workspace_id=${tx.workspaceId} and a.occurred_at>=now()-interval '60 days'
            and ${notErasedIdentitySql(sql`i.id`)} and ${
              d.start === 'milestone'
                ? milestoneSql(
                    sql`${JSON.stringify(d)}::jsonb`,
                    'start',
                    sql`i.source_kind::text`,
                    d.startMilestone,
                  )
                : sql`
              ${d.start === 'first' ? await firstContributionSql(tx, settings) : sql`a.type=${d.startActivity}`}
              ${d.startSource ? sql`and i.source_kind::text=${d.startSource}` : sql``}`
            }`;
  const test = isTest(d);
  // How often people reached the goal lately, for those whose time is up.
  const [segment] =
    test && d.goal === 'segment'
      ? (
          await tx.execute<{ version: number }>(
            sql`select definition_version as version from segments where id=${d.goalSegment}`,
          )
        ).rows
      : [];
  const window = sql`make_interval(hours=>${d.hours}::int)`;
  const decisions = test
    ? sql`, due as materialized (
      select n id,null::uuid anchor_id,${d.start === 'segment' ? sql`holder` : sql`member_id`} entrant,member_id,at_time started_at,at_time+${window} deadline,activity_id,null::uuid connection_id,
        ${tx.workspaceId}::uuid workspace_id,${d.goal}::text goal,${d.source ?? null}::text source,
        ${JSON.stringify({ ...d, segmentVersion: segment?.version })}::jsonb definition
      from classified where reason='included' and at_time+${window}<=now()
    ), ${decisionsSql(tx, await evidenceSql(tx, settings))}`
    : sql.empty();
  const [result] = (
    await tx.execute<{
      measured: number;
      met: number;
      candidates: number;
      eligible: number;
      uncertain: number;
      breakdown: { reason: string; count: number }[];
      examples: { reason: string; name: string }[];
    }>(sql`with raw_matches as materialized (select * from (${start}) q where member_id is not null and at_time>=now()-interval '60 days' and at_time<=clock_timestamp() and ${memberNotErasedSql(sql`q.member_id`)} and not ${isOutsideCommunitySql(settings, sql`q.member_id`)} limit 5001), ${d.start === 'segment' ? sql`matches as materialized (select * from raw_matches)` : holders((d.audience.length > 0 || d.goal === 'segment') && ['activity', 'first', 'milestone'].includes(d.start))},
    -- Bound the fallback for installations with pre-journal tag changes.
    -- A truncated set cannot prove the latest transition, so ignore it all.
    prior as materialized (
      select id,created_at,occurred_at,topic,payload->>'tag_id' tag,(payload->>'member_id')::uuid who
      from outbound_events where ${tags.length > 0} and workspace_id=${tx.workspaceId}
      and exists(select from matches where at_time<outcome_history_since())
      and topic in ('member.tagged','member.untagged') and redacted_at is null
      and occurred_at>=now()-interval '90 days' and occurred_at<outcome_history_since() limit 10001
    ), periods as (
      select *,lead(occurred_at) over(partition by who,tag order by occurred_at,created_at,id) until_at
      from prior where (select count(*) from prior)<=10000 and tag in (select jsonb_array_elements_text(${JSON.stringify(tags)}::jsonb))
    ), conditions as (
      select item->>'type' as type,(item->>'id')::uuid id,(item->>'exclude')::boolean as exclude,ord from jsonb_array_elements(${JSON.stringify(d.audience)}::jsonb) with ordinality c(item,ord)
      union all select 'everyone',null::uuid,false,0 where ${!d.audience.length}
    ), audience as materialized (
      select distinct holder from matches where (select count(*) from matches)<=5000
    ), intervals as (
      select member_id holder,tag_id id,'tag' kind,entered_at,left_at from outcome_tag_periods
        where member_id in (select holder from audience) and tag_id in (select id from conditions where type='tag')
      union all
      select t.member_id,t.tag_id,'tag',t.created_at,null from member_tags t
        where t.member_id in (select holder from audience) and t.tag_id in (select id from conditions where type='tag')
        and not exists(select from outcome_tag_periods p where p.member_id=t.member_id and p.tag_id=t.tag_id and p.left_at is null)
      union all
      select member_id,segment_id,'segment',entered_at,left_at from segment_memberships
        where member_id in (select holder from audience) and segment_id in (select id from conditions where type='segment')
    ), periods_by_member as materialized (
      select holder,id,kind,range_agg(tstzrange(entered_at,left_at,'[)')) spans from intervals group by holder,id,kind
    ), tests as (
      select m.n,m.member_id,m.holder,m.at_time,m.activity_id,c.ord,c.exclude <> case
        when c.type='everyone' or s.spans @> m.at_time then true
        when c.type='segment' or m.at_time>=outcome_history_since() or t.created_at>m.at_time then false
        else p.topic='member.tagged' end ok
      from (select *,row_number() over() n from matches) m cross join conditions c
      left join periods_by_member s on s.holder=m.holder and s.id=c.id and s.kind=c.type
      left join tags t on c.type='tag' and t.id=c.id
      left join periods p on p.who=m.holder and p.tag=c.id::text and m.at_time<outcome_history_since()
        and p.occurred_at<=m.at_time and (p.until_at is null or p.until_at>m.at_time)
      where (select count(*) from matches)<=5000
    ), checked as materialized (
      select m.member_id,m.holder,m.at_time,m.activity_id,m.n,min(ord) filter(where not ok) failed,case when ${d.match === 'any'} then
        case when bool_or(ok) then true when count(ok)=count(*) then false end
        else case when not bool_and(ok) then false when count(ok)=count(*) then true end end as audience_ok,
       ${d.goal === 'segment' ? sql`not exists(select from segment_memberships s where s.segment_id=${d.goalSegment} and s.member_id=m.holder and s.entered_at<=m.at_time and (s.left_at is null or s.left_at>m.at_time))` : sql`true`} goal_ok
      from tests m group by m.n,m.member_id,m.holder,m.at_time,m.activity_id
    ), classified as (
      select member_id,holder,at_time,activity_id,n,case
      -- With "any", an excluded match failed every condition, so naming the
      -- first one would misattribute it.
      when not audience_ok then case when ${d.match === 'any' && d.audience.length > 1} then 'unmatched' else 'condition:'||(failed-1)::text end
      when not goal_ok then 'already'
      when audience_ok is null then 'unknown'
      when ${d.once && d.start !== 'question'} and row_number() over(partition by member_id,(audience_ok and goal_ok) order by at_time,n)>1 then 'repeat'
      else 'included' end reason from checked
    ), ranked as materialized (
      select *,row_number() over(partition by reason order by at_time desc,member_id,n) pos from classified
    )${decisions}
 select ${
   test
     ? sql`(select count(*)::int from decisions where decision in ('met','missed')) measured,(select count(*)::int from decisions where decision='met') met,`
     : sql.empty()
} (select count(*)::int from matches) candidates,count(*) filter(where reason='included')::int eligible,
 count(*) filter(where reason='unknown')::int uncertain,
 (select coalesce(jsonb_agg(g order by reason),'[]') from (select reason,count(*)::int as count from ranked group by reason) g) breakdown,
 ${showNames ? sql`(select coalesce(jsonb_agg(e),'[]') from (select reason,coalesce(p.attrs->>'name',p.attrs->>'handle') as name from ranked r join member_profiles p on p.member_id=r.member_id where r.pos<=3 and coalesce(p.attrs->>'name',p.attrs->>'handle') is not null order by pos,(reason='included') desc,reason limit 3) e)` : sql`'[]'::jsonb`} examples
 from ranked`)
  ).rows;
  if (!result || result.candidates > 5000)
    return {
      candidates: null,
      eligible: null,
      note: 'More than 5,000 matches. Choose a more specific starting event to preview.',
    };
  return {
    breakdown: result.breakdown,
    ...(showNames ? { examples: result.examples } : {}),
    candidates: result.candidates,
    eligible: result.uncertain && !result.eligible ? null : result.eligible,
    note:
      (result.uncertain
        ? `Audience history was unavailable for ${result.uncertain} of ${result.candidates} matches. These are left out. `
        : '') +
      'Estimate using the last 60 days. Saving does not send messages or enroll past matches.',
    ...(test && d.groups
      ? {
          forecast: {
            ...forecastGroups({ ...result, days: 60 }, d.groups.length, d.hours, d.change),
            clashes: outcomeClashes(d, await outcomeStarts(tx)),
          },
        }
      : {}),
  };
}

// A file or migration reports nothing after its import, so waiting for another
// read would leave every miss incomplete while successes count. The `csv` kind
// also holds Common Room migrations. A Slack row without a selector is an
// export, as in LEGACY_SOURCE_KINDS (@ocmgr/connectors-registry).
const importedSql = (k: SQL) =>
  sql`(${k}.kind='csv' or ${k}.kind='slack' and coalesce(${k}.config->>'connector','slack-export')='slack-export')`;

// These share the generic source kind with live activity feeds. Read the
// reviewed catalogue only once, and only when we have cases to evaluate.
let withoutActivity: readonly string[] | undefined;
export function connectorsWithoutActivity() {
  withoutActivity ??= [
    'teams', // roster
    'tightknit', // community actions
    'slack-workflows', // workflow executions
    'piece:hubspot', // contacts and companies
    'bigquery',
    'amplitude',
    'segment',
    'mixpanel',
    'posthog-analytics',
    ...allPieceMappings()
      .filter(isSinkOnlyPiece)
      .map((m) => `piece:${m.id}`),
  ];
  return withoutActivity;
}

// Without `history`, a Slack poll reads the member list and leaves messages to
// the Events API, so only a delivery shows that Slack was checked.
const slackEventsOnlySql = (k: SQL) =>
  sql`(${k}.config->>'connector'='slack' and ${k}.config->>'history' is distinct from 'true'
 and ${k}.config#>>'{tightknit,enabled}' is distinct from 'true')`;

// Read since the deadline, with nothing from before it still waiting. A page
// held at the usage cap can hold older activity whenever it was received.
const checkedSql = (k: SQL) =>
  sql`(${k}.status='active' and coalesce(${k}.last_read>=c.deadline,false) and not coalesce(${k}.held or ${k}.waiting_since<=c.deadline,false))`;

/** The first thing that counts as reaching the goal, for a case aliased `c`. */
async function evidenceSql(
  tx: TenantTx,
  settings: Awaited<ReturnType<typeof getWorkspaceSettings>>,
) {
  const scope = await threadScope(tx);
  const reply = threadReplyContributionSql(
    sql`i.source_kind`,
    sql`a.type`,
    sql`a.external_id`,
    sql`a.thread_ref`,
  );
  const questions = sql.join(
    [...QUESTION_EVENT_TYPES].map((v) => sql`${v}`),
    sql`,`,
  );
  const sameThread = scope(sql`a.connection_id`, sql`root.connection_id`);
  return sql`select * from (
 -- A goal on the entrant can predate a split. It records the member,
 -- not which account earned it. Only extend an activity case to other
 -- aliases while the entrant's anchor still follows the activity.
 select m.id ref,m.entered_at at_time from members entrant
 left join identities i on i.id=entrant.anchor_identity_id
 cross join lateral (
   select entrant.id
   union
   select c.member_id
   union
   select t.id from members t where t.status='tombstone'
     and t.anchor_identity_id=entrant.anchor_identity_id
   union
   select h.id from members h where h.id=i.member_id and h.anchor_identity_id=i.id
 ) own
 cross join lateral (select (c.definition->>'goalSegment')::uuid as id offset 0) goal_segment
 cross join lateral (
   select id,segment_id,entered_at,entered_reason,kind,xmin from segment_memberships
   where workspace_id=c.workspace_id and member_id=own.id
     and segment_id=goal_segment.id offset 0
 ) m join segments s on s.id=m.segment_id
 where c.goal='segment' and entrant.id=c.entrant and not ${carriedSql.entered('m')}
 and (c.activity_id is null or own.id in (entrant.id,c.member_id) or i.member_id=c.member_id)
 and s.deleted_at is null and s.definition_version=(c.definition->>'segmentVersion')::int
 and (not exists(select 1 from activity_events anchor where anchor.id=c.activity_id and anchor.xmin=m.xmin)) and m.entered_at>c.started_at and m.entered_at<=least(c.deadline,now())
 and (m.kind='filter' and coalesce(m.entered_reason->>'by','') not like 'segment.%' or m.kind='explicit' and (c.definition->>'manual')::boolean)
 union all
 select a.id,a.occurred_at from identities i join activity_events a on a.identity_id=i.id and a.workspace_id=c.workspace_id
 where c.goal not in ('segment','team_reply') and i.member_id=c.member_id
 and a.occurred_at>c.started_at and a.occurred_at<=least(c.deadline,now()) and a.id is distinct from c.activity_id
 and (c.goal='milestone' or c.source is null or i.source_kind::text=c.source) and ${notErasedIdentitySql(sql`i.id`)}
 and case c.goal when 'activity' then a.type=c.definition->>'goalActivity'
 when 'milestone' then ${milestoneSql(sql`c.definition`, 'goal', sql`i.source_kind::text`)}
 when 'reply' then ${reply} and exists(select 1 from lateral (
 select root.type,author.member_id from activity_events root join identities author on author.id=root.identity_id
 where root.thread_ref=a.thread_ref and ${sameThread} and root.occurred_at<a.occurred_at and ${initiatedByMemberSql(sql`root.type`)} and ${conversationTypeSql(sql`root.type`)}
 order by root.occurred_at,root.id limit 1) q where q.member_id<>c.member_id and q.type in (${questions}))
 else ${initiatedByMemberSql()} end
 union all
 select a.id,a.occurred_at from activity_events root join activity_events a on a.thread_ref=root.thread_ref and ${sameThread}
 join identities i on i.id=a.identity_id
 where c.goal='team_reply' and root.id=c.activity_id and a.occurred_at>c.started_at and a.occurred_at<=least(c.deadline,now())
 and i.member_id<>c.member_id and ${reply} and ${isTeamMemberSql(settings, sql`i.member_id`)} and ${notErasedIdentitySql(sql`i.id`)}
 ) evidence order by at_time,ref limit 1`;
}

function decisionsSql(tx: TenantTx, evidence: SQL) {
  // Look up reads once per batch. The floor on `started_at` keeps a source that
  // has stopped reading from costing its whole history. Imports can take longer.
  return sql`waiting as materialized (
 select connection_id,min(received_at) since,bool_or(adapter='usage-deferred') held
 from inbound_events where workspace_id=${tx.workspaceId} and status='received' and verified
   and (received_at <= (select max(deadline) from due) or adapter='usage-deferred')
 group by connection_id
 ), sources as materialized (
 select k.id,k.kind,k.status,
 case when k.config->>'connector'='tightknit' then 'tightknit' else k.kind::text end provider,
 k.last_verify_detail#>>'{details,optionalScope}'='true' skipped,
 ${importedSql(sql`k`)} imported,
 coalesce(k.config->>'connector','') not in ${connectorsWithoutActivity()}
   and (${slackEventsOnlySql(sql`k`)} is not true or w.connection_id is not null
     or exists(select from ingest_runs r where r.workspace_id=k.workspace_id and r.connection_id=k.id and r.kind='webhook')) reports_activity,
 w.since waiting_since,w.held,
 case when k.kind='slack' then nullif(trim(k.config->>'teamId'),'') end team_id,
 ${piecePollFailedSql(sql`k`)} poll_failed,
 (select max(r.finished_at) from (
   select finished_at from ingest_runs where workspace_id=k.workspace_id and connection_id=k.id
     and ${FULL_READ} and (kind='webhook' or ${slackEventsOnlySql(sql`k`)} is not true)
     and finished_at>=(select min(deadline) from due)
     and started_at >= case when ${importedSql(sql`k`)} then '-infinity'::timestamptz
       else (select min(deadline) from due)-interval '7 days' end
   order by started_at desc limit 20
 ) r) last_read
 from connections k left join waiting w on w.connection_id=k.id where k.workspace_id=${tx.workspaceId} and k.kind<>'enrichment' and ${carrierConnectionSql(sql`k`)} is not true
 ), decisions as materialized (
 select c.id,x.ref,x.at_time,case
 when c.deadline>now() then 'pending'
 when x.ref is not null then 'met'
 when c.goal='segment' then case when exists(select from segments where id=(c.definition->>'goalSegment')::uuid and deleted_at is null and refresh_queued_at is null and evaluated_at <> '9999-01-01T00:00:00Z'::timestamptz and evaluated_at>=c.deadline and definition_version=(c.definition->>'segmentVersion')::int) then 'missed' else 'incomplete' end
 when c.goal='team_reply' then case when exists(select from sources k where k.id=c.connection_id and ${checkedSql(sql`k`)}) then 'missed' else 'incomplete' end
 when (select coalesce(
 -- Tightknit can close a walk successfully after skipping the journeys API.
 bool_and(${checkedSql(sql`k`)} and (k.provider='tightknit' and k.skipped is true
   and (c.definition->>'goalMilestone' in ('journey_completed','milestone_completed')
     or target.activity in ('tightknit.journey_completed','tightknit.milestone_completed'))) is not true) filter(where k.expected),
 -- No live account to watch. Any live source could show a return, so ask for
 -- one read since the deadline and none known to be broken. A goal on a source
 -- that only has imports needs a newer import.
 case when target.source is null then bool_or(${checkedSql(sql`k`)})
 and not bool_or(k.status in ('error','needs_reauth') or k.poll_failed
   or (k.status='active' and coalesce(k.held or k.waiting_since<=c.deadline,false)))
 else exists(select from sources f where f.imported and f.kind::text=target.source and ${checkedSql(sql`f`)}) end,false)
 from (
   select s.*,case when target.source is not null then s.provider=target.source
     else exists(
       select from identities i join sources o on o.id=i.connection_id
       where i.member_id=c.member_id and (
         o.id=s.id or (o.imported and o.kind=s.kind
           and (o.team_id is null or s.team_id is null or o.team_id=s.team_id))
       )
     ) end expected
   from sources s where not s.imported and (s.reports_activity or
     (s.provider='tightknit' and (c.definition->>'goalMilestone' in ${tightknitMilestones}
       or starts_with(target.activity,'tightknit.'))))
 ) k) then 'missed'
 else 'incomplete' end decision,alert.posted_at
 from due c
 -- An outcome can keep the activity from before its goal was changed.
 cross join lateral (select case when c.goal='activity' then c.definition->>'goalActivity' end as activity) kept
 cross join lateral (select kept.activity,case when starts_with(kept.activity,'tightknit.') then 'tightknit'
   else coalesce(c.source,${milestoneProviderSql}) end as source) target
 left join deliveries alert on c.definition->>'start'='question' and alert.id=c.anchor_id and alert.status='sent'
 left join lateral (
 ${evidence}
 ) x on true
 )`;
}

// Evaluate once at the deadline. Recheck missing evidence after one and
// seven days, so the cost does not scale with the observation window.
export async function evaluateOutcomes(tx: TenantTx, limit = 200) {
  // An erasure waits for these results, and finds those that rest on the person.
  await lockWorkspace(tx, 'shared');
  const { rows } = await tx.execute<{ id: string }>(
    sql`select id from outcome_cases where workspace_id=${tx.workspaceId} and next_check<=now() order by next_check,id limit ${limit} for update skip locked`,
  );
  const ids = sql`select jsonb_array_elements_text(${JSON.stringify(rows.map((r) => r.id))}::jsonb)::uuid`;
  if (rows.length) {
    const settings = await getWorkspaceSettings(tx);
    const evidence = await evidenceSql(tx, settings);
    // A newcomer is often matched to somebody already known before the deadline.
    const holders = await entryHolders(
      tx,
      rows.map((r) => r.id),
    );
    await tx.execute(sql`with due as materialized (
 select c.id,c.anchor_id,c.member_id entrant,coalesce((${JSON.stringify(Object.fromEntries(holders))}::jsonb->>c.id::text)::uuid,c.member_id) member_id,
   c.started_at,c.deadline,c.activity_id,c.connection_id,c.workspace_id,c.definition,definition->>'goal' goal,definition->>'source' source
 from outcome_cases c where id in (${ids}) and member_id is not null
 ), ${decisionsSql(tx, evidence)}
 update outcome_cases c set state=d.decision,observed_id=d.ref,observed_at=d.at_time,
 reason=case when d.decision='incomplete' then 'Coverage or segment history unavailable' end,
 action_at=coalesce(c.action_at,d.posted_at), action_state=case when d.posted_at is not null then 'sent' else c.action_state end,
 updated_at=clock_timestamp(),next_check=case when c.deadline>now() then c.deadline
 when d.decision='met' then null
 when c.deadline>now()-interval '1 day' then c.deadline+interval '1 day'
 when c.deadline>now()-interval '7 days' then c.deadline+interval '7 days' end
 from decisions d where c.id=d.id`);
  }

  // A merge, unmerge or erasure can finish a test without a case coming due.
  const tests = await tx.execute<{
    id: string;
    revision: number;
    definition: z.infer<typeof outcomeDefinition>;
  }>(sql`
    select distinct on (id,revision) * from (
      select c.plan_id id,c.revision,c.definition
      from outcome_cases c join outcome_plans p on p.id=c.plan_id
      where c.workspace_id=${tx.workspaceId} and c.id in (${ids}) and c.member_id is not null
        and jsonb_array_length(c.definition->'groups')>=2 and p.verdicts->c.revision::text is null
      union all
      select p.id,p.revision,p.definition from outcome_plans p
      where p.workspace_id=${tx.workspaceId} and jsonb_array_length(p.definition->'groups')>=2
        and p.verdicts->p.revision::text is null
        and (select count(*) from outcome_cases c
          where c.workspace_id=p.workspace_id and c.plan_id=p.id and c.revision=p.revision
            and c.member_id is not null and c.state in ('met','missed')) >= (p.definition->>'people')::int
    ) candidates`);
  for (const plan of tests.rows) {
    const test = (await outcomeTests(tx, [plan], new Map())).get(plan.id);
    if (!test || test.status === 'collecting') continue;
    const groups = test.groups.map(({ met, finished }) => ({ met, measured: finished }));
    const verdict = JSON.stringify({ [plan.revision]: { groups, ended: test.ended } });
    await tx.execute(sql`update outcome_plans set verdicts=coalesce(verdicts,'{}'::jsonb)||${verdict}::jsonb
      where id=${plan.id} and verdicts->${String(plan.revision)}::text is null`);
  }
  return rows.length;
}

export const outcomeReportInput = z.strictObject({
  id: z.uuid(),
  days: z.int().min(1).max(730).optional(),
  revision: z.int().positive().optional(),
  member: z.uuid().optional(),
  timing: z.enum(['after', 'before', 'same', 'unreported', 'reported']).optional(),
  measured: z
    .enum(['yes', 'waiting', 'no'])
    .optional()
    .describe('yes: met or missed. waiting: no result yet. no: left out of the result.'),
  group: z.int().min(0).max(3).optional().describe('Position in `groups`, from 0.'),
  state: z.enum(['met', 'missed', 'incomplete', 'pending', 'excluded']).optional(),
  ...pageInput,
});

// Keep both timestamps at the same microsecond precision used to classify timing.
const reportTime = (column: SQL) => sql<string | null>`${instantKey(column)}`;
const timing = sql`case when action_at is null then 'unreported' when observed_at is null then 'reported' when observed_at>action_at then 'after' when observed_at<action_at then 'before' else 'same' end`;
const reportCounts = counts.extend({
  afterReport: z.number(),
  beforeReport: z.number(),
  sameTime: z.number(),
  withoutReport: z.number(),
});
export const outcomeReportOutput = z.object({
  revision: z.number(),
  revisions: z.array(z.number()),
  definition: outcomeDefinition,
  counts: reportCounts,
  previous: reportCounts,
  trend: outcomeTrend,
  entries: z.array(
    z.object({
      id: z.string(),
      member: z.string(),
      name: z.string().nullable(),
      start: z.string(),
      deadline: z.string(),
      state: z.string(),
      reason: z.string().nullable(),
      observed: z.string().nullable(),
      action: z.string().nullable(),
      actionAt: z.string().nullable(),
      timing: z.string(),
      group: z.number().nullable(),
      workflow: z
        .string()
        .nullable()
        .describe(
          'Delivery of the workflow this outcome started: pending, sending, success, failed or skipped.',
        ),
      merged: z.boolean().describe('Left out of a test because accounts were merged.'),
    }),
  ),
  test: outcomeTest
    .nullable()
    .describe('Results when the outcome compares groups, for its whole life.'),
  next: z.string().nullable(),
});
export async function outcomeSummary(
  tx: TenantTx,
  q: Pick<z.infer<typeof outcomeReportInput>, 'id' | 'days' | 'revision'>,
  admin: boolean,
  demo = false,
) {
  const visible = visibleDefinition(admin, demo);
  const [p] = await tx
    .select({ id: plans.id, revision: plans.revision, definition: plans.definition })
    .from(plans)
    .where(and(eq(plans.id, q.id), visible));
  if (!p) return unavailable();
  const revision = q.revision ?? p.revision;
  const scope = sql`plan_id=${p.id} and revision=${revision} and member_id is not null`;
  const d =
    revision === p.revision
      ? p.definition
      : (await tx.select().from(cases).where(and(scope, visible)).limit(1))[0]?.definition;
  if (!d) return unavailable();
  const days = q.days ?? 60;
  // At most 120 buckets per cohort. Anchor on now so today's cutoff never
  // moves future baseline results into the comparison, even within one day.
  const step = Math.ceil((days * 24) / 120) * 3600;
  const recent = sql`started_at>=now()-make_interval(days=>${days}::int)`;
  type Bucket = z.infer<typeof reportCounts> & {
    current: boolean;
    bucket: number;
    asof: number;
    awaiting: number;
    overdue: number;
    lastPending: string | null;
  };
  const { rows } = await tx.execute<Bucket>(sql`with cohort as (
 select *, ${recent} as current_period from outcome_cases
 where ${scope} and started_at>=now()-make_interval(days=>${days * 2}::int)
 )
 select current_period as current,
 ceil(extract(epoch from (deadline-now()+case when current_period then interval '0' else make_interval(days=>${days}::int) end))/${step})::int bucket,
 (extract(epoch from now())*1000)::double precision asof,
 -- See evaluateOutcomes: the first recheck is a day after the deadline. The
 -- evaluator runs every minute, so only a longer wait counts as overdue.
 count(*) filter(where state='incomplete' and next_check<=deadline+interval '1 day')::int awaiting,
 count(*) filter(where state='pending' and deadline<now()-interval '5 minutes')::int overdue,
 ${outcomeMilliseconds(sql`max(deadline) filter(where state='pending')`)} as "lastPending",
 ${totals},
 count(*) filter(where state='met' and observed_at>action_at)::int "afterReport",
 count(*) filter(where state='met' and observed_at<action_at)::int "beforeReport",
 count(*) filter(where state='met' and observed_at=action_at)::int "sameTime",
 count(*) filter(where state='met' and action_at is null)::int "withoutReport"
 from cohort group by 1,2 order by 2,1`);
  const fields = reportCounts.keyof().options;
  const sum = (current: boolean) => {
    const result = {
      met: 0,
      missed: 0,
      pending: 0,
      excluded: 0,
      incomplete: 0,
      acted: 0,
      before: 0,
      afterReport: 0,
      beforeReport: 0,
      sameTime: 0,
      withoutReport: 0,
    };
    for (const row of rows)
      if (row.current === current) for (const key of fields) result[key] += row[key];
    return result;
  };
  const trend = buildTrend(
    rows.map((row) => ({ ...row, offset: row.bucket })),
    rows[0]?.asof ?? 0,
    step * 1000,
    d.once === true && d.start !== 'question',
  );
  return { d, revision, scope, recent, p, counts: sum(true), previous: sum(false), trend };
}
/** Entries about somebody, wherever merges and splits have left their accounts. */
async function aboutMember(tx: TenantTx, asked: string) {
  const member = (await resolveMemberIds(tx, [asked], 'omit')).get(asked);
  if (!member) return eq(cases.memberId, asked);
  return sql`(${cases.activityId} is null and ${inArray(cases.memberId, await memberAliasIds(tx, member))}
    or ${cases.activityId} in (select a.id from activity_events a join identities i on i.id=a.identity_id where i.member_id=${member}))`;
}
export async function outcomeReport(
  tx: TenantTx,
  q: z.infer<typeof outcomeReportInput>,
  admin: boolean,
  showNames = false,
  demo = false,
) {
  const { d, revision, scope, recent, p, counts, previous, trend } = await outcomeSummary(
    tx,
    q,
    admin,
    demo,
  );
  const definition = outcomeDefinition.parse(
    Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'segmentVersion')),
  );
  const plan = { id: p.id, revision, definition };
  const test = isTest(definition)
    ? (await outcomeTests(tx, [plan], await startNames(tx, [plan]))).get(p.id)
    : undefined;
  // The same three buckets as the counts of the test.
  const bucket = { yes: 'finished', waiting: 'waiting', no: 'left_out' };
  const inTest = (condition: SQL) =>
    sql`id in (with recursive ${testEntries(sql`c.workspace_id=${tx.workspaceId} and c.plan_id=${p.id} and c.revision=${revision}`)} select id from counted where ${condition})`;
  const entries = await tx
    .select({
      row: {
        ...getTableColumns(cases),
        observedAt: reportTime(sql`${cases.observedAt}`),
        actionAt: reportTime(sql`${cases.actionAt}`),
      },
      timing: sql<string>`${timing}`,
    })
    .from(cases)
    .where(
      and(
        scope,
        // A test is read over its whole life.
        test ? undefined : recent,
        q.member ? await aboutMember(tx, q.member) : undefined,
        q.timing ? sql`${timing}=${q.timing}` : undefined,
        !q.measured
          ? undefined
          : test
            ? inTest(sql`bucket=${bucket[q.measured]}`)
            : q.measured === 'yes'
              ? sql`state in ('met','missed')`
              : q.measured === 'waiting'
                ? sql`state='pending'`
                : sql`state in ('excluded','incomplete')`,
        q.group === undefined ? undefined : eq(cases.groupIndex, q.group),
        q.state ? eq(cases.state, q.state) : undefined,
        q.cursor
          ? sql`(started_at,id)<(select started_at,id from outcome_cases where id=${q.cursor} and ${scope})`
          : undefined,
      ),
    )
    .orderBy(desc(cases.startedAt), desc(cases.id))
    .limit(q.limit + 1);
  const shown = entries.map((e) => e.row.id);
  // Whoever holds the accounts now: a merged-away member has no name and no page.
  const holders = await entryHolders(tx, shown);
  const names = new Map(
    showNames && holders.size
      ? (
          await tx.execute<{ id: string; name: string }>(
            sql`select member_id id,coalesce(attrs->>'name',attrs->>'handle') as name from member_profiles where member_id in(select jsonb_array_elements_text(${JSON.stringify([...holders.values()])}::jsonb)::uuid)`,
          )
        ).rows.map((r) => [r.id, r.name] as const)
      : [],
  );
  const merged = test?.leftOut.merged
    ? (
        await tx
          .select({ id: cases.id })
          .from(cases)
          .where(and(inArray(cases.id, shown), inTest(sql`merged`)))
      ).map((r) => r.id)
    : [];
  return {
    definition,
    test: test ?? null,
    revision,
    revisions: [
      p.revision,
      ...(
        await tx.execute<{ revision: number }>(
          sql`select distinct revision from outcome_cases where plan_id=${p.id} and member_id is not null and revision<${p.revision} and ${visibleDefinition(admin, demo)} order by revision desc limit 100`,
        )
      ).rows.map((r) => r.revision),
    ],
    counts,
    previous,
    trend,
    entries: entries.slice(0, q.limit).map(({ row: e, timing }) => ({
      timing,
      id: e.id,
      member: holders.get(e.id) ?? e.memberId ?? unavailable(),
      name: names.get(holders.get(e.id) ?? '') ?? null,
      start: e.startedAt.toISOString(),
      deadline: e.deadline.toISOString(),
      state: e.state,
      reason: e.reason,
      observed: e.observedAt,
      action: e.actionState,
      actionAt: e.actionAt,
      group: e.groupIndex,
      workflow: e.workflowState,
      merged: merged.includes(e.id),
    })),
    next: entries.length > q.limit ? (entries[q.limit - 1]?.row.id ?? null) : null,
  };
}
