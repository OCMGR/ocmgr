import { recordMetric } from '@ocmgr/telemetry';
import type { ServerDeps } from './types.js';

const DEFAULT_INFLIGHT = 32;
// Shared across all webhook routers and API servers in this process.
let inflight = 0;

/** Best-effort notification after commit, with no queue of waiting enqueues.
 * inboundJobs().sweep recovers receipts without jobs every minute. Keeping the
 * receipt durable lets overload shed queue writes without refusing the delivery.
 */
export async function enqueueWebhook(
  deps: ServerDeps,
  workspaceId: string,
  id: string,
  group: string | null,
): Promise<void> {
  if (!deps.enqueueInbound) return;
  const configured = Number(process.env.OCMGR_WEBHOOK_ENQUEUE_INFLIGHT || DEFAULT_INFLIGHT);
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_INFLIGHT;
  if (inflight >= limit) {
    recordMetric('datum.webhook.enqueue_skipped', 1);
    return;
  }
  inflight++;
  try {
    await deps.enqueueInbound(workspaceId, id, group);
  } catch {
    // Recovery also covers a failed or uncertain send, as before.
  } finally {
    inflight--;
  }
}
