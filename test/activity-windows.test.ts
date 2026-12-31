import { globSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

// Outcomes selects possible starts and checks coverage before the recorded
// history floor. Neither interval counts activity in a trailing window.
const exceptions = new Map([['packages/engine/src/outcomes.ts', 2]]);
const cutoff =
  /\b(?:occurred_at"?|occurredAt\s*\})\s*(?:[<>]=?|between)\s*\(?\s*(?:now|statement_timestamp)\(\)\s*-\s*(?:interval\s*'[^']*days?\b|make_interval\(\s*days|\$\{)/gi;
// Catch both orders of scaling and division, including a named delta. A
// share or a change in percentage points doesn't divide a delta by a base.
function percentCalculation(source: string) {
  return source
    .replace(/^\s*\/\/.*$/gm, '')
    .split(/[;{}]/)
    .some(
      (expression) =>
        /\*\s*100\b|\b100\s*\*/.test(expression) &&
        /\/\s*[\w(]/.test(expression) &&
        /\b(?:delta|change|diff(?:erence)?)\b|[\w)]\s*-\s*[a-z_(]|\/\s*[\w.]+\)?\s*-\s*1\b/i.test(
          expression,
        ),
    );
}

it('keeps trailing activity bounds and percent changes in their shared helpers', () => {
  const found = new Map<string, number>();
  const changes: string[] = [];
  for (const file of globSync(
    ['{apps,packages}/**/src/**/*.{ts,tsx,sql}', 'packages/db/migrations/*.sql'],
    {
      cwd: ROOT,
      exclude: ['**/node_modules/**', '**/dist/**', '**/test/**', '**/*.d.ts'],
    },
  )) {
    if (file === 'packages/engine/src/activity-window.ts') continue;
    const source = read(file);
    const matches = source.match(cutoff);
    if (matches) found.set(file, matches.length);
    // Immutable report versions include a retention share and cohort date arithmetic.
    if (file === 'packages/engine/src/default-report-versions.ts') continue;
    if (/^(apps\/web|packages\/engine)\//.test(file) && percentCalculation(source))
      changes.push(file);
  }
  expect(found).toEqual(exceptions);
  expect(changes).toEqual([]);
});
