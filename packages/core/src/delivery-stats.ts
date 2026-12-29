import { z } from 'zod';
import { compareStrings } from './compare.js';

/** A pending delivery at this deadline needs intervention, not a scheduled retry. */
export const HELD_UNTIL_ACTIVE_ISO = '9999-12-31T00:00:00.000Z';

/**
 * How the error of an erasure that waits for somebody else begins. Such an
 * erasure stays pending and is tried again on a clock, but a person should look
 * at it, as at a failed delivery. The `capture_attention_signal` trigger names
 * the same texts.
 */
export const HELD_ERASURE_PREFIXES = {
  refused: 'The vendor refused this erasure',
  unanswered: 'The vendor has not completed this erasure',
  local: 'Erasure needs local repair',
  token: 'Nothing was sent to Segment on this attempt',
} as const;

export const DeliveryWindowDays = z
  .int()
  .min(1)
  .max(90)
  .default(7)
  .describe(
    'Delivery window in days, 1–90; defaults to 7. Counts use a rolling window; day buckets are UTC, oldest first.',
  );
export const DeliveryStats = z.object({
  windowDays: z.int(),
  lastDeliveredAt: z.iso
    .datetime()
    .nullable()
    .describe('Newest successful delivery ever, including before the window.'),
  counts: z.object({ delivered: z.int(), failed: z.int(), skipped: z.int(), held: z.int() }),
  byReason: z.array(
    z.object({ status: z.enum(['skipped', 'failed']), reason: z.string(), count: z.int() }),
  ),
  days: z.array(z.object({ date: z.iso.date(), delivered: z.int(), failed: z.int() })),
});
export type DeliveryStats = z.infer<typeof DeliveryStats>;

/** Shared zero-filled shape; callers aggregate only safe status/reason codes. */
export function emptyDeliveryStats(windowDays: number, now: Date): DeliveryStats {
  windowDays = DeliveryWindowDays.parse(windowDays);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    windowDays,
    lastDeliveredAt: null,
    counts: { delivered: 0, failed: 0, skipped: 0, held: 0 },
    byReason: [],
    days: Array.from({ length: windowDays }, (_, i) => ({
      date: new Date(today - (windowDays - 1 - i) * 86_400_000).toISOString().slice(0, 10),
      delivered: 0,
      failed: 0,
    })),
  };
}

export function sortDeliveryReasons(stats: DeliveryStats): void {
  stats.byReason.sort(
    (a, b) =>
      b.count - a.count || compareStrings(a.status, b.status) || compareStrings(a.reason, b.reason),
  );
}
