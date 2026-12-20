import { schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { initiatedByMemberSql, QUESTION_EVENT_TYPES } from './activity-types.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import { conflict, operationKey, pageInput, unavailable } from './operations-access.js';
import { firstContributionSql } from './query.js';
import { deterministicId } from './sinks/shared.js';
import { getWorkspaceSettings, isOutsideCommunitySql, isTeamMemberSql } from './team-state.js';
import { threadReplyContributionSql } from './thread-activity.js';
import { threadScope } from './thread-scope.js';

const plans = schema.outcomePlans,
  cases = schema.outcomeCases;
const key = z.string().trim().min(1).max(160);
const state = z.enum(['draft', 'active', 'paused', 'archived']);
export const outcomeDefinition = z
  .strictObject({
    start: z.enum(['first', 'activity', 'segment', 'question', 'workflow']),
    startSegment: z.uuid().optional(),
    startActivity: key.optional(),
    startSource: key.optional(),
    rule: z.uuid().optional(),
    workflow: key.optional(),
    goal: z.enum(['contribution', 'activity', 'segment', 'reply', 'team_reply']),
    goalActivity: key.optional(),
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
  })
  .superRefine((q, c) => {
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
      (q.goal === 'team_reply' && q.start !== 'question') ||
      (q.goal === 'segment' && q.start === 'segment' && q.goalSegment === q.startSegment)
    )
      c.addIssue({
        code: 'custom',
        message: 'Choose a compatible goal distinct from the starting event.',
      });
  });
