// A separate Node process/pool: the claim test must not rely on an in-process lock.
import { randomUUID } from 'node:crypto';
import { createDb } from '@ocmgr/db';
import pg from 'pg';
import {
  claimPublishDrain,
  EVENTS_PUBLISH_BATCH_SIZE,
  type PublishDrainCursor,
} from '../../src/log.js';

const pool = new pg.Pool({ connectionString: process.env.DRAIN_TEST_DATABASE_URL, max: 2 });
const db = createDb(pool);
process.once('message', async () => {
  try {
    const rows = await Promise.all(
      [0, 1].map(async () => {
        const owner = randomUUID(),
          ids: string[] = [];
        let after: PublishDrainCursor | undefined;
        for (;;) {
          const page = await db.tenant(process.env.DRAIN_TEST_WORKSPACE as string, (tx) =>
            claimPublishDrain(tx, owner, EVENTS_PUBLISH_BATCH_SIZE, after),
          );
          ids.push(...page.map((r) => r.id));
          after = page.at(-1);
          if (page.length < EVENTS_PUBLISH_BATCH_SIZE) return ids;
        }
      }),
    );
    await pool.end();
    process.send?.({ ids: rows.flat() }, () => process.disconnect());
  } catch {
    await pool.end();
    process.exitCode = 1;
    process.send?.({ failed: true }, () => process.disconnect());
  }
});
process.send?.({ ready: true });
