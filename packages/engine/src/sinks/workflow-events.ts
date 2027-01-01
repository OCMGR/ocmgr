/** Run transitions and outreach have no activity_events or outbound_events row.
 * Both walks use the same source keys, including a separate key for every
 * evidence transition (a state can recur after an intervening change). */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { subjectHolders } from '../community-action-holders.js';
import { erasedGuard } from '../erasedGuard.js';
import { instantKey } from '../instant.js';
import { resolveMemberIds } from '../member-resolution.js';
import { audience, rearmableActivityDelivery } from './activity-backfill.js';
import { identifyBeforeEvents } from './analytics-tests.js';
import { insertSinkDeliveries, type PendingSinkDelivery } from './queue.js';
import { deterministicId, SINK_SWEEP_BATCH, type SinkRow, sinks } from './shared.js';

const kinds = [
  'welcome',
  'invitation',
  'thanks',
  'resource',
  'contact',
  'profile_sync',
  'team_card',
];
const states = ['proposed', 'approved', 'declined', 'attempted', 'succeeded', 'failed', 'unknown'];
const finals = ['completed', 'failed', 'skipped'];
export const workflowTypes = new Set([
  ...['started', ...finals].map((state) => `workflow.${state}`),
  ...kinds.flatMap((kind) => states.map((state) => `outreach.${kind}.${state}`)),
]);

export type WorkflowPosition = {
  phase: 'runs' | 'outreach';
  action?: string;
  time?: string;
  id?: string;
};
type Source = {
  id: string;
  stamp: string;
  name: string | null;
  service: string | null;
  state: string;
  finals?: Record<string, number> | null;
  action_id?: string;
  kind?: string;
  previous?: string | null;
};
const definition = sql`f.plan->>'name' as name, coalesce(f.plan->>'agent',
  case when d.tenant='routine' then 'Claude' when d.id is not null then 'Agent' end) as service`;

// Resolve the source afresh at selection and claim. Neither the triggering
// event's member nor the evidence writer's member follows an account split.
export async function workflowHolders(
  tx: TenantTx,
  phase: WorkflowPosition['phase'],
  ids: string[],
) {
  const result = new Map<string, string>();
  if (!ids.length) return result;
  if (phase === 'outreach') {
    const { rows } = await tx.execute<{ action: string; stored: string }>(sql`
      select s.action_id as action, min(s.member_id::text) as stored
      from community_action_subjects s join community_actions a on a.id = s.action_id
      where s.workspace_id = ${tx.workspaceId}::uuid and s.action_id = any(${sql.param(ids)}::uuid[])
      group by s.action_id having count(*) = 1 and count(s.member_id) = 1`);
    const holders = await subjectHolders(tx, rows);
    for (const { action, stored } of rows) {
      const holder = holders.get(`${action}:${stored}`);
      if (holder) result.set(action, holder);
    }
  } else {
    const { rows } = await tx.execute<{ id: string; member: string | null }>(sql`
      select r.id, case when e.activity_id is null then public.workflow_subject(d)
        else i.member_id end as member
      from workflow_runs r join workflow_dispatches d on d.id = r.dispatch_id
      left join outbound_events e on e.id = case when pg_input_is_valid(d.event_key,'uuid') then d.event_key::uuid end
      left join activity_events a on a.id = case when pg_input_is_valid(e.activity_id,'uuid') then e.activity_id::uuid end
      left join identities i on i.id = a.identity_id
      where r.id = any(${sql.param(ids)}::uuid[]) and e.redacted_at is null`);
    const holders = await resolveMemberIds(
      tx,
      rows.flatMap((r) => (r.member ? [r.member] : [])),
      'omit',
    );
    const erased = await erasedGuard(tx, holders.values(), 'drop');
    for (const { id, member } of rows) {
      const holder = member && holders.get(member);
      if (holder && !erased.has(holder)) result.set(id, holder);
    }
  }
  return result;
}

export const strippedWorkflowEvent = sql`analytics_event - '{runId,actionId,workflowName,service}'::text[]`;

function outreachTime(time: string, id: string) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(time)) return sql`${time}::timestamptz`;
  // Older cursors used the previous session's DateStyle. Evidence timestamps
  // are immutable, so recover the exact bound instead of guessing its format.
  return sql`(select created_at from community_action_evidence where id=${id}::uuid)`;
}

