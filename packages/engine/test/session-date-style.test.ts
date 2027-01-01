import { randomUUID } from 'node:crypto';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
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
import { backfillSinkPage } from '../src/sinks.js';

/* The server's own date style must not reach an export or a saved position. */
describe.skipIf(databaseUrl() === null).each([
  ['SQL, DMY', '01/09/2025 13:45:01.234567 UTC'],
  ['SQL, MDY', '09/01/2025 13:45:01.234567 UTC'],
  ['German', '01.09.2025 13:45:01.234567 UTC'],
  ['Postgres, DMY', 'Mon 01 Sep 13:45:01.234567 2025 UTC'],
])('a Postgres session that starts on the %s date style', (style, saved) => {
  let t: TestDatabase;
  let pool: pg.Pool;
  let db: TenantDb;

  beforeAll(async () => {
    t = await freshDatabase();
    pool = new pg.Pool({ connectionString: t.url, max: 1 });
    db = createDb(pool);
    await pool.query(`select set_config('DateStyle', $1, false)`, [style]);
  });
  afterAll(async () => {
    await pool?.end();
    await t?.close();
  });

  async function seed(mapping: 'amplitude' | 'postgres-activities', cursor: object) {
    const ws = await seedWorkspace(t.system);
    const sinkId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const { id: identityId, memberId } = await seedIdentity(tx, connectionId);
      await tx.insert(schema.memberProfiles).values({ memberId, attrs: {} });
      for (const [id, at] of [
        [first, '2025-09-01T13:45:01.234567Z'],
        [second, '2025-09-01T13:45:01.234568Z'],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          id,
          connectionId,
          identityId,
          externalId: id,
          type: 'message',
          occurredAt: sql`${at}::timestamptz`,
        });
      await tx.insert(schema.sinks).values({
        id: sinkId,
        connectionId,
        mapping,
        name: mapping,
        kind: mapping === 'amplitude' ? 'analytics' : 'warehouse',
        subject: 'activity',
        enabled: true,
        verifiedAt: new Date(),
        topics: ['activity.created'],
        config:
          mapping === 'amplitude' ? { user_key: 'member_id', event_format: 'descriptive' } : {},
        backfillStartedAt: sql`clock_timestamp()`,
        backfillCursor: JSON.stringify({ id: first, ...cursor }),
      });
    });
    return { ws, sinkId, second };
  }

  it('sends the real time of an activity to product analytics', async () => {
    const f = await seed('amplitude', { phase: 'events', time: saved });
    const rows = await db.tenant(f.ws, async (tx) => {
      await backfillSinkPage(tx, f.sinkId, { pageSize: 1 });
      return tx.select().from(schema.sinkDeliveries);
    });
    expect(
      rows.flatMap((r) => (r.activityId ? [[r.activityId, r.analyticsEvent?.time]] : [])),
    ).toEqual([[f.second, Date.parse('2025-09-01T13:45:01.234Z')]]);
  });

  it('resumes a warehouse backfill from a position saved in the old style', async () => {
    const f = await seed('postgres-activities', { time: saved });
    const page = await db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sinkId, { pageSize: 1 }));
    expect(page.deliveries).toHaveLength(1);
    expect(JSON.parse(page.cursor ?? '')).toEqual({
      id: f.second,
      time: '2025-09-01 13:45:01.234568+00',
    });
  });
});