type Definition = z.infer<typeof outcomeDefinition>;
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
  activities: z.array(option),
  sources: z.array(option),
});
export async function listOutcomePlans(tx: TenantTx, admin: boolean, days = 60, summary = true) {
  const all = await tx.select().from(plans).orderBy(desc(plans.createdAt)).limit(500);
  const options = async (stmt: SQL) => (await tx.execute<{ id: string; name: string }>(stmt)).rows;
  const visible = all
    .filter((p) => admin || (!p.definition.follow && p.definition.start !== 'workflow'))
    .map(view);
  return {
    plans: visible,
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
    workflows: admin
      ? await options(
          sql`select id,name from (select distinct on(subscription_id) subscription_id id,plan->>'name' as name,enabled from workflow_definitions order by subscription_id,revision desc) w where enabled`,
        )
      : [],
    activities: await options(
      sql`select distinct type id,type as name from (select type from activity_events where workspace_id=${tx.workspaceId} order by occurred_at desc limit 5000) a order by name`,
    ),
    sources: await options(
      sql`select distinct kind::text id,kind::text as name from connections where status='active' order by name`,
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
    if (
      !has(opts.segments, d.goalSegment) ||
      !has(opts.segments, d.startSegment) ||
      !has(opts.rules, d.rule) ||
      !has(opts.workflows, d.workflow) ||
      !has(opts.workflows, d.follow) ||
      d.audience.some((x) => !has(x.type === 'tag' ? opts.tags : opts.segments, x.id))
    )
      return unavailable();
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
  const [p] = await tx
    .update(plans)
    .set({
      ...values,
      revision: old.revision + Number(changed),
      since: changed || (old.state !== 'active' && q.state === 'active') ? new Date() : old.since,
    })
    .where(eq(plans.id, q.id))
    .returning();
  return p ? view(p) : unavailable();
}

// Same first-across-identities predicate as Home. Do not replay historical imports.
export async function enrolActivities(tx: TenantTx, ids: string[]) {
  if (!ids.length) return;
  const { rows } = await tx.execute<{ id: string; definition: Definition }>(
    sql`select id,definition from outcome_plans where state='active' and definition->>'start' in ('first','activity')`,
  );
  if (!rows.length) return;
  const settings = await getWorkspaceSettings(tx);
  for (const p of rows) {
    const d = p.definition;
    const outside = isOutsideCommunitySql(settings, sql`i.member_id`);
    const predicate =
      d.start === 'first'
        ? await firstContributionSql(tx, settings, outside)
        : sql`a.type=${d.startActivity} and not ${outside}`;
    await tx.execute(sql`select enrol_outcome(p,i.member_id,e.id,a.id,a.connection_id,a.occurred_at)
 from outcome_plans p join activity_events a on a.workspace_id=p.workspace_id
 join identities i on i.id=a.identity_id join outbound_events e on e.workspace_id=a.workspace_id and e.activity_id=a.id::text and e.topic='activity.created'
 where p.id=${p.id} and p.state='active' and a.id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)
 and ${predicate} ${d.startSource ? sql`and i.source_kind=${d.startSource}` : sql``}
 and ${notErasedIdentitySql(sql`i.id`)} order by a.occurred_at,a.id`);
  }
}
export const previewOutcomeInput = z.strictObject({ definition: outcomeDefinition });
export const outcomePreview = z.object({
  candidates: z.number().nullable(),
  eligible: z.number().nullable(),
  note: z.string(),
});
export async function previewOutcome(
  tx: TenantTx,
  { definition: d }: z.infer<typeof previewOutcomeInput>,
) {
  const unknown = {
    candidates: null,
    eligible: null,
    note: 'Tracking starts with new matches. Historical membership cannot be verified for this selection.',
  };
  if (d.audience.length || d.start === 'workflow') return unknown;
  const settings = await getWorkspaceSettings(tx);
  const start =
    d.start === 'segment'
      ? sql`select member_id,entered_at at_time from segment_memberships where segment_id=${d.startSegment}`
      : d.start === 'question'
        ? sql`select i.member_id,r.created_at at_time from deliveries r join activity_events a on a.id=r.activity_id join identities i on i.id=a.identity_id where r.rule_id=${d.rule}`
        : sql`select i.member_id,a.occurred_at at_time from activity_events a join identities i on i.id=a.identity_id where a.workspace_id=${tx.workspaceId} and a.occurred_at>=now()-interval '60 days' and ${d.start === 'first' ? await firstContributionSql(tx, settings) : sql`a.type=${d.startActivity}`} ${d.startSource ? sql`and i.source_kind=${d.startSource}` : sql``}`;
  const [result] = (
    await tx.execute<{
      candidates: number;
      eligible: number;
    }>(sql`with matches as (select * from (${start}) q where at_time>=now()-interval '60 days' and not ${isOutsideCommunitySql(settings, sql`q.member_id`)} limit 5001)
 select count(*)::int candidates,count(${d.once && d.start !== 'question' ? sql`distinct member_id` : sql`*`}) filter(where ${d.goal === 'segment' ? sql`not exists(select from segment_memberships s where s.segment_id=${d.goalSegment} and s.member_id=m.member_id and s.entered_at<=m.at_time and (s.left_at is null or s.left_at>m.at_time))` : sql`true`})::int eligible from matches m`)
  ).rows;
  if (!result || result.candidates > 5000)
    return { ...unknown, note: 'More than 5,000 matches. Narrow the audience to preview.' };
  return {
    ...result,
    note: 'Estimate using the last 60 days. Saving does not send messages or enrol past matches.',
  };
}

// Evaluate once at the deadline. Recheck missing evidence after one and
// seven days, so the cost does not scale with the observation window.
export async function evaluateOutcomes(tx: TenantTx, limit = 200) {
  const { rows } = await tx.execute<{ id: string }>(
    sql`select id from outcome_cases where workspace_id=${tx.workspaceId} and next_check<=now() order by next_check,id limit ${limit} for update skip locked`,
  );
  if (!rows.length) return 0;
  const settings = await getWorkspaceSettings(tx);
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

  await tx.execute(sql`with due as materialized (
 select c.*,definition->>'goal' goal,definition->>'source' source from outcome_cases c
 where id in (select jsonb_array_elements_text(${JSON.stringify(rows.map((r) => r.id))}::jsonb)::uuid) and member_id is not null
 ), decisions as materialized (
 select c.id,x.ref,x.at_time,case
 when c.deadline>now() then 'pending'
 when x.ref is not null then 'met'
 when c.goal='segment' then case when exists(select from segments where id=(c.definition->>'goalSegment')::uuid and deleted_at is null and evaluated_at>=c.deadline and definition_version=(c.definition->>'segmentVersion')::int) then 'missed' else 'incomplete' end
 when coalesce((select bool_and(k.status='active' and exists(select from ingest_runs r where r.connection_id=k.id and r.status='succeeded' and r.finished_at>=c.deadline))
 from connections k where case when c.goal='team_reply' then k.id=c.connection_id
 when c.source is not null then k.kind::text=c.source
 else exists(select from identities i where i.member_id=c.member_id and i.source_kind=k.kind) end),false) then 'missed'
 else 'incomplete' end decision,alert.posted_at
 from due c left join deliveries alert on c.definition->>'start'='question' and alert.id=c.anchor_id and alert.status='sent'
 left join lateral (
 select * from (
 select m.id ref,m.entered_at at_time from segment_memberships m join segments s on s.id=m.segment_id
 where c.goal='segment' and m.member_id=c.member_id and m.segment_id=(c.definition->>'goalSegment')::uuid
 and s.deleted_at is null and s.definition_version=(c.definition->>'segmentVersion')::int
 and (m.entered_at>c.created_at and not exists(select 1 from activity_events anchor where anchor.id=c.activity_id and anchor.xmin=m.xmin)) and m.entered_at>c.started_at and m.entered_at<=least(c.deadline,now())
 and (m.kind='filter' and coalesce(m.entered_reason->>'by','') not like 'segment.%' or m.kind='explicit' and (c.definition->>'manual')::boolean)
 union all
 select a.id,a.occurred_at from identities i join activity_events a on a.identity_id=i.id and a.workspace_id=c.workspace_id
 where c.goal not in ('segment','team_reply') and i.member_id=c.member_id
 and a.occurred_at>c.started_at and a.occurred_at<=least(c.deadline,now()) and a.id is distinct from c.activity_id
 and (c.source is null or i.source_kind::text=c.source) and ${notErasedIdentitySql(sql`i.id`)}
 and case c.goal when 'activity' then a.type=c.definition->>'goalActivity'
 when 'reply' then ${reply} and exists(select 1 from lateral (
 select root.type,author.member_id from activity_events root join identities author on author.id=root.identity_id
 where root.thread_ref=a.thread_ref and ${sameThread} and root.occurred_at<a.occurred_at and ${initiatedByMemberSql(sql`root.type`)}
 order by root.occurred_at,root.id limit 1) q where q.member_id<>c.member_id and q.type in (${questions}))
 else ${initiatedByMemberSql()} end
 union all
 select a.id,a.occurred_at from activity_events root join activity_events a on a.thread_ref=root.thread_ref and ${sameThread}
 join identities i on i.id=a.identity_id
 where c.goal='team_reply' and root.id=c.activity_id and a.occurred_at>c.started_at and a.occurred_at<=least(c.deadline,now())
 and i.member_id<>c.member_id and ${reply} and ${isTeamMemberSql(settings, sql`i.member_id`)} and ${notErasedIdentitySql(sql`i.id`)}
 ) evidence order by at_time,ref limit 1
 ) x on true
 )
 update outcome_cases c set state=d.decision,observed_id=d.ref,observed_at=d.at_time,
 reason=case when d.decision='incomplete' then 'Coverage or segment history unavailable' end,
 action_at=coalesce(c.action_at,d.posted_at), action_state=case when d.posted_at is not null then 'sent' else c.action_state end,
 updated_at=clock_timestamp(),next_check=case when c.deadline>now() then c.deadline
 when d.decision='met' then null
 when c.deadline>now()-interval '1 day' then c.deadline+interval '1 day'
 when c.deadline>now()-interval '7 days' then c.deadline+interval '7 days' end
 from decisions d where c.id=d.id`);
  return rows.length;
}

export const outcomeReportInput = z.strictObject({
  id: z.uuid(),
  days: z.int().min(1).max(730).optional(),
  revision: z.int().positive().optional(),
  member: z.uuid().optional(),
  state: z.enum(['met', 'missed', 'incomplete', 'pending', 'excluded']).optional(),
  ...pageInput,
});

export const outcomeReportOutput = z.object({
  revision: z.number(),
  revisions: z.array(z.number()),
  definition: outcomeDefinition,
  counts,
  previous: counts,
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
    }),
  ),
  next: z.string().nullable(),
});
export async function outcomeReport(
  tx: TenantTx,
  q: z.infer<typeof outcomeReportInput>,
  admin: boolean,
  showNames = false,
) {
  const [p] = await tx.select().from(plans).where(eq(plans.id, q.id));
  if (!p) return unavailable();
  const revision = q.revision ?? p.revision;
  const scope = sql`plan_id=${p.id} and revision=${revision} and member_id is not null`;
  const d =
    revision === p.revision
      ? p.definition
      : (await tx.select().from(cases).where(scope).limit(1))[0]?.definition;
  if (
    !d ||
    (!admin &&
      (p.definition.follow ||
        p.definition.start === 'workflow' ||
        d.follow ||
        d.start === 'workflow'))
  )
    return unavailable();
  const stats = async (window: SQL) =>
    counts.parse(
      (
        await tx.execute(sql`select count(*) filter(where state='met')::int met,
 count(*) filter(where state='missed')::int missed,count(*) filter(where state='pending')::int pending,
 count(*) filter(where state='excluded')::int excluded,count(*) filter(where state='incomplete')::int incomplete,
 count(*) filter(where action_at<=deadline)::int acted,count(*) filter(where action_at<observed_at)::int before
 from outcome_cases where ${scope} and ${window}`)
      ).rows[0],
    );
  const recent = sql`started_at>=now()-make_interval(days=>${q.days ?? 60}::int)`;
  const entries = await tx
    .select()
    .from(cases)
    .where(
      and(
        scope,
        recent,
        q.member ? eq(cases.memberId, q.member) : undefined,
        q.state ? eq(cases.state, q.state) : undefined,
        q.cursor
          ? sql`(started_at,id)<(select started_at,id from outcome_cases where id=${q.cursor} and ${scope})`
          : undefined,
      ),
    )
    .orderBy(desc(cases.startedAt), desc(cases.id))
    .limit(q.limit + 1);
  const names = new Map<string, string>(
    showNames && entries.length
      ? (
          await tx.execute<{ id: string; name: string }>(
            sql`select member_id id,coalesce(attrs->>'name',attrs->>'handle') as name from member_profiles where member_id in(select jsonb_array_elements_text(${JSON.stringify(entries.map((e) => e.memberId))}::jsonb)::uuid)`,
          )
        ).rows.map((r) => [r.id, r.name] as const)
      : [],
  );
  return {
    definition: outcomeDefinition.parse(
      Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'segmentVersion')),
    ),
    revision,
    revisions: [
      p.revision,
      ...(
        await tx.execute<{ revision: number }>(
          sql`select distinct revision from outcome_cases where plan_id=${p.id} and member_id is not null and revision<${p.revision} and (${admin} or (not (definition ? 'follow') and definition->>'start'<>'workflow')) order by revision desc limit 100`,
        )
      ).rows.map((r) => r.revision),
    ],
    counts: await stats(recent),
    previous: await stats(
      sql`started_at>=now()-make_interval(days=>${(q.days ?? 60) * 2}::int) and not (${recent})`,
    ),
    entries: entries.slice(0, q.limit).map((e) => ({
      id: e.id,
      member: e.memberId ?? unavailable(),
      name: names.get(e.memberId ?? '') ?? null,
      start: e.startedAt.toISOString(),
      deadline: e.deadline.toISOString(),
      state: e.state,
      reason: e.reason,
      observed: e.observedAt?.toISOString() ?? null,
      action: e.actionState,
      actionAt: e.actionAt?.toISOString() ?? null,
    })),
    next: entries.length > q.limit ? (entries[q.limit - 1]?.id ?? null) : null,
  };
}
