import { globSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

// The hour a summary is due is local to its zone.
const attention = 'packages/engine/src/attention-job.ts';
const localHour = `to_char(\${at.toISOString()}::timestamptz at time zone \${zone}, 'YYYY-MM-DD HH24:MI')`;

function writesTime(file: string, source: string) {
  return /\bHH24\b/i.test(file === attention ? source.replace(localHour, '') : source);
}

it('checks either case and exempts only the local summary hour', () => {
  expect(writesTime(attention, localHour)).toBe(false);
  expect(writesTime(attention, `${localHour}, to_char(at, 'hh24:mi')`)).toBe(true);
  expect(writesTime(attention, `${localHour}, ${localHour}`)).toBe(true);
});

it('writes a timestamp out in SQL only through instantKey and displayInstant', () => {
  // A copy that stops at milliseconds skips or repeats rows when it becomes a
  // cursor or a bound.
  const found = globSync('{apps,packages}/**/src/**/*.{ts,tsx,js,mjs}', {
    cwd: ROOT,
    exclude: ['**/node_modules/**', '**/dist/**', '**/test/**', '**/*.d.ts'],
  }).filter((file) => writesTime(file, read(file)));
  expect(read(attention)).toContain(localHour);
  expect(found).toEqual(['packages/db/src/instant.ts']);
});
