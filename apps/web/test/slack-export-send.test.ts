import { webcrypto } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import type { ExportBatch } from '../src/lib/slack-export.js';
import { sendSlackExportBatch } from '../src/lib/slack-export-send.js';

beforeAll(() =>
  Object.defineProperty(globalThis.crypto, 'subtle', {
    configurable: true,
    value: webcrypto.subtle,
  }),
);
const batch: ExportBatch = {
  batchId: 'a'.repeat(64),
  observedAt: '2026-01-01T00:00:00.000Z',
  kind: 'messages',
  channel: { id: 'C1', name: 'general' },
  records: Array.from({ length: 4 }, (_, n) => ({ ts: String(n) })),
};
it('splits rejected expanded batches with stable receipt IDs across a partial retry', async () => {
  const accepted = new Map<string, unknown>();
  let failOnce = true;
  const send = vi.fn(async (part: ExportBatch) => {
    if (part.records.length > 1)
      throw new ApiError(
        400,
        'USAGE',
        'Too many expanded activities',
        'SLACK_EXPORT_BATCH_TOO_LARGE',
      );
    if (part.records[0]?.ts === '2' && failOnce) {
      failOnce = false;
      throw new ApiError(503, 'UNAVAILABLE', 'Retry');
    }
    accepted.set(part.batchId, part.records);
  });
  await expect(sendSlackExportBatch(batch, send)).rejects.toThrow('Retry');
  expect(accepted.size).toBe(2);
  await sendSlackExportBatch(batch, send);
  expect(accepted.size).toBe(4);
  expect([...accepted.values()].flat()).toEqual(batch.records);
  expect([...accepted.keys()].every((id) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
});
it('does not split authorization failures or malformed records', async () => {
  for (const error of [
    new ApiError(403, 'FORBIDDEN', 'No access'),
    new ApiError(400, 'USAGE', 'Invalid reaction'),
  ]) {
    const send = vi.fn().mockRejectedValue(error);
    await expect(sendSlackExportBatch(batch, send)).rejects.toBe(error);
    expect(send).toHaveBeenCalledOnce();
  }
});
it('stops at a single oversized record instead of retrying forever', async () => {
  const send = vi.fn().mockRejectedValue(new ApiError(413, 'TOO_LARGE', 'Too large'));
  await expect(
    sendSlackExportBatch({ ...batch, records: batch.records.slice(0, 1) }, send),
  ).rejects.toThrow('One Slack record');
  expect(send).toHaveBeenCalledOnce();
});
it('keeps usersComplete on only the half that ends the list', async () => {
  const sent: ExportBatch[] = [];
  const send = vi.fn(async (part: ExportBatch) => {
    if (part.records.length > 2)
      throw new ApiError(400, 'USAGE', 'Too large', 'SLACK_EXPORT_BATCH_TOO_LARGE');
    sent.push(part);
  });
  const { channel: _channel, ...users } = batch;
  await sendSlackExportBatch({ ...users, kind: 'users', usersComplete: true }, send);
  expect(sent.map((part) => part.usersComplete)).toEqual([undefined, true]);
});

for (const status of [409, 429]) {
  it(`retries a busy ${status} users batch with the same receipt before completing`, async () => {
    vi.useFakeTimers();
    try {
      const users: ExportBatch = { ...batch, kind: 'users', usersComplete: true };
      const send = vi
        .fn()
        .mockRejectedValue(
          new ApiError(
            status,
            'CONFLICT',
            'Busy',
            'SLACK_EXPORT_MEMBERS_BUSY: retry the same batch with the same batchId after a short delay; nothing was accepted.',
          ),
        );
      const pending = sendSlackExportBatch(users, send);
      // More than the load driver's former five attempts; no batch may be dropped.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(send.mock.calls.length).toBeGreaterThan(5);
      send.mockResolvedValue(undefined);
      await vi.runAllTimersAsync();
      await pending;
      expect(send.mock.calls.every(([sent]) => sent === users)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
}
