import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { type EventsClient, type PublishInput, publishCurrent } from './outpost.js';
import type { TenantRunner } from './publish.js';

export type OutboxReceipt = {
  tenant: string;
  dest: string;
  key: string;
  original: string;
  transport: string;
  topic: string;
};

/** The waiting receipts one matched publication implies; empty when nothing matched. */
function receiptsFor(
  tenant: string,
  reference: Pick<PublishInput, 'id' | 'topic' | 'destinationId'>,
  matched: readonly string[],
): OutboxReceipt[] {
  const { id, topic, destinationId } = reference;
  const agent = id.startsWith('mcp.');
  const key = agent ? id.split('.')[2] : id;
  const original = z.uuid().safeParse(key?.split('.')[0]);
  if (!key || !original.success) return [];
  return [...new Set(matched)]
    .filter((d) => d.startsWith('sub_') === agent && (!destinationId || d === destinationId))
    .map((dest) => ({
      tenant,
      dest,
      key,
      original: original.data,
      transport: id,
      topic: topic.replace(/^mcp\./, ''),
    }));
}

/**
 * Best effort and never retried: publication is already durable, and the
 * attempt scan repairs a missing receipt. One statement for any number of rows.
 */
export async function recordOutboxReceipts(run: TenantRunner, receipts: OutboxReceipt[]) {
  if (!receipts.length) return;
  await run(async (tx) => {
    await tx.execute(sql`insert into outbox_deliveries
 (tenant,destination_id,event_key,original_id,transport_id,topic,first_at,last_at,state,attempts)
 select r.tenant,r.dest,r.key,r.original,r.transport,r.topic,now(),now(),'waiting',0
 from jsonb_to_recordset(${JSON.stringify(receipts)}::jsonb)
 as r(tenant text,dest text,key text,original uuid,transport text,topic text)
 on conflict(workspace_id,tenant,destination_id,event_key) do nothing`);
  }).catch(() => undefined);
  await reserveWebhooks(run, receipts);
}

// Use an independent transaction so a reporting failure cannot discard the
// receipt. The attempt scan retries this projection without resending data.
export async function reserveWebhooks(
  run: TenantRunner,
  receipts: Pick<OutboxReceipt, 'tenant' | 'dest' | 'key' | 'transport'>[],
) {
  if (process.env.OCMGR_WORKFLOWS === 'off' || !receipts.some((r) => !r.dest.startsWith('sub_')))
    return;
  await run(async (tx) => {
    await tx.execute(sql`insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
      select f.id,r.tenant,r.dest,r.key,'webhook.'||r.tenant||'.'||r.transport||'.'||r.dest
      from jsonb_to_recordset(${JSON.stringify(receipts)}::jsonb) as r(tenant text,dest text,key text,transport text)
      cross join lateral(select id,enabled,plan,created_at from workflow_definitions where subscription_id=r.dest order by revision desc limit 1) f
      join outbox_deliveries d on d.tenant=r.tenant and d.destination_id=r.dest and d.event_key=r.key
      where d.transport_id=r.transport and f.enabled and f.plan ? 'webhook_key' and d.first_at>=f.created_at and r.tenant=d.workspace_id::text
      on conflict do nothing`);
  }).catch(() => undefined);
}

/**
 * Capture only destinations the transport actually matched. Publication is
 * already durable at this point. A receipt write failure must never trigger
 * another send. The independent attempt scan repairs missing receipts.
 *
 * With `collect`, receipts are handed to the caller to write in one batch
 * (a publication chunk must not open a transaction per event); otherwise they
 * are written here.
 */
export async function publishTracked(
  run: TenantRunner,
  client: EventsClient,
  tenant: string,
  read: () => Promise<PublishInput | null>,
  options?: Parameters<typeof publishCurrent>[3],
  collect?: (receipts: OutboxReceipt[]) => void,
) {
  let reference: Pick<PublishInput, 'id' | 'topic' | 'destinationId'> | undefined;
  const result = await publishCurrent(
    client,
    tenant,
    async () => {
      const input = await read();
      if (input)
        reference = {
          id: input.id,
          topic: input.topic,
          ...(input.destinationId ? { destinationId: input.destinationId } : {}),
        };
      return input;
    },
    options,
  );
  if (reference && result?.destinationIds.length) {
    const receipts = receiptsFor(tenant, reference, result.destinationIds);
    if (collect) collect(receipts);
    else await recordOutboxReceipts(run, receipts);
  }
  return result;
}
