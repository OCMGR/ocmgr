import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { type EventsClient, type PublishInput, publishCurrent } from './outpost.js';
import type { TenantRunner } from './publish.js';

/**
 * Capture only destinations the transport actually matched. Publication is
 * already durable at this point. A receipt write failure must never trigger
 * another send. The independent attempt scan repairs missing receipts.
 */
export async function publishTracked(
  run: TenantRunner,
  client: EventsClient,
  tenant: string,
  read: () => Promise<PublishInput | null>,
  options?: Parameters<typeof publishCurrent>[3],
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
    const { id, topic, destinationId } = reference;
    const agent = id.startsWith('mcp.');
    const key = agent ? id.split('.')[2] : id;
    const original = z.uuid().safeParse(key?.split('.')[0]);
    const destinations = result.destinationIds.filter(
      (d) => d.startsWith('sub_') === agent && (!destinationId || d === destinationId),
    );
    if (original.success && destinations.length) {
      await run((tx) =>
        tx.execute(sql`insert into outbox_deliveries
 (tenant,destination_id,event_key,original_id,transport_id,topic,first_at,last_at,state,attempts)
 select ${tenant},dest,${key},${original.data}::uuid,${id},${topic.replace(/^mcp\./, '')},now(),now(),'waiting',0
 from jsonb_array_elements_text(${JSON.stringify(destinations)}::jsonb) as t(dest)
 on conflict(workspace_id,tenant,destination_id,event_key) do nothing`),
      ).catch(() => undefined);
    }
  }
  return result;
}
