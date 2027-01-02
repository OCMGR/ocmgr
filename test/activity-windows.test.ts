import { globSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

// Outcomes selects possible starts and checks coverage before the recorded
// history floor. Neither interval counts activity in a trailing window.
const exceptions = new Map([['packages/engine/src/outcomes.ts', 2]]);
const cutoff =
  /\b(?:occurred_at"?|occurredAt\s*\})\s*(?:[<>]=?|between)\s*\(?\s*(?:now|statement_timestamp|clock_timestamp)\(\)\s*-\s*(?:interval\b|make_interval\(|\$\{)/gi;
// A column on the right can have a table alias. Attribution passes it as
// ${time}, so also check the comparison with its ${since} parameter.
const left = /\b(?:occurred_at"?|occurredAt\s*\})\s*/.source;
const right = /\s*(?:(?:"?\w+"?\.)?"?occurred_at\b|\$\{[\w.]*occurredAt\s*\})/.source;
const start = new RegExp(String.raw`${left}>=?|<=?${right}|\$\{since\}\s*<=?\s*\$\{time\}`, 'gi');
const end = new RegExp(`${left}(?:<=?|between)|>=?${right}`, 'i');

/** A start with no end counts activity dated after now. */
function openBounds(source: string) {
  // The end is written beside its start, in the same few lines.
  return [...source.matchAll(start)].filter(
    ({ index }) => !end.test(source.slice(Math.max(0, index - 200), index + 300)),
  );
}

it('spots an open activity window with the lower bound on either side', () => {
  expect(openBounds('a.occurred_at >= $1')).toHaveLength(1);
  expect(openBounds(`\${since} <= a.occurred_at`)).toHaveLength(1);
  expect(openBounds(`\${since} < \${time}`)).toHaveLength(1);
  expect(openBounds('$1 <= a.occurred_at and now() >= a.occurred_at')).toHaveLength(0);
});

// Each of these has no end on purpose, or has it in another clause.
const openStarts = new Map<string, [number, string]>([
  [
    'packages/engine/src/attribution.ts',
    [2, 'a rebuild from a date and a click before a conversion'],
  ],
  ['packages/engine/src/community-actions.ts', [1, 'a list from the date the reader chose']],
  ['packages/engine/src/migration/cutover-evidence.ts', [1, 'any event after the cutover']],
  ['packages/engine/src/outcomes.ts', [1, 'the outer query ends it, on at_time']],
  ['packages/engine/src/provider-outcomes.ts', [1, 'moves a start back to the first report']],
  ['packages/engine/src/pulse.ts', [1, 'reads rows an activityWindow already chose']],
  ['packages/engine/src/query.ts', [1, 'a list from the date the reader chose']],
  ['packages/engine/src/routing/reply-rules.ts', [2, 'needsReplySql asks for a minimum age']],
  ['packages/engine/src/routing/segment-rules.ts', [2, 'the event log, which Datum dates']],
  ['packages/engine/src/sinks/activity-refresh.ts', [2, 'the query below it has the end']],
  ['packages/events/src/log.ts', [3, 'events since the date the reader chose']],
]);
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
  const open = new Map<string, number>();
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
    if (file.endsWith('.ts') && file !== 'packages/engine/src/default-report-versions.ts') {
      const starts = openBounds(source);
      if (starts.length) open.set(file, starts.length);
    }
    // Immutable report versions include a retention share and cohort date arithmetic.
    if (file === 'packages/engine/src/default-report-versions.ts') continue;
    if (/^(apps\/web|packages\/engine)\//.test(file) && percentCalculation(source))
      changes.push(file);
  }
  expect(found).toEqual(exceptions);
  expect(open).toEqual(new Map([...openStarts].map(([file, [count]]) => [file, count])));
  expect(changes).toEqual([]);
});
