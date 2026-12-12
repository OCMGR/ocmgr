import { expect, it, vi } from 'vitest';
import { memorySpans } from '../../../telemetry/test/spans.js';
import { SlackClient } from '../src/api-client.js';

it.each([true, false])(
  'traces tier pacing, rate limits and retries (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    try {
      let now = 10000;
      const sleeps: number[] = [];
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(
          Response.json({ ok: false }, { status: 429, headers: { 'Retry-After': '2' } }),
        )
        .mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }))
        .mockResolvedValue(Response.json({ ok: true }));
      const client = new SlackClient({
        token: 'private-token',
        fetch: fetcher,
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      });
      await client.call('chat.postMessage', {
        channel: 'private-channel',
        text: 'private-message',
      });
      await client.call('chat.postMessage', {
        channel: 'private-channel',
        text: 'private-message',
      });
      const collected = (await spans.collect()).filter((s) => s.name === 'pacing.wait');
      expect(collected.map((s) => s.attributes['pacing.planned_ms'])).toEqual(
        enabled ? sleeps : [],
      );
      if (enabled)
        expect(collected.map((s) => s.attributes['pacing.reason'])).toEqual(
          expect.arrayContaining(['slack.tier', 'slack.rate_limit', 'slack.retry']),
        );
      else expect(await spans.collect()).toEqual([]);
      expect(JSON.stringify(await spans.collect())).not.toContain('private');
    } finally {
      if (enabled) await spans.shutdown();
    }
  },
);
