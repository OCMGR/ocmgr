/** Reviewed analytics contract. Engine values are independent of vendor wire formats. */

import { z } from 'zod';
import {
  AmplitudeConnectionConfig,
  AmplitudeDeletionReceipt,
  amplitudeDelete,
  amplitudeDeletionStatus,
  amplitudeIdentify,
  amplitudeTrack,
  amplitudeUserId,
} from './amplitude.js';
import { mixpanelAdapter, posthogAdapter, segmentAdapter } from './analytics-vendors.js';
import { scheduleBatchFlush } from './batch-window.js';
import type { SinkOutcome } from './sinks.js';

export type AnalyticsEvent = {
  userId: string;
  name: string;
  time: number;
  insertId: string;
  properties?: Record<string, unknown>;
  groups?: Record<string, string | string[]>;
};
export type AnalyticsIdentify = {
  insertId?: string;
  time?: number;
  userId: string;
  set: Record<string, unknown>;
  unset?: string[];
};
export type AnalyticsGroup = {
  insertId?: string;
  time?: number;
  type: string;
  key: string;
  set: Record<string, unknown>;
  unset?: string[];
  userId?: string;
};
export type AnalyticsContext = {
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
  attempt?: number;
  backfill?: boolean;
  /** Last moment a request may start and still finish inside the delivery's lease. */
  admissionDeadline?: number;
};
/** Once the lease ends, an erasure can go out. A late write would bring the person back. */
export function analyticsAdmissionExpired(ctx: AnalyticsContext): SinkOutcome | undefined {
  if (ctx.admissionDeadline === undefined || Date.now() < ctx.admissionDeadline) return undefined;
  return {
    status: 'retry',
    seconds: 1,
    paced: true,
    reason: 'Analytics admission expired',
    waitReason: 'admission_deadline',
  };
}
export const AnalyticsDeletionReceipt = z.object({
  state: z.literal('requested'),
  userIds: z.array(z.string()),
  vendorStatus: z.string(),
  references: z.array(z.string()).optional(),
  day: z.string().optional(),
  days: z.array(z.string()).optional(),
  counts: z.record(z.string(), z.number()).optional(),
});
export type AnalyticsDeletion = z.infer<typeof AnalyticsDeletionReceipt>;
/** Delivery state includes an admin hold before any privacy request is sent.
 * Confirmation freezes the reviewed IDs; receipt.userIds tracks accepted chunks. */
export const AnalyticsErasure = AnalyticsDeletionReceipt.extend({
  state: z.enum(['awaiting_admin_confirmation', 'confirmed', 'requested']),
  confirmation: z
    .object({
      userIds: z.array(z.string()),
      confirmedAt: z.iso.datetime().optional(),
    })
    .optional(),
});

export interface AnalyticsAdapter {
  id: string;
  connectionKind: string;
  connectionConfig: z.ZodType<Record<string, unknown>>;
  userIdValid(value: unknown): value is string;
  limits: { events: number; bytes: number; eventBytes: number };
  deletionBudget: { intervalMs: number; ids: number };
  retryBackoff?: true;
  track(
    ctx: AnalyticsContext,
    events: readonly AnalyticsEvent[],
    options: { batch: boolean },
  ): Promise<SinkOutcome[]>;
  identify(ctx: AnalyticsContext, items: readonly AnalyticsIdentify[]): Promise<SinkOutcome[]>;
  group(ctx: AnalyticsContext, items: readonly AnalyticsGroup[]): Promise<SinkOutcome[]>;
  requestDeletion(
    ctx: AnalyticsContext,
    ids: readonly string[],
    previous?: AnalyticsDeletion,
  ): Promise<SinkOutcome>;
  deletionStatus(ctx: AnalyticsContext, reference: string): Promise<SinkOutcome>;
  verify(ctx: AnalyticsContext): Promise<SinkOutcome>;
}
const amplitudeContext = (ctx: AnalyticsContext) => ({
  region: ctx.config.region === 'eu' ? ('eu' as const) : ('us' as const),
  apiKey: ctx.credentials.apiKey ?? '',
  secretKey: ctx.credentials.secretKey ?? '',
  ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
  ...(ctx.signal ? { signal: ctx.signal } : {}),
});
const neutralOutcome = (outcome: SinkOutcome): SinkOutcome =>
  outcome.status === 'retry' && outcome.amplitudeThrottle
    ? { ...outcome, analyticsThrottle: outcome.amplitudeThrottle }
    : outcome;
