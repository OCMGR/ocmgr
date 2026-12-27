import { expect } from 'vitest';

/** The quickest of three runs, in milliseconds. */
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
 * It compares two times on the same machine and measures again before it fails,
 * so neither a slow machine nor a busy one fails it.
 */
export function expectLinearTime(read: (length: number) => unknown, length = 256_000): void {
  // The first run also compiles the code.
  read(length / 8);
  let ratio = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = quickest(() => read(length / 8));
    const long = quickest(() => read(length));
    // Below 50 ms the timer and the garbage collector decide the ratio.
    if (long < 50) return;
    ratio = long / short;
    if (ratio < 24) return;
  }
  expect(ratio, 'time for eight times the text').toBeLessThan(24);
}
