import { createHash } from 'node:crypto';
import { ProviderOutcome } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { openDeliveryIssues, recoverAttention } from './attention.js';
import { erasedGuard, erasedSourceIdentities } from './erasedGuard.js';

function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Only the two native readers can supply these facts. Never interpret a generic
// push, a reported action, or an actor in a Slack log as a member confirmation.
export async function writeProviderOutcomes(
  tx: TenantTx,
  connection: string,
  connector: string,
  raw: readonly ProviderOutcome[],
) {
  if (!raw.length) return;
  if (process.env.OCMGR_WORKFLOWS === 'off')
    throw new Error('Community workflow reporting is disabled.');
  const rows = z.array(ProviderOutcome).max(100).parse(raw);
  const [source] = await tx
    .select({ config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, connection))
    .for('share');
  if (source?.config.connector !== connector || rows.some((row) => row.provider !== connector))
    throw new Error('Community outcome source mismatch.');
  const ids = rows.flatMap((r) => (r.provider === 'tightknit' ? [r.externalId] : []));
  const identities = schema.identities;
  const people = ids.length
    ? await tx
        .select({ id: identities.externalId, member: identities.memberId })
        .from(identities)
        .where(and(eq(identities.connectionId, connection), inArray(identities.externalId, ids)))
    : [];
  const erased = await erasedGuard(
    tx,
    people.flatMap((p) => (p.member ? [p.member] : [])),
    'drop',
  );
  // Another connection to this community may have held the erased copy.
  const erasedAccounts = await erasedSourceIdentities(tx, connection, ids);
  const members = new Map(
    people.flatMap((p) =>
      p.member && !erased.has(p.member) && !erasedAccounts.has(p.id)
        ? [[p.id, p.member] as const]
        : [],
    ),
  );
  const facts = rows.flatMap((row) => {
    const slack = row.provider === 'slack-workflows';
    const member = slack ? null : members.get(row.externalId);
    if (!slack && !member) return [];
    const operation = digest(tx.workspaceId, connection, row.key);
    const kind = slack ? 'slack_workflow' : row.kind;
    const state = slack ? row.state : 'succeeded';
    const step = slack && row.stepRef ? digest(operation, row.stepRef) : '';
    const evidence = slack ? `${row.micros}:${step}:${state}` : operation;
    return [
      {
        operation,
        member,
        kind,
        state,
        evidence,
        at: row.at,
        source: slack ? row.kind + (row.step ? `_${row.step}` : '') : 'tightknit_activity',
      },
    ];
  });
  if (!facts.length) return;
  // Batched writes per page, including replays. A subject is created only
  // with a fresh action so replay cannot restore an erased member association.
  const encoded = JSON.stringify(facts);
  await tx.execute(sql`with page as (
   select * from jsonb_to_recordset(${encoded}::jsonb) as f(operation text,member uuid,kind text,at timestamptz)
 ), fresh as (
   insert into community_actions(principal,client_id,operation_key,kind,state,evidence,occurred_at)
   select 'workspace',${connection},operation,kind,case when kind='slack_workflow' then 'attempted' else 'succeeded' end,'confirmed',min(at)
   from page group by operation,kind order by operation on conflict do nothing returning id,operation_key,occurred_at
 )
 insert into community_action_subjects(action_id,member_id,role,occurred_at)
 select distinct on (id) id,member,case when kind='slack_workflow' then 'execution' else 'subject' end,occurred_at
 from fresh join page on operation=operation_key order by id,at`);
  // The overlap window can deliver a start after the result. Keep the earliest
  // time across pages, including replays, without reopening terminal runs.
  if (connector === 'slack-workflows')
    await tx.execute(sql`with first_seen as (
      select operation,min(at) as began
      from jsonb_to_recordset(${encoded}::jsonb) as f(operation text,at timestamptz)
      group by operation
    ), moved as (
      update community_actions a set occurred_at=f.began from first_seen f
      where a.workspace_id=${tx.workspaceId}::uuid and a.principal='workspace'
        and a.client_id=${connection} and a.operation_key=f.operation and a.kind='slack_workflow'
        and a.occurred_at>f.began
      returning a.id,a.occurred_at
    )
    update community_action_subjects s set occurred_at=m.occurred_at
    from moved m where s.action_id=m.id`);
  const inserted = await tx.execute<{
    id: string;
  }>(sql`insert into community_action_evidence(principal,client_id,action_id,source,evidence_key,state,created_at,member_id)
 select 'system','',a.id,f.source,f.evidence,f.state,f.at,f.member
 from jsonb_to_recordset(${encoded}::jsonb) as f(operation text,member uuid,kind text,at timestamptz,source text,evidence text,state text)
 join community_actions a on a.workspace_id=${tx.workspaceId}::uuid and a.principal='workspace' and a.client_id=${connection} and a.operation_key=f.operation and a.kind=f.kind
 join community_action_subjects s on s.action_id=a.id and s.member_id is not distinct from f.member
 on conflict do nothing returning action_id as id`);
  if (connector !== 'slack-workflows' || !inserted.rows.length) return;
  // A step completing is insufficient. Only a terminal result for the exact
  // execution can change the summary. Older pages cannot undo that result.
  const changed = await tx.execute<{ id: string; state: string }>(sql`with final as (
 select distinct on (e.action_id) e.action_id,e.state from community_action_evidence e
 where e.workspace_id=${tx.workspaceId}::uuid and e.action_id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(inserted.rows.map((r) => r.id))}::jsonb))
 and e.source='workflow_execution_result' and e.state in ('succeeded','failed')
 order by e.action_id,e.created_at desc,e.evidence_key desc)
 update community_actions a set state=f.state from final f where f.action_id=a.id and a.state<>f.state returning a.id,a.state`);
  // A correction can close an episode just before a new failure opens one.
  // Keep that order and only combine adjacent results with the same state.
  for (let i = 0; i < changed.rows.length; ) {
    const first = changed.rows[i++];
    if (!first) break;
    const state = first.state;
    const operations = [`slack_workflow:${first.id}`];
    while (i < changed.rows.length) {
      const next = changed.rows[i];
      if (!next || next.state !== state) break;
      operations.push(`slack_workflow:${next.id}`);
      i++;
    }
    if (state === 'succeeded') await recoverAttention(tx, inArray(sql`operation`, operations));
    else
      await openDeliveryIssues(
        tx,
        {
          source: 'slack_workflow',
          key: connection,
          service: 'Slack workflow',
          reason: 'workflow_failed',
          principal: 'workspace',
          client: '',
        },
        operations.map((operation) => ({ operation })),
      );
  }
}