const amplitudeAdapter: AnalyticsAdapter = {
  id: 'amplitude',
  connectionKind: 'amplitude',
  connectionConfig: AmplitudeConnectionConfig,
  userIdValid: amplitudeUserId,
  limits: { events: 2000, bytes: 20_000_000, eventBytes: 1_000_000 },
  deletionBudget: { intervalMs: 1000, ids: 100 },
  async track(ctx, events, { batch }) {
    return (
      await amplitudeTrack(
        amplitudeContext(ctx),
        events.map((e) => ({
          user_id: e.userId,
          event_type: e.name,
          time: e.time,
          insert_id: e.insertId,
          ...(e.properties ? { event_properties: e.properties } : {}),
          ...(e.groups ? { groups: e.groups } : {}),
        })),
        batch,
      )
    ).map(neutralOutcome);
  },
  async identify(ctx, items) {
    return (
      await amplitudeIdentify(
        amplitudeContext(ctx),
        items.map((i) => ({
          user_id: i.userId,
          user_properties: {
            $set: i.set,
            ...(i.unset?.length
              ? { $unset: Object.fromEntries(i.unset.map((k) => [k, '-'])) }
              : {}),
          },
        })),
      )
    ).map(neutralOutcome);
  },
  async group(ctx, items) {
    return (
      await amplitudeIdentify(
        amplitudeContext(ctx),
        items.map((i) => ({
          group_type: i.type,
          group_value: i.key,
          group_properties: {
            $set: i.set,
            ...(i.unset?.length
              ? { $unset: Object.fromEntries(i.unset.map((k) => [k, '-'])) }
              : {}),
          },
        })),
        true,
      )
    ).map(neutralOutcome);
  },
  async requestDeletion(ctx, ids, previous) {
    const result = await amplitudeDelete(
      amplitudeContext(ctx),
      ids,
      AmplitudeDeletionReceipt.optional().parse(previous),
    );
    return result.status === 'retry' && result.amplitudeThrottle
      ? { ...result, analyticsThrottle: 'privacy' }
      : result;
  },
  deletionStatus: (ctx, reference) =>
    amplitudeDeletionStatus(amplitudeContext(ctx), reference, reference),
  verify(ctx) {
    const today = (ctx.now?.() ?? new Date()).toISOString().slice(0, 10);
    return this.deletionStatus(ctx, today);
  },
};
const adapters: Readonly<Record<string, AnalyticsAdapter>> = {
  amplitude: amplitudeAdapter,
  segment: segmentAdapter,
  mixpanel: mixpanelAdapter,
  posthog: posthogAdapter,
};
export function analyticsAdapter(id: string | undefined): AnalyticsAdapter {
  const adapter = id && adapters[id];
  if (!adapter) throw new Error('Unknown reviewed analytics adapter');
  return adapter;
}
export type AnalyticsWrite =
  | { kind: 'event'; value: AnalyticsEvent; batch: boolean }
  | { kind: 'identify'; value: AnalyticsIdentify }
  | { kind: 'group'; value: AnalyticsGroup };
export async function dispatchAnalytics(
  adapter: AnalyticsAdapter,
  ctx: AnalyticsContext,
  writes: readonly AnalyticsWrite[],
): Promise<SinkOutcome[]> {
  const head = writes[0];
  if (!head) return [];
  if (head.kind === 'event')
    return adapter.track(
      ctx,
      writes.map((w) => (w as Extract<AnalyticsWrite, { kind: 'event' }>).value),
      { batch: head.batch },
    );
  if (head.kind === 'group')
    return adapter.group(
      ctx,
      writes.map((w) => (w as Extract<AnalyticsWrite, { kind: 'group' }>).value),
    );
  return adapter.identify(
    ctx,
    writes.map((w) => (w as Extract<AnalyticsWrite, { kind: 'identify' }>).value),
  );
}
export type AnalyticsDispatch = (
  adapter: AnalyticsAdapter,
  ctx: AnalyticsContext,
  write: AnalyticsWrite,
) => Promise<SinkOutcome>;
/** Page-local, partitioned by adapter, credential/config snapshot and operation. */
export function createAnalyticsBatcher(): AnalyticsDispatch {
  let waiting: {
    adapter: AnalyticsAdapter;
    ctx: AnalyticsContext;
    write: AnalyticsWrite;
    resolve: (outcome: SinkOutcome) => void;
  }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async () => {
    timer = undefined;
    const rows = waiting;
    waiting = [];
    while (rows.length) {
      const head = rows.shift();
      if (!head) break;
      const group = [head];
      for (let i = 0; i < rows.length; ) {
        const row = rows[i];
        if (!row) break;
        if (
          row.adapter.id === head.adapter.id &&
          row.write.kind === head.write.kind &&
          JSON.stringify(row.ctx.config) === JSON.stringify(head.ctx.config) &&
          JSON.stringify(row.ctx.credentials) === JSON.stringify(head.ctx.credentials) &&
          row.ctx.fetch === head.ctx.fetch &&
          row.ctx.backfill === head.ctx.backfill &&
          (row.write.kind !== 'event' ||
            (head.write.kind === 'event' && row.write.batch === head.write.batch))
        ) {
          group.push(row);
          rows.splice(i, 1);
        } else i++;
      }
      // Earlier groups may have used up the time left to these claims.
      const live = group.filter((r) => {
        const expired = analyticsAdmissionExpired(r.ctx);
        if (expired) r.resolve(expired);
        return !expired;
      });
      const first = live[0];
      if (!first) continue;
      try {
        const outcomes = await dispatchAnalytics(
          first.adapter,
          first.ctx,
          live.map((r) => r.write),
        );
        live.forEach((r, i) => {
          r.resolve(
            outcomes[i] ?? { status: 'retry', seconds: 60, reason: 'Analytics returned no result' },
          );
        });
      } catch {
        group.forEach((r) => {
          r.resolve({ status: 'retry', seconds: 60, reason: 'Analytics transport failed' });
        });
      }
    }
  };
  return (adapter, ctx, write) =>
    new Promise((resolve) => {
      waiting.push({ adapter, ctx, write, resolve });
      if (timer === undefined) timer = scheduleBatchFlush(flush, 'analytics.batch');
    });
}

/** What a passing check could not prove, in the adapter's own reviewed words. */
export function analyticsNotice(outcome: SinkOutcome): string | undefined {
  if (outcome.status !== 'ok') return undefined;
  const notice = (outcome.response as { notice?: unknown } | null | undefined)?.notice;
  return typeof notice === 'string' ? notice : undefined;
}
