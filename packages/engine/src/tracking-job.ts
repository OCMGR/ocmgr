import { type TenantDb, usageWorkspaces } from '@ocmgr/db';
import type { EventsClient } from '@ocmgr/events';
import { defineSystemJob } from '@ocmgr/jobs';
import { z } from 'zod';
import { evaluateOutcomes } from './outcomes.js';
import { drainSignals } from './signal-webhooks.js';

// Bound each tick, rotating where we start to avoid starving a workspace
// behind a slower destination. Neither queue can block source health alerts.
export function trackingJob(getClient: () => EventsClient | null, hosted = false) {
  return defineSystemJob({
    name: 'events.outcomes',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    sendOptions: () => ({ singletonKey: 'events.outcomes' }),
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      await processTracking(ctx.db, getClient, hosted, ctx.signal);
    },
  });
}
async function processTracking(
  db: TenantDb,
  getClient: () => EventsClient | null,
  hosted: boolean,
  signal?: AbortSignal,
) {
  const workspaces = await usageWorkspaces(db);
  if (!workspaces.length) return;
  const stop = Date.now() + 45000;
  const offset = Math.floor(Date.now() / 60000) % workspaces.length;
  const order = [...workspaces.slice(offset), ...workspaces.slice(0, offset)];
  let failures = 0,
    client: EventsClient | null = null;
  try {
    client = getClient();
  } catch {
    failures++;
  }
  const measure = new Set(order),
    send = new Set(client ? order : []);
  for (let round = 0; round < 10 && (measure.size || send.size); round++) {
    for (const ws of order) {
      if (signal?.aborted || Date.now() >= stop) break;
      if (measure.has(ws)) {
        try {
          if ((await db.tenant(ws, (tx) => evaluateOutcomes(tx, 200))) < 200) measure.delete(ws);
        } catch {
          failures++;
          measure.delete(ws);
        }
      }
      if (client && send.has(ws) && Date.now() < stop) {
        try {
          if ((await drainSignals(db, ws, client, 100, hosted)) < 100) send.delete(ws);
        } catch {
          failures++;
          send.delete(ws);
        }
      }
    }
  }
  if (failures) throw new Error(`Outcome and webhook processing failed in ${failures} operations`);
}
