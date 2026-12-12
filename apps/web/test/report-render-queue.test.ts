import { expect, it, vi } from 'vitest';
import { withReportRenderer } from '../src/api/report-render-queue.js';

it('releases slots after failures and skips work canceled while queued', async () => {
  const stop = new AbortController();
  const releases: (() => void)[] = [];
  const hold = () => new Promise<void>((resolve) => releases.push(resolve));
  const first = withReportRenderer(hold);
  const second = withReportRenderer(hold);
  const canceled = vi.fn(async () => 0);
  const third = withReportRenderer(canceled, stop.signal);
  const rejection = expect(third).rejects.toThrow();
  stop.abort();
  for (const release of releases) release();
  await Promise.all([first, second, rejection]);
  expect(canceled).not.toHaveBeenCalled();
  await expect(
    withReportRenderer(async () => {
      throw new Error('Refused chart');
    }),
  ).rejects.toThrow('Refused chart');
  await expect(withReportRenderer(async () => 'ready')).resolves.toBe('ready');
});

it('retries a busy renderer (429) and nothing else', async () => {
  const { isRendererBusy } = await import('../src/api/reports.js');
  const { ApiError } = await import('../src/api/client.js');
  expect(isRendererBusy(new ApiError(429, 'RATE_LIMITED', 'Chart rendering is busy'))).toBe(true);
  expect(isRendererBusy(new ApiError(400, 'USAGE', 'Invalid chart'))).toBe(false);
  expect(isRendererBusy(new Error('network'))).toBe(false);
});

it('asks a PNG export again while the renderer is busy, and gives up on anything else', async () => {
  const { retryWhileRendererBusy } = await import('../src/api/reports.js');
  const { ApiError } = await import('../src/api/client.js');
  const busy = new ApiError(429, 'RATE_LIMITED', 'Chart rendering is busy');
  const waits: number[] = [];
  const wait = async (ms: number) => {
    waits.push(ms);
  };
  let calls = 0;
  await expect(
    retryWhileRendererBusy(async () => {
      calls++;
      if (calls < 3) throw busy;
      return 'png';
    }, wait),
  ).resolves.toBe('png');
  expect(waits).toEqual([1000, 2000]);

  waits.length = 0;
  await expect(
    retryWhileRendererBusy(async () => {
      throw busy;
    }, wait),
  ).rejects.toBe(busy);
  expect(waits).toEqual([1000, 2000, 4000, 8000, 8000]);

  const refused = new ApiError(400, 'USAGE', 'This report has no chart');
  waits.length = 0;
  await expect(
    retryWhileRendererBusy(async () => {
      throw refused;
    }, wait),
  ).rejects.toBe(refused);
  expect(waits).toEqual([]);
});
