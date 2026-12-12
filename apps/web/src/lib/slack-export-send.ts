import { ApiError } from '../api/client.js';
import type { ExportBatch } from './slack-export.js';

/** Split only explicitly rejected batches; child receipt IDs are stable across retries. */
export async function sendSlackExportBatch(
  batch: ExportBatch,
  send: (batch: ExportBatch) => Promise<unknown>,
): Promise<void> {
  let busy = 0;
  for (;;) {
    try {
      await send(batch);
      return;
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 429 ||
          (error.status === 409 &&
            (error.hint?.startsWith('SLACK_EXPORT_MEMBERS_BUSY') === true ||
              error.message === 'Members are busy; retry this upload batch.')))
      ) {
        // Keep the receipt identity and usersComplete gate until accepted.
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** busy++, 10_000)));
        continue;
      }
      if (
        !(error instanceof ApiError) ||
        (error.status !== 413 && error.hint !== 'SLACK_EXPORT_BATCH_TOO_LARGE')
      )
        throw error;
      if (batch.records.length < 2)
        throw new Error(
          'One Slack record exceeds the import limits. See the export guide for supported limits.',
        );
      const middle = Math.ceil(batch.records.length / 2);
      // Only the half that really ends the list may say so.
      const { usersComplete: _last, ...head } = batch;
      for (const [part, records] of [
        batch.records.slice(0, middle),
        batch.records.slice(middle),
      ].entries()) {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(`${batch.batchId}:split:${part}`),
        );
        const batchId = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
        await sendSlackExportBatch({ ...(part === 1 ? batch : head), batchId, records }, send);
      }
      return;
    }
  }
}
