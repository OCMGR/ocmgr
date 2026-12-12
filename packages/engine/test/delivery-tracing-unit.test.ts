import { setImmediate } from 'node:timers/promises';
import type { TenantDb } from '@ocmgr/db';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { expect, it, vi } from 'vitest';
import { memorySpans } from '../../telemetry/test/spans.js';
import { ChannelPacer } from '../src/routing/slack.js';
import { deliverSink } from '../src/sinks/delivery.js';
import { gatedSinkDeliveryDb } from '../src/sinks-jobs.js';

it.each([true, false])(
  'traces only actual transaction gate waits (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    expect(tracingEnabled()).toBe(enabled);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered: number[] = [];
    const db = gatedSinkDeliveryDb({
      sidePathSlots: () => 5,
      tenant: async <T>(_ws: string, fn: (tx: never) => Promise<T>) => fn(undefined as never),
    });
    try {
      // Independent roots prove a waiter resumes in its own context, not the releaser's.
      const jobs = Array.from({ length: 7 }, (_, i) =>
        withSpan('job', 'CONSUMER', { queue: 'sync.deliver' }, () =>
          db.tenant('private-workspace', async () => {
            entered.push(i);
            if (i < 5) await blocked;
            if (i === 5) throw Error('private failure');
          }),
        ),
      );
      const finished = Promise.allSettled(jobs);
      await setImmediate();
      expect(entered).toEqual([0, 1, 2, 3, 4]);
      expect((await spans.collect()).filter((s) => s.name === 'sink.gate.wait')).toEqual([]);
      release();
      expect((await finished).filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(entered).toEqual([0, 1, 2, 3, 4, 5, 6]);
      await db.tenant('private-workspace', async () => undefined);
      const collected = await spans.collect();
      const waits = collected.filter((s) => s.name === 'sink.gate.wait');
      expect(waits.map((s) => s.attributes)).toEqual(
        enabled
          ? [1, 2].map((position) => ({
              'gate.kind': 'transaction',
              'gate.size': 5,
              'gate.queue_position': position,
            }))
          : [],
      );
      if (enabled) {
        expect(new Set(waits.map((s) => s.context.traceId)).size).toBe(2);
        for (const wait of waits)
          expect(collected).toContainEqual(
            expect.objectContaining({
              name: 'job sync.deliver',
              context: expect.objectContaining({ spanId: wait.parentSpanContext?.spanId }),
            }),
          );
      } else expect(collected).toEqual([]);
      expect(JSON.stringify(collected)).not.toContain('private');
    } finally {
      release();
      if (enabled) await spans.shutdown();
    }
  },
);

it.each([true, false])(
  'bounds claim spans at transaction completion and records failures (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    let missing = false;
    let completed = 0;
    const db = {
      tenant: async (_ws: string, fn: (tx: unknown) => Promise<unknown>) => {
        try {
          return await fn({
            select: () => ({
              from: () => ({
                where: () => ({ limit: async () => (missing ? [] : [{ status: 'sent' }]) }),
              }),
            }),
          });
        } finally {
          completed++;
        }
      },
    } as unknown as TenantDb;
    try {
      const runtime = { connectorFor: () => undefined };
      await expect(
        deliverSink(db, 'private-workspace', 'private-delivery', runtime),
      ).resolves.toEqual({ status: 'noop', reason: 'already sent' });
      missing = true;
      await expect(
        deliverSink(db, 'private-workspace', 'private-delivery', runtime),
      ).rejects.toThrow();
      expect(completed).toBe(2);
      const collected = await spans.collect();
      expect(collected.map((s) => s.name)).toEqual(enabled ? ['sink.claim', 'sink.claim'] : []);
      if (enabled) expect(collected[1]?.status.code).toBe(2);
      expect(JSON.stringify(collected)).not.toContain('private');
    } finally {
      if (enabled) await spans.shutdown();
    }
  },
);

it.each([true, false])(
  'traces channel pacing and propagates cancelled sleeps (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    let now = 1000;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const pacer = new ChannelPacer(1000, () => now, sleep);
    try {
      await pacer.pace('private-channel');
      now += 250;
      await pacer.pace('private-channel');
      expect(sleep).toHaveBeenCalledExactlyOnceWith(750);
      sleep.mockRejectedValueOnce(new DOMException('private cancellation', 'AbortError'));
      await expect(pacer.pace('private-channel')).rejects.toThrow('private cancellation');
      const collected = await spans.collect();
      expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
        enabled
          ? [750, 1000].map((ms) => ({
              name: 'pacing.wait',
              attributes: { 'pacing.reason': 'slack.channel', 'pacing.planned_ms': ms },
            }))
          : [],
      );
      if (enabled) expect(collected[1]?.status.code).toBe(2);
      expect(JSON.stringify(collected)).not.toContain('private');
    } finally {
      if (enabled) await spans.shutdown();
    }
  },
);
