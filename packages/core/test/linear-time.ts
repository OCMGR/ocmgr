import { expect } from 'vitest';

/** The quickest of three runs, so that a busy machine slows the check, not the answer. */
function quickest(run: () => unknown): number {
  const times = [1, 2, 3].map(() => {
    const started = performance.now();
    run();
    return performance.now() - started;
  });
  return Math.min(...times);
}

/**
 * Fails when reading eight times the text takes far more than eight times as
 * long: time that grows with the square of the text takes 64 times as long.
 * It compares two times on the same machine, so a slow machine does not fail it.
 */
export function expectLinearTime(read: (length: number) => unknown, length = 256_000): void {
  const short = quickest(() => read(length / 8));
  const long = quickest(() => read(length));
  // Below 20 ms the timer and the garbage collector decide the ratio.
  if (long > 20) expect(long / short).toBeLessThan(24);
}