function finalTimes(run?: string) {
  // Older runs have only updated_at. A captured transition takes precedence
  // even if it falls outside this backfill, so merge before filtering.
  const times = sql`case when r.state = any(${sql.param(finals)}::text[])
    then jsonb_build_object(r.state, extract(epoch from r.updated_at)*1000)
    else '{}'::jsonb end || coalesce(r.sink_finals, '{}'::jsonb)`;
  if (!run) return times;
  // Live delivery owns only the transitions it captured. An uncaptured one is
  // sent here or never, and updated_at can move after the run has finished.
  // Compare at PostgreSQL precision before rounding to vendor milliseconds.
  return sql`(select jsonb_object_agg(key,value) from jsonb_each(${times})
    where (coalesce(r.sink_finals, '{}'::jsonb) -> key) is null
      or value::numeric <= extract(epoch from ${run}::timestamptz)*1000)`;
}

// Page the raw rows even when every subject is absent or outside the audience.
// A backfill can include a still-marked row. The sink lock serializes it
// with the sweep and the delivery key fences retries in either order.
async function readPage(
  tx: TenantTx,
  pos: WorkflowPosition,
  size: number,
  marked: boolean,
  run?: string,
) {
  const runs = pos.phase === 'runs';
  // Backfills use workflow_runs_workspace_ref and action_evidence_time.
  // Only the marked path needs new indexes, both partial.
  const after = runs
    ? pos.id
      ? sql`and r.id > ${pos.id}::uuid`
      : sql``
    : pos.action && pos.time && pos.id
      ? sql`and (r.action_id,r.created_at,r.id) >
      (${pos.action}::uuid,${outreachTime(pos.time, pos.id)},${pos.id}::uuid)`
      : sql``;
  const order = marked
    ? sql`r.created_at,r.id`
    : runs
      ? sql`r.id`
      : sql`r.action_id,r.created_at,r.id`;
  const window = sql`where r.workspace_id = ${tx.workspaceId}::uuid
   ${marked ? sql`and r.sink_due` : sql``}
   ${run ? sql`and r.created_at <= ${run}::timestamptz` : sql``}
   ${after}
   order by ${order} limit ${size} ${marked ? sql`for update of r skip locked` : sql``}`;
  const page = (
    await tx.execute<Source>(
      runs
        ? sql`
    select r.id,${instantKey(sql`r.created_at`)} stamp,r.state,${finalTimes(run)} finals,
      ${definition}
    from workflow_runs r join workflow_dispatches d on d.id=r.dispatch_id
    left join workflow_definitions f on f.id=d.definition_id ${window}`
        : sql`select r.id,${instantKey(sql`r.created_at`)} stamp,r.state,r.action_id,a.kind,${definition},
      (select e.state from community_action_evidence e
        where e.workspace_id=r.workspace_id and e.action_id=r.action_id
          and (e.created_at,e.id)<(r.created_at,r.id) order by e.created_at desc,e.id desc limit 1) previous
    from community_action_evidence r join community_actions a on a.id=r.action_id
    left join workflow_runs w on w.id=a.run_id
    left join workflow_dispatches d on d.id=w.dispatch_id
    left join workflow_definitions f on f.id=d.definition_id ${window}`,
    )
  ).rows;
  const holders = await workflowHolders(
    tx,
    pos.phase,
    page.map((r) => r.action_id ?? r.id),
  );
  type Event = NonNullable<PendingSinkDelivery['analyticsEvent']>;
  const sources: { event: Event; id: string; member: string }[] = [];
  for (const r of page) {
    const member = holders.get(r.action_id ?? r.id);
    if (!member) continue;
    const add = (type: string, time: number) => {
      if (!workflowTypes.has(type)) return;
      sources.push({
        id: deterministicId('datum-workflow', r.id, type),
        member,
        event: {
          workflow: true,
          type,
          time,
          ...(r.action_id ? { actionId: r.action_id } : { runId: r.id }),
          ...(r.name ? { workflowName: r.name } : {}),
          ...(r.service ? { service: r.service } : {}),
        },
      });
    };
    if (r.action_id) {
      if (r.previous !== r.state) add(`outreach.${r.kind}.${r.state}`, Date.parse(r.stamp));
    } else {
      add('workflow.started', Date.parse(r.stamp));
      for (const [state, time] of Object.entries(r.finals ?? {}).sort((a, b) => a[1] - b[1]))
        add(`workflow.${state}`, Math.floor(time));
    }
  }
  return { page, sources };
}

