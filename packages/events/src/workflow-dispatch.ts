import type { Tx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

// Remember the configuration in effect when the event leaves. A reservation is
// independent of the receipt, which may arrive after the reporter starts.
export async function reserveDispatch(
  tx: Tx,
  tenant: string,
  destination: string,
  event: string,
  transport: string,
) {
  if (process.env.OCMGR_WORKFLOWS === 'off') return;
  const result =
    await tx.execute(sql`insert into workflow_dispatches (definition_id,tenant,destination_id,event_key,transport_id)
 select id,${tenant},${destination},${event},${transport} from (
 select id,enabled from workflow_definitions where subscription_id=${destination} order by revision desc limit 1
 ) current_plan where enabled on conflict(workspace_id,tenant,destination_id,event_key) do update
 -- Live, pre-destination legacy and replay are the three server-issued IDs.
 set replay_transport_id=coalesce(workflow_dispatches.replay_transport_id,excluded.transport_id),
 alternate_transport_id=case when workflow_dispatches.replay_transport_id is not null then excluded.transport_id end
 where workflow_dispatches.transport_id<>excluded.transport_id
 and workflow_dispatches.replay_transport_id is distinct from excluded.transport_id
 and workflow_dispatches.alternate_transport_id is null returning id`);
  return result.rows.length > 0;
}

// An envelope identifies a send. Reporting still needs the live subscription or paired key.
// Writes require the current revision in workflow.binding. Omit superseded references
// on replay, since an edited plan may have changed reporter or delegated authority.
export async function reportingReference(
  tx: Tx,
  tenant: string,
  destination: string,
  event: string,
  id: string,
) {
  if (process.env.OCMGR_WORKFLOWS === 'off') return;
  await reserveDispatch(tx, tenant, destination, event, id);
  const match = (
    await tx.execute<{
      steps: string[];
    }>(sql`select array(select step->>'key' from jsonb_array_elements(f.plan->'steps') step) steps
 from workflow_dispatches d join workflow_definitions f on f.id=d.definition_id
 where d.tenant=${tenant} and d.destination_id=${destination} and d.event_key=${event}
 and ${id} in (d.transport_id,d.replay_transport_id,d.alternate_transport_id)
 and f.enabled and (${tenant}='routine' or f.plan->>'agent' in ('Hermes','OpenClaw'))
 and not exists(select 1 from workflow_definitions newer where newer.subscription_id=f.subscription_id and newer.revision>f.revision)`)
  ).rows[0];
  if (match) return { subscription: destination, delivery: id, steps: match.steps };
}

export async function routineReportContext(tx: Tx, destination: string, event: string, id: string) {
  const ref = await reportingReference(tx, 'routine', destination, event, id);
  return ref
    ? '\nDatum workflow reporting reference (use only with the configured Datum reporter)\n' +
        JSON.stringify(ref)
    : '';
}
