import type { PgBoss, SendOptions } from 'pg-boss';

/** Stately allows one waiting successor beside the active App scan. If a
 * marker/hourly scan wins that slot, retain the active scan's original window
 * and continuation budget by promoting the waiting job. Fresh sends never
 * overwrite a continuation. No active row is edited.
 */
export async function sendGitHubRedelivery(
  boss: PgBoss,
  payload: object,
  options: SendOptions,
): Promise<string | null> {
  if (!options.singletonKey) throw new Error('GitHub recovery requires an App singleton key');
  const queue = 'github.redelivery_scan';
  const id = await boss.send(queue, payload, options);
  const p = payload as { continuation?: number; cycle?: number };
  if (id !== null || !p.continuation) return id;
  // The active stately row prevents its successor from being fetched between
  // the rejected send, read and update. Only that active scan sends a successor;
  // fresh sends cannot overwrite it. retryLimit is zero on this queue.
  const [pending] = await boss.findJobs<typeof p>(queue, {
    key: options.singletonKey,
    queued: true,
    ...(options.db ? { db: options.db } : {}),
  });
  if (
    pending &&
    (!pending.data.continuation ||
      (pending.data.cycle === p.cycle && pending.data.continuation < p.continuation))
  ) {
    // update() only touches pre-active jobs and preserves their retention window.
    // Replace the payload so an absent cursor clears a previous checkpoint too.
    await boss.update(queue, payload, {
      id: pending.id,
      startAfter: 60,
      ...(options.db ? { db: options.db } : {}),
    });
  }
  return null;
}
