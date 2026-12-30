import { createHash } from 'node:crypto';
import { RequestRefusedError } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import {
  fillDeliveryMemberNames,
  OUTCOME_STARTED_TRIGGER,
  ROUTINE_OUTCOME_EVENT_PREFIX,
} from '@ocmgr/events';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { attentionVisibility } from './attention.js';
import { subjectHolders } from './community-action-holders.js';
import { parseInstantBound } from './instant.js';
import { JOURNEY_KIND, journeyState } from './journey-progress.js';
import { resolveMemberIds } from './member-resolution.js';
import { checkOperations, type OperationsAccess, pageInput } from './operations-access.js';
import { trimmedTextSql } from './trim-sql.js';

const type = z.enum(['run', 'pending_dispatch', 'provider_execution']);
const status = z.enum([
  'running',
  'stalled',
  'waiting',
  'failed',
  'completed',
  'skipped',
  'unknown',
  'no_update',
]);
const origin = z.enum(['datum', 'slack', 'tightknit']);
export const automationQuery = z.strictObject({
  limit: pageInput.limit,
  id: z.uuid().optional(),
  cursor: z.string().max(600).optional(),
  origin: origin.optional(),
  state: status.optional(),
  workflow_id: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  workflow: z.string().trim().min(1).max(128).optional(),
  executor: z.string().trim().min(1).max(256).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
});
const row = z.object({
  id: z.uuid(),
  type,
  origin,
  state: status,
  at: z.string(),
  name: z.string(),
  executor: z.string(),
  workflow_id: z.string(),
  evidence: z.enum(['agent_report', 'delivery', 'provider']),
  revision: z.number().nullable(),
  step: z.string().nullable(),
  progress: z
    .object({ done: z.int(), total: z.int() })
    .nullable()
    .describe('Milestones finished out of those the journey has now. Tightknit journeys only.'),
  subject: z.string().nullable(),
  trigger: z.string().nullable(),
  delivery: z.string().nullable(),
  received_at: z.string().nullable(),
  reason: z.string().nullable(),
  attention: z.object({ id: z.uuid(), kind: z.string() }).nullable(),
  receipt: z.string().nullable(),
  session_url: z.string().nullable(),
});
export const automationPage = z.object({ runs: z.array(row), nextCursor: z.string().nullable() });
const cursor = z.tuple([z.string(), z.iso.datetime({ offset: true }), type, z.uuid()]);
// Match workflow.binding on reads. A write-only paired key never inherits list access.
export async function listAutomations(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof automationQuery>,
) {
  checkOperations();
  const { limit, cursor: token, ...filters } = q;
  const key = createHash('sha256')
    .update(JSON.stringify([tx.workspaceId, a, filters]))
    .digest('hex');
  let after: z.infer<typeof cursor> | undefined;
  if (token)
    try {
      after = cursor.parse(JSON.parse(Buffer.from(token, 'base64url').toString()));
      if (after[0] !== key) throw new Error();
    } catch {
      throw new RequestRefusedError('USAGE', 'Invalid automation cursor.');
    }
  const branches: SQL[] = [];
  const take = limit + 1;
  function add(t: z.infer<typeof type>, source: SQL) {
    const checks: SQL[] = [sql`true`];
    if (q.id) checks.push(sql`id=${q.id}`);
    if (q.state) checks.push(sql`state=${q.state}`);
    if (q.workflow_id) checks.push(sql`workflow_id=${q.workflow_id}`);
    if (q.workflow) checks.push(sql`name=${q.workflow}`);
    if (q.executor) checks.push(sql`executor=${q.executor}`);
    if (q.since) checks.push(sql`stamp>=${parseInstantBound('since', q.since)}::timestamptz`);
    if (q.until)
      checks.push(sql`stamp<${parseInstantBound('since', q.until, 'until')}::timestamptz`);
    if (after)
      checks.push(
        t === after[2]
          ? sql`(stamp,id)<(${after[1]}::timestamptz,${after[3]}::uuid)`
          : t < after[2]
            ? sql`stamp<=${after[1]}::timestamptz`
            : sql`stamp<${after[1]}::timestamptz`,
      );
    branches.push(
      sql`(select *,${t}::text as type from (${source}) x where ${sql.join(checks, sql` and `)} order by stamp desc,id desc limit ${take})`,
    );
  }
  if (!q.origin || q.origin === 'datum') {
    // The demo reads runs set up with an API key, without their session or receipt
    // links. Another visitor's own agent stays private.
    const shared = a.demo && !a.owner ? sql`f.principal like 'api:%'` : sql`false`;
    const allowed =
      a.owner || a.operator
        ? sql`true`
        : sql`${shared} or f.principal=${a.principal} and (${a.human} or f.client_id=${a.client}) and not(f.plan ? 'webhook_key') and exists(
 select 1 from mcp_subscriptions s where s.id=d.destination_id and s.principal=f.principal and coalesce(s.client_id,'')=f.client_id and s.expires_at>now() and mcp_subscription_authorized(s.id))`;
    const common = sql`'datum'::text origin,encode(sha256(convert_to(f.workspace_id::text||':datum:'||f.subscription_id,'UTF8')),'hex') workflow_id,f.plan->>'name' as name,coalesce(f.plan->>'agent',case when d.tenant='routine' then 'Claude' else 'Agent' end) executor,
 d.id dispatch,d.event_key,d.destination_id,d.tenant,c.member_id direct,b.topic,coalesce(b.state,c.status) delivery,
 to_char(coalesce(b.last_at,c.consumed_at,case when c.status='success' then c.finished_at end) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') received_at,
 f.revision,case when not (${shared}) then coalesce(b.id::text,c.id) end receipt,${a.human || a.operator ? sql`case when ${shared} then null when c.session_url ~ '^https://chatgpt[.]com/c/[a-zA-Z0-9_-]{1,128}$' then c.session_url when c.session_url ~ '^https://claude[.]ai/code/session_[A-Za-z0-9_-]{1,200}$' then c.session_url end` : sql`null::text`} session_url`;
    const tables = sql`join workflow_definitions f on f.id=d.definition_id
 left join outbox_deliveries b on b.workspace_id=d.workspace_id and b.tenant=d.tenant and b.destination_id=d.destination_id and b.event_key=d.event_key
 left join routine_deliveries c on d.tenant='routine' and c.id=d.transport_id and c.destination_id=d.destination_id
 where d.created_at>now()-interval '14 days' and (${allowed})`;
    if (q.state !== 'no_update')
      add(
        'run',
        sql`select r.id,r.created_at stamp,r.state,${common}
 from workflow_runs r join workflow_dispatches d on d.id=r.dispatch_id ${tables}`,
      );
    if (!q.state || q.state === 'no_update')
      add(
        'pending_dispatch',
        sql`select d.id,d.created_at stamp,'no_update'::text state,${common}
 from workflow_dispatches d ${tables} and d.state='no_update' and d.latest_run is null and (b.state='received' or c.status='success')
 and not exists(select 1 from workflow_runs r where r.dispatch_id=d.id)`,
      );
  }
  if (!q.origin || q.origin === 'slack')
    add(
      'provider_execution',
      sql`select a.id,a.occurred_at stamp,
 case a.state when 'succeeded' then 'completed' when 'failed' then 'failed' else 'unknown' end state,'slack'::text origin,encode(sha256(convert_to(a.workspace_id::text||':slack:'||a.client_id,'UTF8')),'hex') workflow_id,
 ${a.human ? sql`coalesce(${trimmedTextSql(sql`left(c.name,128)`)},'Slack workflow')` : sql`'Slack workflow'::text`} name,
 'Slack'::text executor,null::uuid dispatch,null::text event_key,null::text destination_id,null::text tenant,null::uuid direct,null::text topic,null::text delivery,null::text received_at,null::int revision,null::text receipt,null::text session_url
 from community_actions a join community_action_subjects s on s.action_id=a.id and s.role='execution'
 ${a.human ? sql`left join connections c on c.id::text=a.client_id` : sql.empty()}
 where a.principal='workspace' and a.kind='slack_workflow'`,
    );
  // Only a completed journey has a final state. The rest are worked out as read.
  const journeys = {
    running: sql`and a.state='attempted'`,
    stalled: sql`and a.state='attempted'`,
    completed: sql`and a.state='succeeded'`,
  } as Partial<Record<string, SQL>>;
  if ((!q.origin || q.origin === 'tightknit') && (!q.state || journeys[q.state]))
    add(
      'provider_execution',
      sql`select a.id,a.occurred_at stamp,${journeyState} state,'tightknit'::text origin,encode(sha256(convert_to(a.workspace_id::text||':tightknit:'||w.id::text,'UTF8')),'hex') workflow_id,
 ${trimmedTextSql(sql`left(w.name,128)`)} name,'Tightknit'::text executor,null::uuid dispatch,null::text event_key,null::text destination_id,null::text tenant,s.member_id direct,null::text topic,null::text delivery,null::text received_at,null::int revision,null::text receipt,null::text session_url
 from community_actions a join community_action_subjects s on s.action_id=a.id and s.member_id is not null
 join provider_workflows w on w.id=a.provider_workflow_id join connections c on c.id=w.connection_id
 where a.principal='workspace' and a.kind=${JOURNEY_KIND} and a.progressed_at is not null ${(q.state && journeys[q.state]) ?? sql.empty()}`,
    );
  // Some states exist for one origin only.
  if (!branches.length) return { runs: [], nextCursor: null };
  // Both the trigger and the optional profile use the same send. Join
  // once on the bounded page, keeping the subscription check. The send
  // primary key includes the workspace, so a row can have at most one match.
  const showNames = a.human && (a.owner || !!a.demo);
  const rows = (
    await tx.execute<
      z.infer<typeof row> & { storedMember: string | null }
    >(sql`with page as materialized (
 -- Parse the UUID on the bounded page. In the join condition PostgreSQL
 -- can repeat the regex for every candidate send under stale statistics.
 select *, case when event_key ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then event_key::uuid end as event_uuid
 from (${sql.join(branches, sql` union all `)}) u order by stamp desc,type desc,id desc limit ${take})
 select p.*, null::text subject,
 -- Routine sends have no outbox receipt, and a receipt can predate its topic.
 coalesce(p.topic,
 (select case when p.event_key not like '%.commonroom' then e.topic else case e.topic when 'member.created' then 'commonroom.contact' when 'organisation.created' then 'commonroom.organization' when 'activity.created' then 'commonroom.activity' end end
 from outbound_events e where e.redacted_at is null and e.id=case when p.event_key ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}([.]commonroom)?$' then split_part(p.event_key,'.',1)::uuid end),
 case when ms.id is null then null when ms.member_id is null then 'organisation.sent' else 'member.sent' end,
 case when starts_with(p.event_key,'member_') then 'member.sent' when starts_with(p.event_key,'organisation_') then 'organisation.sent' when starts_with(p.event_key,${ROUTINE_OUTCOME_EVENT_PREFIX}) then ${OUTCOME_STARTED_TRIGGER} end) as trigger,
 ${
   showNames
     ? sql`coalesce(p.direct,
 (select (e.payload->>'member_id')::uuid from outbound_events e where e.id=p.event_uuid and e.redacted_at is null and e.payload->>'member_id' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'),
 ms.member_id)`
     : a.human
       ? sql`case when p.type='provider_execution' then p.direct end`
       : sql`null::uuid`
} as "storedMember",
 (select jsonb_build_object('id',id,'kind',kind) from attention_items where ${attentionVisibility(a)} and closed_at is null and id in (select item_id from issue_occurrences o where o.dispatch_id=p.dispatch and o.run_id=p.id and o.state='open') order by created_at desc limit 1) attention,
 (select s.detail->'steps'->-1->>'reason' from workflow_steps s where s.run_id=p.id and jsonb_array_length(s.detail->'steps')>0 order by s.created_at desc,s.id desc limit 1) reason,
 case p.type when 'provider_execution' then 'provider' when 'pending_dispatch' then 'delivery' else case when exists(select 1 from workflow_steps s where s.run_id=p.id and s.source='provider') and not exists(select 1 from workflow_steps s where s.run_id=p.id and s.source='reported') then 'provider' else 'agent_report' end end evidence,to_char(stamp at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
 case when type='run' then (select coalesce((select x->>'label' from jsonb_array_elements(f.plan->'steps') x where f.plan->>'agent' in ('ChatGPT','Zapier','n8n','Discourse') and x->>'key'=s.detail->'steps'->-1->>'key' limit 1),s.detail->'steps'->-1->>'key') from workflow_steps s join workflow_runs r on r.id=s.run_id join workflow_dispatches w on w.id=r.dispatch_id join workflow_definitions f on f.id=w.definition_id where s.run_id=p.id and jsonb_array_length(s.detail->'steps')>0 order by s.created_at desc,s.id desc limit 1)
 when p.origin='tightknit' then (select left(x->>'name',256) from community_action_evidence e join community_actions r on r.id=e.action_id join provider_workflows w on w.id=r.provider_workflow_id cross join lateral jsonb_array_elements(w.steps) x
 where e.action_id=p.id and e.source='milestone_completed' and x->>'id'=e.evidence_key order by e.created_at desc,e.id desc limit 1) end step,
 case when p.origin='tightknit' then (select jsonb_build_object('done',count(*) filter (where exists(select 1 from community_action_evidence e where e.action_id=p.id and e.source='milestone_completed' and e.evidence_key=x->>'id')),'total',count(*))
 from community_actions r join provider_workflows w on w.id=r.provider_workflow_id cross join lateral jsonb_array_elements(w.steps) x where r.id=p.id) end progress
 from page p
 left join agent_member_sends ms on ms.id=p.event_uuid and ms.subscription_id=p.destination_id
 order by p.stamp desc,p.type desc,p.id desc`)
  ).rows;
  const runs = rows.slice(0, limit);
  // A run read from a platform keeps the member id it was recorded against.
  const observed = runs.flatMap((r) =>
    r.origin === 'tightknit' && r.storedMember ? [{ action: r.id, stored: r.storedMember }] : [],
  );
  const holders = await subjectHolders(tx, observed);
  for (const r of runs)
    if (r.origin === 'tightknit' && r.storedMember)
      r.storedMember = holders.get(`${r.id}:${r.storedMember}`) ?? null;
  if (a.human)
    await fillDeliveryMemberNames(tx, tx.workspaceId, runs, (ids) =>
      resolveMemberIds(tx, ids, 'omit'),
    );
  const last = runs[limit - 1];
  return automationPage.parse({
    runs,
    nextCursor:
      last && rows.length > limit
        ? Buffer.from(JSON.stringify([key, last.at, last.type, last.id])).toString('base64url')
        : null,
  });
}
