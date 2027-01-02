import { expect, it } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, UNUSUAL_SETTINGS } from '../../db/test/harness.js';
import { defineSystemJob, type JobDefinition } from '../src/define.js';
import { createWorker } from '../src/runner.js';

it.skipIf(databaseUrl() === null)(
  'reads when a job is due on a server that writes dates its own way',
  async () => {
    const t = await freshDatabase({ settings: UNUSUAL_SETTINGS });
    const name = 'test.unusual-server';
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [
        defineSystemJob({ name, schema: z.object({}), run: async () => undefined }),
      ] as unknown as JobDefinition<never>[],
    });
    try {
      await worker.start();
      const startAfter = new Date('2030-02-01T22:30:00Z');
      const id = await worker.boss.send(name, {}, { startAfter });
      if (!id) throw new Error('the job was not queued');
      expect(await worker.boss.findJobs(name, { id })).toMatchObject([{ startAfter }]);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);
