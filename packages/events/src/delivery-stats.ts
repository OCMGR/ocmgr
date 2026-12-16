import type { MetricsResponse } from '@hookdeck/outpost-sdk/models/components';
import {
  type DeliveryStats,
  DeliveryWindowDays,
  emptyDeliveryStats,
  sortDeliveryReasons,
} from '@ocmgr/core';
import type { EventsClient } from './outpost.js';
import { destinationRead } from './read-budget.js';

const DAY_MS = 86_400_000;

/** A complete tenant aggregate, or no statistics: never invent missing dimensions. */
function aggregate(
  metrics: MetricsResponse,
  destinationIds: string[],
  windowDays: number,
  now: Date,
): Map<string, DeliveryStats> | null {
  // v1.11.1 limits the raw aggregate to 100,000 rows. Seven rolling days span
  // up to eight UTC buckets; code cardinality is unbounded, so check truncation
  // even when the usual destination/status/code combinations fit comfortably.
  if (!metrics.data || metrics.metadata?.truncated !== false) return null;
  const stats = new Map(destinationIds.map((id) => [id, emptyDeliveryStats(windowDays, now)]));
  const reasons = new Map<string, Map<string, DeliveryStats['byReason'][number]>>();
  const firstBucket = Math.floor((now.getTime() - windowDays * DAY_MS) / DAY_MS) * DAY_MS;
  const lastBucket = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  for (const point of metrics.data) {
    const destination = point.dimensions?.destination_id;
    const status = point.dimensions?.status;
    const count: unknown = point.metrics?.count;
    const time = point.timeBucket?.getTime();
    if (
      !destination ||
      (status !== 'success' && status !== 'failed') ||
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      time === undefined ||
      !Number.isFinite(time) ||
      time % DAY_MS !== 0 ||
      time < firstBucket ||
      time > lastBucket
    )
      return null;
    // Outpost v1.11.1 pglogstore/metrics.go timeBucketExpr uses date_trunc
    // with AT TIME ZONE 'UTC' for 1d, independently of the range start.
    // The metrics range is [now - windowDays, now), unlike the previous <= now
    // filter. Only attempts exactly at the upper instant differ. Accept UTC
    // midnight buckets only: a range-relative 1d bucket cannot be split honestly
    // into calendar days from its aggregate count. The oldest partial day
    // contributes to counts/reasons but is outside the windowDays chart buckets.
    const row = stats.get(destination);
    if (!row) continue; // Deleted/agent destinations are not part of this list.
    const field = status === 'success' ? 'delivered' : 'failed';
    row.counts[field] += count;
    if (!Number.isSafeInteger(row.counts[field])) return null;
    const day = row.days.find((day) => day.date === new Date(time).toISOString().slice(0, 10));
    if (day) day[field] += count;
    if (status === 'failed' && count > 0) {
      // Same allowlist as AttemptView.code: no provider free text or secrets.
      const code = point.dimensions?.code;
      const reason = code && /^[a-zA-Z0-9_.-]{1,50}$/.test(code) ? code : 'unknown';
      let byReason = reasons.get(destination);
      if (!byReason) {
        byReason = new Map();
        reasons.set(destination, byReason);
      }
      const bucket = byReason.get(reason);
      if (bucket) bucket.count += count;
      else {
        const bucket = { status: 'failed' as const, reason, count };
        byReason.set(reason, bucket);
        row.byReason.push(bucket);
      }
    }
  }
  for (const row of stats.values()) sortDeliveryReasons(row);
  return stats;
}

export async function destinationsWithStats(
  client: EventsClient,
  workspaceId: string,
  windowDays = 7,
  now = new Date(),
) {
  windowDays = DeliveryWindowDays.parse(windowDays);
  const destinations = await client.destinations(workspaceId);
  if (destinations.length === 0) return [];
  // Both operations run together. Each real client call has its own abort
  // budget and process cache, so a slow success lookup cannot serialize rows.
  const [metrics, latest] = await Promise.all([
    destinationRead(() => client.attemptMetrics(workspaceId, windowDays, now)).catch(() => null),
    Promise.all(
      destinations.map((d) =>
        destinationRead(() => client.lastDeliveredAt(workspaceId, d.id)).then(
          (value) => ({ value, degraded: false }),
          () => ({ value: null, degraded: true }),
        ),
      ),
    ),
  ]);
  const stats = metrics
    ? aggregate(
        metrics,
        destinations.map((d) => d.id),
        windowDays,
        now,
      )
    : null;
  return destinations.map((destination, index) => {
    const deliveryStats = stats?.get(destination.id) ?? null;
    if (deliveryStats) deliveryStats.lastDeliveredAt = latest[index]?.value ?? null;
    return {
      ...destination,
      deliveryStats,
      deliveryDegraded:
        destination.deliveryDegraded === true || stats === null || latest[index]?.degraded === true,
    };
  });
}