async function selectEvents(
  tx: TenantTx,
  sink: SinkRow,
  sources: Awaited<ReturnType<typeof readPage>>['sources'],
  predicate: SQL,
  backfill: boolean,
) {
  const rows: PendingSinkDelivery[] = [];
  const rearm: { id: string; member_id: string }[] = [];
  if (!sources.length) return { rows, rearm };
  const selected = (
    await tx.execute<{ id: string; existing: boolean }>(sql`
   select pge.id,d.id is not null as existing
   from unnest(${sql.param(sources.map((s) => s.id))}::uuid[],${sql.param(sources.map((s) => s.member))}::uuid[]) pge(id,member_id)
   join members m on m.id=pge.member_id left join member_profiles p on p.member_id=m.id
   left join sink_deliveries d on d.sink_id=${sink.id}::uuid and d.event_id=pge.id
   where (${predicate}) and (d.id is null ${backfill ? sql`or (d.analytics_event ?| '{runId,actionId}'::text[] and ${rearmableActivityDelivery('d', sql`m.id`)})` : sql``})`)
  ).rows;
  const eligible = new Map(selected.map((s) => [s.id, s.existing]));
  for (const { id, member, event } of sources) {
    if (!eligible.has(id)) continue;
    if (eligible.get(id)) rearm.push({ id, member_id: member });
    else
      rows.push({
        sinkId: sink.id,
        eventId: id,
        subjectKind: 'member',
        subjectId: member,
        memberId: member,
        action: 'upsert',
        usageBackfill: backfill,
        ...(sink.kind === 'warehouse' ? { farId: id } : {}),
        analyticsEvent: {
          ...event,
          ...(sink.config.event_format === 'descriptive' ? { format: 'descriptive' as const } : {}),
        },
      });
  }
  return { rows, rearm };
}

export async function workflowPage(
  tx: TenantTx,
  sink: SinkRow,
  pos: WorkflowPosition,
  size: number,
  predicate: SQL,
  run?: string,
) {
  const { page, sources } = await readPage(tx, pos, size, false, run);
  const tail = page.at(-1);
  const next: WorkflowPosition | undefined = tail
    ? {
        phase: pos.phase,
        id: tail.id,
        time: tail.stamp,
        ...(tail.action_id ? { action: tail.action_id } : {}),
      }
    : pos.phase === 'runs'
      ? { phase: 'outreach' }
      : undefined;
  return { ...(await selectEvents(tx, sink, sources, predicate, true)), next };
}

export async function previewWorkflowEvents(
  tx: TenantTx,
  sink: SinkRow,
  predicate: SQL,
  members?: Set<string>,
) {
  let count = 0;
  let pos: WorkflowPosition | undefined = { phase: 'runs' };
  while (pos && sink.config.workflow_events === true) {
    const page = await workflowPage(tx, sink, pos, 500, predicate);
    count +=
      page.rows.filter((r) => !members || members.has(r.subjectId)).length +
      page.rearm.filter((r) => !members || members.has(r.member_id)).length;
    pos = page.next;
  }
  return count;
}

export async function sweepWorkflowEvents(
  tx: TenantTx,
  limit = SINK_SWEEP_BATCH,
  log?: (message: string, fields: { sinkId: string }) => void,
) {
  const waiting =
    await tx.execute(sql`select 1 where exists(select from workflow_runs where workspace_id=${tx.workspaceId} and sink_due)
   or exists(select from community_action_evidence where workspace_id=${tx.workspaceId} and sink_due)`);
  if (!waiting.rows.length) return { created: [], more: false };
  await lockWorkspace(tx, 'shared');
  const live = await tx
    .select()
    .from(sinks)
    .where(
      and(
        eq(sinks.enabled, true),
        isNull(sinks.deletedAt),
        eq(sinks.subject, 'activity'),
        sql`${sinks.config}->>'workflow_events'='true'`,
      ),
    )
    .orderBy(sinks.id)
    .for('key share');
  const runs = await readPage(tx, { phase: 'runs' }, limit, true);
  const outreach = await readPage(tx, { phase: 'outreach' }, limit, true);
  const sources = [...runs.sources, ...outreach.sources];
  const rows: PendingSinkDelivery[] = [];
  for (const sink of live) {
    let predicate: SQL;
    try {
      predicate = await audience(tx, sink);
    } catch {
      log?.('sink: workflow audience unavailable', { sinkId: sink.id });
      continue;
    }
    const { rows: pending } = await selectEvents(tx, sink, sources, predicate, false);
    rows.push(
      ...(sink.kind === 'analytics' ? await identifyBeforeEvents(tx, sink, pending) : pending),
    );
  }
  const created = await insertSinkDeliveries(tx, rows);
  for (const [table, marked] of [
    [schema.workflowRuns, runs.page],
    [schema.communityActionEvidence, outreach.page],
  ] as const)
    if (marked.length)
      await tx
        .update(table)
        .set({ sinkDue: false })
        .where(
          inArray(
            table.id,
            marked.map((r) => r.id),
          ),
        );
  return { created, more: runs.page.length === limit || outreach.page.length === limit };
}
