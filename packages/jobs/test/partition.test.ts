import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { defineSystemJob, type JobDefinition } from '../src/define.js';
import { createWorker, type Worker } from '../src/runner.js';

describe.skipIf(databaseUrl() === null)('queue partition', () => {
  let t: TestDatabase, worker: Worker;
  let pieces = 0,
    core = 0;
  const piece = defineSystemJob({
    name: 'piece.fixture',
    schema: z.strictObject({}),
    run: async () => {
      pieces++;
    },
  });
  const route = defineSystemJob({
    name: 'route.fixture',
    schema: z.strictObject({}),
    run: async () => {
      core++;
    },
  });
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [piece, route] as unknown as JobDefinition<never>[],
      consume: (name) => name.startsWith('piece.'),
      pollingIntervalSeconds: 0.5,
    });
    await worker.start();
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });
  it('consumes piece jobs while leaving core jobs queued', async () => {
    await worker.enqueue(route, {});
    await worker.enqueue(piece, {});
    await viWait(() => pieces === 1);
    const rows = await t.pool.query<{ state: string }>(
      "select state from pgboss.job where name='route.fixture'",
    );
    expect(rows.rows.map((r) => r.state)).toEqual(['created']);
    expect(core).toBe(0);
  });
});
async function viWait(check: () => boolean) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Piece job did not run');
    await new Promise((r) => setTimeout(r, 50));
  }
}
