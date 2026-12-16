import { readFileSync } from 'node:fs';
import { insertJobs, updateJob } from 'pg-boss/dist/plans.js';
import { expect, it } from 'vitest';

it('never embeds pg_notify in job insert or update SQL', () => {
  for (const returnId of [true, false]) {
    expect(insertJobs('pgboss', { table: 'job', name: 'q', notify: true, returnId })).not.toContain(
      'pg_notify',
    );
  }
  expect(updateJob('pgboss', 'job', 'q', 'id', 'newest', true)).not.toContain('pg_notify');
  expect(readFileSync(new URL('../src/enqueue-many.ts', import.meta.url), 'utf8')).not.toContain(
    'pg_notify',
  );
});
