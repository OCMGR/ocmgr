import { expect, it, vi } from 'vitest';
import { readBounded, requestSignal, retryAfter, retryDecision } from '../src/primitives.js';

const native = {
  numeric: 'decimal' as const,
  missing: 60,
  invalid: 60,
  min: 1,
  max: 86400,
  now: () => Date.parse('2026-01-01T00:00:00Z'),
};
it('preserves native Retry-After defaults, dates and clamping', () => {
  for (const [raw, expected] of [
    [null, 60],
    ['garbage', 60],
    ['0.1', 1],
    ['90000', 86400],
    ['Thu, 01 Jan 2026 00:00:02 GMT', 2],
  ] as const)
    expect(retryAfter(raw, native)).toBe(expected);
  expect(retryAfter('0.1', { ...native, numeric: 'coerce', min: 0 })).toBe(0.1);
  expect(retryAfter('bad', { ...native, invalid: Number.NaN })).toBeNaN();
});
it('distinguishes inline retries, deferred limits and exhausted HTTP errors', () => {
  const policy = {
    statuses: [429, 503],
    maxRetries: 2,
    maxInlineSeconds: 30,
    defer: false,
    exhausted: 'defer' as const,
  };
  expect(retryDecision(503, 0, 1, policy)).toBe('retry');
  expect(retryDecision(429, 2, 1, policy)).toBe('defer');
  expect(retryDecision(429, 0, 31, policy)).toBe('defer');
  expect(retryDecision(429, 0, 1, { ...policy, defer: true })).toBe('defer');
  expect(retryDecision(403, 0, 1, policy)).toBe('stop');
  expect(retryDecision(429, 2, 1, { ...policy, exhausted: 'stop' })).toBe('stop');
});
it('bounds the stream and cancels it without leaking its contents', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('SECRET'));
    },
    cancel,
  });
  const options = { maxBytes: 3, emptyMessage: 'empty', invalidMessage: 'invalid' };
  await expect(readBounded(new Response(stream), options, JSON.parse)).rejects.toThrow('invalid');
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
  await expect(readBounded(new Response(null), options, JSON.parse)).rejects.toThrow('empty');
  await expect(readBounded(new Response('{}'), options, JSON.parse)).resolves.toEqual({});
  await expect(
    readBounded(new Response('\uFEFF{}'), { ...options, maxBytes: 5 }, JSON.parse),
  ).resolves.toEqual({});
});
it('composes caller cancellation with a timeout', () => {
  const caller = new AbortController();
  const signal = requestSignal(caller.signal, 30_000);
  caller.abort('caller');
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toBe('caller');
  expect(requestSignal(undefined, 30_000).aborted).toBe(false);
});
