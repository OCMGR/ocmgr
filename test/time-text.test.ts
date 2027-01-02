import { globSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

/** A time of day written out by hand, and why. */
const exceptions = new Map([
  ['packages/db/src/instant.ts', 'the shared helper'],
  ['packages/engine/src/attention-job.ts', 'the local hour a summary is due, in its own zone'],
]);

it('writes a timestamp out in SQL only through instantKey and displayInstant', () => {
  // A copy that stops at milliseconds skips or repeats rows when it becomes a
  // cursor or a bound.
  const found = globSync('{apps,packages}/**/src/**/*.{ts,tsx,js,mjs}', {
    cwd: ROOT,
    exclude: ['**/node_modules/**', '**/dist/**', '**/test/**', '**/*.d.ts'],
  }).filter((file) => /\bHH24\b/.test(read(file)));
  expect(found.sort()).toEqual([...exceptions.keys()].sort());
});
