import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { eventsJobs } from '../../events/src/jobs.js';

describe.skipIf(databaseUrl() === null)('MCP sweep chain', () => {
  let db: TestDatabase;
  let boss: PgBoss;
  beforeAll(async () => {
    db = await freshDatabase();
    boss = new PgBoss({ connectionString: db.url, supervise: false, schedule: false });
    boss.on('error', () => {});
    await boss.start();
  });
  afterAll(async () => {
    await boss?.stop();
    await db?.close();
  });
  it('admits one waiting continuation and one active job under concurrent enqueues', async () => {
    const job = eventsJobs({ client: () => null }).mcpSweep;
    await boss.createQueue(job.name, job.queue);
    const send = () => boss.send(job.name, {}, job.sendOptions?.({}));
    const flood = () => Promise.all(Array.from({ length: 20 }, send));
    expect((await flood()).filter(Boolean)).toHaveLength(1);
    for (let cycle = 0; cycle < 3; cycle++) {
      const [active] = await boss.fetch(job.name);
      if (!active) throw new Error('No active sweep');
      expect((await flood()).filter(Boolean)).toHaveLength(1);
      expect(await boss.fetch(job.name)).toHaveLength(0);
      expect((await flood()).filter(Boolean)).toHaveLength(0);
      await boss.complete(job.name, active.id);
    }
    const states = await db.pool.query(
      `select state, count(*)::int as n from pgboss.job where name = $1 and state <= 'active' group by state`,
      [job.name],
    );
    expect(states.rows).toEqual([{ state: 'created', n: 1 }]);
  });
});
