import { afterEach, expect, it, vi } from 'vitest';
import { startExportSweeper } from '../src/export-sweeper.js';
import { sweepExportFiles } from '../src/exports.js';

vi.mock('../src/exports.js', () => ({ sweepExportFiles: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('sweeps the API directory on startup and hourly with an unref timer, and stops cleanly', async () => {
  vi.useFakeTimers();
  const interval = vi.spyOn(globalThis, 'setInterval');
  vi.mocked(sweepExportFiles).mockResolvedValue(2);
  const log = vi.fn();
  const stop = startExportSweeper({ exportDir: '/api/exports', ttlHours: 12, log });
  expect(sweepExportFiles).toHaveBeenCalledExactlyOnceWith('/api/exports', 12);
  expect(interval.mock.results[0]?.value.hasRef()).toBe(false);
  await vi.advanceTimersByTimeAsync(3_599_999);
  expect(sweepExportFiles).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sweepExportFiles).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledWith('export: 2 expired files removed');
  await stop();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(sweepExportFiles).toHaveBeenCalledTimes(2);
});

it('logs failures safely and retries on the next interval', async () => {
  vi.useFakeTimers();
  vi.mocked(sweepExportFiles)
    .mockRejectedValueOnce(new Error('/private/path'))
    .mockResolvedValue(0);
  const log = vi.fn();
  const stop = startExportSweeper({ exportDir: '/api/exports', ttlHours: 24, log });
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(log).toHaveBeenCalledExactlyOnceWith(
    'export: retention failed; check export directory permissions',
  );
  expect(sweepExportFiles).toHaveBeenCalledTimes(2);
  await stop();
});

it('does not overlap sweeps and waits for the active sweep when stopped', async () => {
  vi.useFakeTimers();
  let complete!: (count: number) => void;
  vi.mocked(sweepExportFiles).mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const stop = startExportSweeper({ exportDir: '/api/exports', ttlHours: 24, log: vi.fn() });
  await vi.advanceTimersByTimeAsync(7_200_000);
  expect(sweepExportFiles).toHaveBeenCalledTimes(1);
  const stopped = vi.fn();
  const stopping = stop().then(stopped);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  complete(0);
  await stopping;
  expect(stopped).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
