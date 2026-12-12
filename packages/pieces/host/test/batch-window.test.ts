import { withSpan } from '@ocmgr/telemetry';
import { expect, it } from 'vitest';
import { memorySpans } from '../../../telemetry/test/spans.js';
import { scheduleBatchFlush } from '../src/batch-window.js';

it.each([true, false])(
  'ends batching waits before transport work and preserves parentage (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    try {
      for (const reason of ['analytics.batch', 'amplitude.batch'] as const) {
        await withSpan(
          'job',
          'CONSUMER',
          { queue: 'sync.deliver' },
          () =>
            new Promise<void>((resolve, reject) => {
              scheduleBatchFlush(async () => {
                try {
                  await withSpan('sink.action', 'INTERNAL', {}, async () => undefined);
                  resolve();
                } catch (error) {
                  reject(error);
                }
              }, reason);
            }),
        );
      }
      const collected = await spans.collect();
      const waits = collected.filter((s) => s.name === 'pacing.wait');
      expect(waits.map((s) => s.attributes)).toEqual(
        enabled
          ? ['analytics.batch', 'amplitude.batch'].map((reason) => ({
              'pacing.reason': reason,
              'pacing.planned_ms': 10,
            }))
          : [],
      );
      for (const wait of waits) {
        const action = collected.find(
          (s) => s.name === 'sink.action' && s.context.traceId === wait.context.traceId,
        );
        expect(action?.parentSpanContext?.spanId).toBe(wait.parentSpanContext?.spanId);
        // SDK start/end timestamps mix wall-clock and monotonic precision; assert lifecycle order.
        expect(action).toBeDefined();
        expect(collected.indexOf(wait)).toBeLessThan(collected.indexOf(action as typeof wait));
      }
      if (!enabled) expect(collected).toEqual([]);
    } finally {
      if (enabled) await spans.shutdown();
    }
  },
);
