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
  if (process.env.OCMGR_WORKFLOWS !== 'on') return;
  await tx.execute(sql`insert into workflow_dispatches (definition_id,tenant,destination_id,event_key,transport_id)
 select id,${tenant},${destination},${event},${transport} from (
 select id,enabled from workflow_definitions where subscription_id=${destination} order by revision desc limit 1
 ) current_plan where enabled on conflict do nothing`);
}
