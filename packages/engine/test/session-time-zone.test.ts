import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';

describe.skipIf(databaseUrl() === null)('a Postgres server that is not on UTC', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const identity = await seedIdentity(tx, connection);
      await tx.execute(sql`with m as (
        insert into members(id) select gen_random_uuid() returning id
      ) update identities set member_id = m.id from m where identities.id = ${identity.id}::uuid`);
      // Two hours either side of the start of this UTC week.
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${connection}::uuid, h::text, ${identity.id}::uuid, 'message',
          date_trunc('week', now(), 'UTC') + h * interval '1 hour'
        from unnest(array[-2, 2]) h`);
    });
  });
  afterAll(async () => t?.close());

  it.each(['UTC', 'America/New_York', 'Australia/Sydney'])(
    'charts member activity in UTC weeks from a %s session',
    async (zone) => {
      const pool = new pg.Pool({
        connectionString: t.url,
        max: 1,
        options: `-c timezone=${zone}`,
      });
      try {
        const page = await createDb(pool).tenant(ws, (tx) =>
          listMembers(tx, { limit: 5, include: ['activity'] }),
        );
        const active = page.members.find((m) => m.activityCount === 2);
        expect(active?.activity12w).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
      } finally {
        await pool.end();
      }
    },
  );
});
