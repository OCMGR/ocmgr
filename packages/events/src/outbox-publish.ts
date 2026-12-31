import { lockWorkspace, type TenantTx } from '@ocmgr/db';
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
  // Check the whole batch for paired webhooks in the receipt statement. Avoid a
  // second transaction on the ordinary path, including disabled and MCP-only plans.
  const check = reservesWebhooks(receipts);
  const paired = await run(async (tx) => {
    const result = await tx.execute<{ paired: boolean }>(sql`
 with batch as materialized (
 select * from jsonb_to_recordset(${JSON.stringify(receipts)}::jsonb)
 as r(tenant text,dest text,key text,original uuid,transport text,topic text)
 ), written as (
 insert into outbox_deliveries
 (tenant,destination_id,event_key,original_id,transport_id,topic,first_at,last_at,state,attempts)
 select tenant,dest,key,original,transport,topic,now(),now(),'waiting',0 from batch
 on conflict(workspace_id,tenant,destination_id,event_key) do nothing
 )
 select ${
   check
     ? sql`exists(select 1 from (select distinct dest from batch) b
 cross join lateral(select enabled,plan from workflow_definitions where subscription_id=b.dest order by revision desc limit 1) f
 where f.enabled and f.plan ? 'webhook_key')`
     : sql`false`
} as paired`);
    return result.rows[0]?.paired;
  }).catch(() => false);
  if (paired) await reserveWebhooks(run, receipts);
}

/** Match the whole shape so case variants cannot fall through as unrelated keys. */
const OUTBOUND_KEY_SHAPE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.commonroom)?$/i;

type WebhookReceipt = Pick<OutboxReceipt, 'tenant' | 'dest' | 'key' | 'transport'>;

export const reservesWebhooks = (receipts: readonly Pick<WebhookReceipt, 'dest'>[]) =>
  process.env.OCMGR_WORKFLOWS !== 'off' && receipts.some((r) => !r.dest.startsWith('sub_'));

// Use an independent transaction so a reporting failure cannot discard the
// receipt. The attempt scan repairs a miss with reserveWebhooksIn.
export async function reserveWebhooks(run: TenantRunner, receipts: WebhookReceipt[]) {
  if (!reservesWebhooks(receipts)) return;
  await run((tx) => reserveWebhooksIn(tx, receipts)).catch(() => undefined);
}

/** The reservation inside the caller's transaction; a failure propagates, so the
 * attempt scan can roll back its page and cursor and read the page again. */
export async function reserveWebhooksIn(tx: TenantTx, receipts: WebhookReceipt[]) {
  if (!reservesWebhooks(receipts)) return;
  const candidates = receipts.flatMap((receipt) => {
    const id = OUTBOUND_KEY_SHAPE.exec(receipt.key)?.[1];
    // Erasure and retention look up exact lowercase keys, so skip noncanonical spellings.
    if (id && receipt.key !== receipt.key.toLowerCase()) return [];
    return [{ receipt, id }];
  });
  const ids = [...new Set(candidates.flatMap(({ id }) => id ?? []))];
  const present = new Set<string>();
  if (ids.length) {
    // Follow erasure's graph-before-event order. Hold the rows through dispatch
    // insertion so retention either sees the dispatch or removes the event first.
    await lockWorkspace(tx, 'shared', 'outbox.reserve');
    const rows = await tx.execute<{ id: string }>(
      sql`select e.id::text as id from outbound_events e
          where e.id = any(${sql.param(ids)}::uuid[]) and e.redacted_at is null
            -- What was sent named somebody erased since, and its history went with them.
            and not exists (select from outbound_publications p
              where p.workspace_id = e.workspace_id and p.id = e.id and p.delivery_body_changed)
          order by e.id for share of e`,
    );
    for (const row of rows.rows) present.add(row.id);
  }
  const live = candidates.flatMap(({ receipt, id }) => (!id || present.has(id) ? [receipt] : []));
  if (!live.length) return;
  await tx.execute(sql`insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
      select f.id,r.tenant,r.dest,r.key,'webhook.'||r.tenant||'.'||r.transport||'.'||r.dest
      from jsonb_to_recordset(${JSON.stringify(live)}::jsonb) as r(tenant text,dest text,key text,transport text)
      cross join lateral(select id,enabled,plan,created_at from workflow_definitions where subscription_id=r.dest order by revision desc limit 1) f
      join outbox_deliveries d on d.tenant=r.tenant and d.destination_id=r.dest and d.event_key=r.key
      where d.transport_id=r.transport and f.enabled and f.plan ? 'webhook_key' and d.first_at>=f.created_at and r.tenant=d.workspace_id::text
      on conflict do nothing`);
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
