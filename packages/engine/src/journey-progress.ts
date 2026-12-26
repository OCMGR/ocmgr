import { createHash } from 'node:crypto';
import { JourneyDefinition, JourneyProgress } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { erasedGuard } from './erasedGuard.js';

/** The kind of a run read from Tightknit: one member working through one journey. */
export const JOURNEY_KIND = 'tightknit_journey';

/**
 * Record progress through Tightknit journeys. One run per connection, journey
 * and Tightknit member: a member earns each milestone and journey once, so
 * there is nothing else to tell two runs apart. Tightknit reports no start, so
 * the run starts at the first thing the member finished.
 */
export async function writeJourneyProgress(
  tx: TenantTx,
  connection: string,
  connector: string,
  page: { journeys?: unknown; journeyProgress?: unknown },
) {
  const journeys = z
    .array(JourneyDefinition)
    .max(500)
    .parse(page.journeys ?? []);
  const progress = z
    .array(JourneyProgress)
    .max(100)
    .parse(page.journeyProgress ?? []);
  if (!journeys.length && !progress.length) return;
  if (process.env.OCMGR_WORKFLOWS === 'off')
    throw new Error('Community workflow reporting is disabled.');
  const [source] = await tx
    .select({ config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, connection))
    .for('share');
  if (connector !== 'tightknit' || source?.config.connector !== connector)
    throw new Error('Journey progress source mismatch.');

  if (journeys.length)
    await tx.execute(sql`
      insert into provider_workflows as w (connection_id,external_id,name,steps)
      select ${connection}::uuid,j.id,j.name,j.milestones
      from jsonb_to_recordset(${JSON.stringify(journeys)}::jsonb) as j(id text,name text,milestones jsonb)
      order by j.id
      on conflict (workspace_id,connection_id,external_id) do update
      set name=excluded.name,steps=excluded.steps
      where (w.name,w.steps) is distinct from (excluded.name,excluded.steps)`);
  if (!progress.length) return;

  const { identities } = schema;
  const people = await tx
    .select({ id: identities.externalId, member: identities.memberId })
    .from(identities)
    .where(
      and(
        eq(identities.connectionId, connection),
        inArray(identities.externalId, [...new Set(progress.map((p) => p.externalId))]),
      ),
    );
  const erased = await erasedGuard(
    tx,
    people.flatMap((p) => (p.member ? [p.member] : [])),
    'drop',
  );
  const members = new Map(
    people.flatMap((p) => (p.member && !erased.has(p.member) ? [[p.id, p.member] as const] : [])),
  );
  const rows = progress.flatMap((p) => {
    const member = members.get(p.externalId);
    if (!member) return [];
    return [
      {
        operation: createHash('sha256')
          .update(JSON.stringify([tx.workspaceId, connection, p.journeyId, p.externalId]))
          .digest('hex'),
        journey: p.journeyId,
        member,
        at: p.at,
        source: p.milestoneId ? 'milestone_completed' : 'journey_completed',
        key: p.milestoneId ?? p.journeyId,
      },
    ];
  });
  if (!rows.length) return;
  const facts = sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
    as f(operation text,journey text,member uuid,at timestamptz,source text,key text)`;
  const run = sql`a.workspace_id=${tx.workspaceId}::uuid and a.principal='workspace'
    and a.client_id=${connection} and a.kind=${JOURNEY_KIND}`;

  // A subject comes only with a new run, so a replay cannot bring back the
  // member of a run whose subject was erased.
  await tx.execute(sql`with fresh as (
    insert into community_actions(principal,client_id,operation_key,kind,state,evidence,occurred_at,provider_workflow_id)
    select 'workspace',${connection},f.operation,${JOURNEY_KIND},'attempted','confirmed',min(f.at),w.id
    from ${facts} join provider_workflows w on w.connection_id=${connection}::uuid and w.external_id=f.journey
    group by f.operation,w.id order by f.operation
    on conflict do nothing returning id,operation_key,occurred_at)
    insert into community_action_subjects(action_id,member_id,role,occurred_at)
    select distinct on (n.id) n.id,f.member,'subject',n.occurred_at
    from fresh n join ${facts} on f.operation=n.operation_key order by n.id`);
  // The account decides whose run this is, and a merge or split can have moved
  // it since. The new date says the id was right now, not when the run began.
  await tx.execute(sql`update community_action_subjects s
    set member_id=f.member,created_at=clock_timestamp()
    from (select distinct f.operation,f.member from ${facts}) f
    join community_actions a on ${run} and a.operation_key=f.operation
    where s.action_id=a.id and s.member_id is not null and s.member_id<>f.member`);
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into community_action_evidence(principal,client_id,action_id,source,evidence_key,state,created_at,member_id)
    select 'system','',a.id,f.source,f.key,'succeeded',f.at,f.member
    from ${facts} join community_actions a on ${run} and a.operation_key=f.operation
    join community_action_subjects s on s.action_id=a.id and s.member_id is not null
    on conflict do nothing returning action_id as id`);
  if (!inserted.rows.length) return;
  // Tightknit lists the newest first, so a later page can hold an earlier
  // milestone. Only the journey's own completion finishes a run.
  await tx.execute(sql`with seen as (
      select e.action_id,min(e.created_at) as began,bool_or(e.source='journey_completed') as done
      from community_action_evidence e
      where e.workspace_id=${tx.workspaceId}::uuid
        and e.action_id=any(${sql.param([...new Set(inserted.rows.map((r) => r.id))])}::uuid[])
      group by e.action_id),
    moved as (
      update community_actions a set occurred_at=seen.began,
        state=case when seen.done then 'succeeded' else 'attempted' end
      from seen where a.id=seen.action_id
        and (a.occurred_at<>seen.began or (seen.done and a.state<>'succeeded'))
      returning a.id,a.occurred_at)
    update community_action_subjects s set occurred_at=moved.occurred_at
    from moved where s.action_id=moved.id`);
}

/**
 * Where a journey run stands, for a query with the run as `a` and its source
 * connection as `c`. Tightknit has no word for a member who stopped, so a run
 * with nothing finished for the source's `stalledAfterDays` counts as stalled.
 */
export const journeyState = sql`case when a.state='succeeded' then 'completed'
  when (select max(e.created_at) from community_action_evidence e where e.workspace_id=a.workspace_id and e.action_id=a.id)
    < now()-make_interval(days=>coalesce(substring(c.config->>'stalledAfterDays' from '^[0-9]{1,3}$')::int,14))
  then 'stalled' else 'running' end`;

/** One run's milestones in the journey's order. A finished run lists only what was finished. */
export async function readJourney(tx: TenantTx, id: string) {
  const { rows } = await tx.execute<{
    name: string;
    state: string;
    milestones: { id: string; name: string; completed_at: string | null }[];
  }>(sql`select w.name,${journeyState} as state,
    coalesce((select jsonb_agg(jsonb_build_object('id',x.step->>'id','name',x.step->>'name','completed_at',to_char(e.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by x.place)
      from jsonb_array_elements(w.steps) with ordinality x(step,place)
      left join community_action_evidence e on e.action_id=a.id and e.source='milestone_completed' and e.evidence_key=x.step->>'id'
      where a.state<>'succeeded' or e.id is not null),'[]'::jsonb) as milestones
    from community_actions a join provider_workflows w on w.id=a.provider_workflow_id
    join connections c on c.id=w.connection_id where a.id=${id}`);
  return rows[0];
}
