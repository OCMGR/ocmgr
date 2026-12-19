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
  await tx.execute(sql`insert into workflow_dispatches (definition_id,tenant,destination_id,event_key,transport_id)
 select id,${tenant},${destination},${event},${transport} from (
 select id,enabled from workflow_definitions where subscription_id=${destination} order by revision desc limit 1
 ) current_plan where enabled on conflict(workspace_id,tenant,destination_id,event_key) do update
 -- Live, pre-destination legacy and replay are the three server-issued IDs.
 set replay_transport_id=coalesce(workflow_dispatches.replay_transport_id,excluded.transport_id),
 alternate_transport_id=case when workflow_dispatches.replay_transport_id is not null then excluded.transport_id end
 where workflow_dispatches.transport_id<>excluded.transport_id
 and workflow_dispatches.replay_transport_id is distinct from excluded.transport_id
 and workflow_dispatches.alternate_transport_id is null`);
}
