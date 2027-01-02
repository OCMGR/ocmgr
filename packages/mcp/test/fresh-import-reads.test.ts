/**
 * Every read, straight after a large community has been imported into a shared
 * database: statistics from before the import, refreshed the way the worker's
 * `statistics.refresh` job does it, then each read repeated on one connection.
 * Two faults only show here: a plan chosen for a community the statistics do
 * not know, and a plan Postgres reuses without looking at the values.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, refreshStatistics } from '@ocmgr/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import type { ExploreResult } from '../src/explore/protocol.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { importCommunity, staleStatistics } from './arriving-community.js';
import { sweep, sweepTools } from './tool-sweep-fixture.js';

/**
 * A statement is named on its fifth use and Postgres may settle on one plan for
 * every later value five uses after that, so a read can be fast nine times and
 * then time out on the tenth.
 */
const CALLS = 12;
/** Bound each read, but report any that never reached the reused plan. */
const READ_BUDGET_MS = 90_000;

async function checkRead(name: string, call: () => Promise<unknown>) {
  const started = performance.now();
  // Some fixture IDs deliberately do not exist, so ordinary refusals are expected.
  const failure = /timeout|Failed query|Estimated query cost exceeds/i;
  for (let n = 1; n <= CALLS; n++) {
    if (performance.now() - started >= READ_BUDGET_MS)
      return `${name} stopped after ${n - 1} of ${CALLS} calls at the time limit`;
    const errors: string[] = [];
    try {
      const result = await call();
      if (name === 'explore') {
        // Both explore and the calls the fixture returns can report an error as data.
        const output = result as ExploreResult;
        const replies = Array.isArray(output.value) ? [output, ...output.value] : [output];
        for (const reply of replies) {
          if (reply?.error) errors.push(`${reply.error.code} ${reply.error.message}`);
        }
      }
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      // The caller's full member–organisation join should exceed the 100,000 SQL cost ceiling.
      if (name === 'run_query' && /^Estimated query cost exceeds 100,000(?:;|$)/.test(e.message))
        continue;
      errors.push(`${e.message} ${e.cause instanceof Error ? e.cause.message : ''}`);
    }
    const error = errors.find((message) => failure.test(message));
    if (error) return `${name}, call ${n} (${error})`;
    if (name === 'run_query')
      return `${name}, call ${n} (expected a cost refusal at 100,000, remove the exception if the query now fits)`;
  }
  return undefined;
}

it('counts timeouts returned by explore and reads refused on estimated cost', async () => {
  expect(
    await checkRead('explore', async () => ({
      error: { code: 'TIMEOUT', message: 'Deadline exceeded' },
    })),
  ).toContain('explore, call 1');
  expect(
    await checkRead('explore', async () => ({
      value: [
        { error: { code: 'INVALID_INPUT', message: 'Estimated query cost exceeds 100,000' } },
      ],
    })),
  ).toContain('explore, call 1');
  expect(
    await checkRead('get_metric', async () => {
      throw new Error('Estimated query cost exceeds 100,000');
    }),
  ).toContain('get_metric, call 1');
});

it('requires the caller SQL cost refusal on every run_query call', async () => {
  const refused = async () => {
    throw new Error('Estimated query cost exceeds 100,000; narrow the range or use a rollup');
  };
  expect(await checkRead('run_query', refused)).toBeUndefined();
  let calls = 0;
  expect(await checkRead('run_query', async () => (++calls === CALLS ? [] : refused()))).toContain(
    'run_query, call 12 (expected a cost refusal',
  );
  expect(
    await checkRead('run_query', async () => {
      throw new Error('statement timeout');
    }),
  ).toContain('run_query, call 1 (statement timeout');
});

it('names a read that ran out of time before the plan could be reused', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    expect(
      await checkRead('list_connections', async () => {
        clock.mockReturnValue(READ_BUDGET_MS);
      }),
    ).toContain('list_connections stopped after 1 of 12');
  } finally {
    clock.mockRestore();
  }
});

describe.skipIf(databaseUrl() === null)('every read of a community that has just arrived', () => {
  let t: TestDatabase;
  let pool: pg.Pool;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    // Small enough that a connection is reused for every call of a read.
    pool = new pg.Pool({ connectionString: t.url, max: 2 });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    await t?.close();
  });
  it('answers before its timeout, each time it is asked', async () => {
    const { call, fixture } = sweepTools(
      { ...t, db: createDb(pool) },
      mkdtempSync(join(tmpdir(), 'ocmgr-fresh-import-')),
    );
    const { ws, ids } = await fixture('standard');
    await staleStatistics(t);
    await importCommunity(t, ws, ids.connection);
    const refreshed = await refreshStatistics(pool);
    expect(refreshed).toEqual(
      expect.arrayContaining(['public.activity_events', 'public.identities', 'public.members']),
    );
    // A second run finds nothing left to do.
    expect(await refreshStatistics(pool)).toEqual([]);

    const reads = Object.entries(sweep(ids)).filter(
      ([name, args]) => !('skip' in args) && TOOLS_BY_NAME.get(name)?.annotations.readOnlyHint,
    );
    const failures: string[] = [];
    const recent = new Date(Date.now() - 3 * 86_400_000).toISOString();
    for (const [name, args] of reads) {
      const failure = await checkRead(name, () =>
        call(ws, name, name === 'export_activity' ? { ...args, since: recent } : args, false),
      );
      if (failure) failures.push(failure);
    }
    expect(failures).toEqual([]);
  }, 600_000);
});
