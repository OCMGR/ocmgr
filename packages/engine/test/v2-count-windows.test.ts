import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  type ContactPageOptions,
  contactPage,
  oneContact,
} from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';
import { memberActivityCounts } from '../src/v2-queries.js';

it.skipIf(databaseUrl() === null)(
  'keeps calendar boundaries, selected counts and count/latest ordering consistent',
  async () => {
    const t = await freshDatabase();
    try {
      const workspace = await seedWorkspace(t.system);
      // PostgreSQL now() is fixed for this transaction. Seed exact SQL calendar
      // boundaries without a JavaScript millisecond conversion or clock drift.
      await t.db.tenant(workspace, async (tx) => {
        const connection = await seedConnection(tx);
        const richA = await seedIdentity(tx, connection);
        const richB = await seedIdentity(tx, connection);
        const quiet = await seedIdentity(tx, connection);
        const silentA = await seedIdentity(tx, connection);
        const silentB = await seedIdentity(tx, connection);
        const twin = randomUUID();
        await tx.insert(schema.identities).values({
          id: twin,
          memberId: richA.memberId,
          connectionId: connection,
          sourceKind: 'github',
          externalId: 'second-account',
        });
        for (const rich of [richA, richB]) {
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
            select ${connection}::uuid,
              case when ${rich.id}::uuid=${richA.id}::uuid and n%2=0 then ${twin}::uuid else ${rich.id}::uuid end,
              ${rich.id}::text||':'||n,'comment',at
            from (values
              (1,now()-interval '7 days'), (2,now()-interval '7 days'-interval '1 millisecond'),
              (3,now()-interval '28 days'), (4,now()-interval '28 days'-interval '1 millisecond'),
              (5,now()-interval '8 weeks'), (6,now()-interval '8 weeks'-interval '1 millisecond'),
              (7,now()-interval '12 weeks'), (8,now()-interval '12 weeks'-interval '1 millisecond'),
              (9,now()-interval '6 months'), (10,now()-interval '6 months'-interval '1 millisecond'),
              (11,now()-interval '1 year'), (12,now()-interval '1 year'-interval '1 millisecond'),
              (13,now()+interval '1 day'), (14,now()-interval '2 years')) events(n,at)`);
        }
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          values(${connection}::uuid,${quiet.id}::uuid,'quiet','comment',now()-interval '2 days')`);
        const expected = {
          activityCount7d: 1,
          activityCount28d: 3,
          activityCount8w: 5,
          activityCount12w: 7,
          activityCount6m: 9,
          activityCount1y: 11,
          activityCountAll: 14,
        };
        const absent = randomUUID();
        expect(await memberActivityCounts(tx, [])).toEqual(new Map());
        expect(await memberActivityCounts(tx, [absent])).toEqual(new Map());
        const counts = await memberActivityCounts(tx, [
          richA.memberId,
          richB.memberId,
          richA.memberId,
          silentA.memberId,
          absent,
        ]);
        expect(counts.size).toBe(2);
        expect.soft(counts.get(richA.memberId)).toEqual(expected);
        expect.soft(counts.get(richB.memberId)).toEqual(expected);
        const richIds = [richA.memberId, richB.memberId].sort();
        const silentIds = [silentA.memberId, silentB.memberId].sort();
        const allIds = [...richIds, quiet.memberId, ...silentIds];
        const options: ContactPageOptions = {
          publicUrl: 'https://fixture.example',
          limit: 200,
          offset: 0,
          direction: 'desc',
          wantsRecordCount: true,
          cols: new Set(Object.keys(expected).map((key) => key.toLowerCase())),
        };
        const page = async (overrides: Partial<ContactPageOptions> = {}) =>
          contactPage(tx, { ...options, ...overrides });
        const ids = (rows: Awaited<ReturnType<typeof page>>) =>
          rows.contacts.map((row) => row.id.slice(2));
        expect.soft(await oneContact(tx, richA.memberId, options)).toMatchObject(expected);
        const selected = await page();
        expect(ids(selected)).toEqual([...allIds].sort().reverse());
        expect(selected.recordCount).toBe(5);
        for (const row of selected.contacts) {
          const member = row.id.slice(2);
          const expectedCounts = richIds.includes(member)
            ? expected
            : Object.fromEntries(
                Object.keys(expected).map((key) => [key, member === quiet.memberId ? 1 : 0]),
              );
          expect.soft(row).toMatchObject(expectedCounts);
        }
        const defaults = await page({ cols: new Set() });
        expect(
          defaults.contacts.every((row) => Object.keys(row).sort().join(',') === 'id,name'),
        ).toBe(true);
        const ascending = await page({ sort: 'activity_count_all', direction: 'asc' });
        expect(ids(ascending)).toEqual([...silentIds, quiet.memberId, ...richIds]);
        const descending = await page({ sort: 'activity_count_all' });
        expect(ids(descending)).toEqual([...richIds, quiet.memberId, ...silentIds]);
        for (const row of descending.contacts)
          expect(row).toEqual(selected.contacts.find((other) => other.id === row.id));
        const sorted = await page({ sort: 'activity_count_28d', direction: 'asc' });
        expect(ids(sorted)).toEqual(ids(ascending));
        expect.soft(sorted.contacts.at(-1)).toMatchObject(expected);
        expect(ids(await page({ sort: 'latest_activity' }))).toEqual([
          ...richIds,
          quiet.memberId,
          ...silentIds,
        ]);
        expect(ids(await page({ sort: 'latest_activity', direction: 'asc' }))).toEqual([
          quiet.memberId,
          ...richIds,
          ...silentIds,
        ]);
        expect(ids(await page({ sort: 'activity_count_all', offset: 1, limit: 2 }))).toEqual([
          richIds[1],
          quiet.memberId,
        ]);
        expect(ids(await page({ sort: 'latest_activity', offset: 1, limit: 3 }))).toEqual([
          richIds[1],
          quiet.memberId,
          silentIds[0],
        ]);
        expect(await page({ sort: 'activity_count_all', offset: 99 })).toEqual({
          contacts: [],
          hasMore: false,
          recordCount: 5,
        });
        // These rows would put quiet above both rich contacts if ORDER BY
        // used all events since the cutoff without checking the upper bound.
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          select ${connection}::uuid,${quiet.id}::uuid,'future-'||n,'comment',now()+interval '1 day'
          from generate_series(1,5) n`);
        const ranked = await page({ sort: 'activity_count_28d', limit: 2 });
        expect(ids(ranked)).toEqual(richIds);
      });
    } finally {
      await t.close();
    }
  },
  30000,
);
