import { createDb, type TenantDb, type TenantTx } from '@ocmgr/db';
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
import { defineCustomField, setCustomField } from '../src/labels.js';
import { activityShapes } from '../src/match.js';
import { listMembers } from '../src/members-list.js';
import { listOrganisations } from '../src/organisations.js';
import { segmentPredicate } from '../src/segment-filter.js';

/*
 * Every case seeds and reads in one transaction, so both sides share one now()
 * and a run that crosses a week or month boundary cannot fail.
 */
describe.skipIf(databaseUrl() === null).each(['UTC', 'America/New_York', 'Australia/Sydney'])(
  'a Postgres session that starts on %s',
  (zone) => {
    let t: TestDatabase;
    let pool: pg.Pool;
    let db: TenantDb;

    beforeAll(async () => {
      t = await freshDatabase();
      pool = new pg.Pool({ connectionString: t.url, max: 1 });
      db = createDb(pool);
      // Set on the one connection, after it opens: `options` in a supplied
      // DATABASE_URL would win over the pool's own.
      await pool.query(`select set_config('TimeZone', $1, false)`, [zone]);
    });
    afterAll(async () => {
      await pool?.end();
      await t?.close();
    });

    const inTenant = async (run: (tx: TenantTx) => Promise<void>) => {
      const ws = await seedWorkspace(t.system);
      const session = async () =>
        (await pool.query<{ zone: string }>(`select current_setting('TimeZone') as zone`)).rows[0]
          ?.zone;
      expect(await session()).toBe(zone);
      await db.tenant(ws, run);
      expect(await session()).toBe(zone);
    };

    it('charts member activity in UTC weeks', () =>
      inTenant(async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        const { id, memberId } = await seedIdentity(tx, connection);
        await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
          select ${connection}::uuid, h::text, ${id}::uuid, 'message',
            least(date_trunc('week', now(), 'UTC') + h * interval '1 hour', now())
          from unnest(array[-2, 2]) h`);
        const page = await listMembers(tx, { limit: 5, include: ['activity'] });
        expect(page.members.find((m) => m.memberId === memberId)?.activity12w).toEqual([
          0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1,
        ]);
      }));

    it('counts organisations new this UTC month', () =>
      inTenant(async (tx) => {
        await tx.execute(sql`insert into organisations(key, kind, name, member_count, first_seen)
          select 'domain:' || h || '.example', 'email_domain', 'Example ' || h, 0,
            -- Not after now, also in the first hours of a month.
            least(date_trunc('month', now(), 'UTC') + h * interval '1 hour', now())
          from unnest(array[-2, 2]) h`);
        expect(await listOrganisations(tx, {})).toMatchObject({ total: 2, newThisMonth: 1 });
      }));

    it('reads a date-only custom field as midnight UTC in a segment filter', () =>
      inTenant(async (tx) => {
        const { memberId } = await seedIdentity(tx, await seedConnection(tx));
        const field = await defineCustomField(tx, { key: 'renewal', valueType: 'date' });
        await setCustomField(tx, { memberId, field: field.key, value: '2026-06-01' });
        const matches = async (op: 'before' | 'after', value: string) => {
          const predicate = await segmentPredicate(tx, {
            filter: { field: `contact.custom.${field.key}`, op, value },
          });
          return (await tx.execute(sql`select m.id from members m where ${predicate}`)).rows.length;
        };
        expect(await matches('after', '2026-06-01T00:00:00Z')).toBe(1);
        expect(await matches('before', '2026-06-01T00:00:00Z')).toBe(0);
        expect(await matches('after', '2026-06-01T00:00:01Z')).toBe(0);
      }));

    it('keeps both activity weeks when one local day spans them', () =>
      inTenant(async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        const { id } = await seedIdentity(tx, connection);
        // The matcher's weeks turn over on Thursday 00:00 UTC, which is inside
        // one local day in both New York and Sydney.
        await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
          select ${connection}::uuid, at, ${id}::uuid, 'message', at::timestamptz
          from unnest(array['2026-01-07T23:00:00Z', '2026-01-08T01:00:00Z']) at`);
        expect((await activityShapes(tx, [id])).get(id)?.weeks).toHaveLength(2);
      }));
  },
);
