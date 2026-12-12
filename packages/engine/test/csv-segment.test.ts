import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addCsvToSegment, BulkLimitError, createSegment, listSegments } from '../src/labels.js';
import { redactMember } from '../src/redact.js';
import { materialiseSegment } from '../src/segment-membership.js';

describe.skipIf(databaseUrl() === null)('CSV import into a segment', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('adds only the connection’s people by hand and keeps them across evaluation and retries', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const other = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, csv);
      await seedIdentity(tx, other);
      const segment = await createSegment(tx, { name: 'Imported contacts' });
      const input = { connectionId: csv, segment: segment.id };
      expect(await addCsvToSegment(tx, input)).toMatchObject({ added: 1, memberIds: [a.memberId] });
      expect(await addCsvToSegment(tx, input)).toMatchObject({ added: 0, alreadyPresent: 1 });
      await materialiseSegment(tx, segment.id, { by: 'test' });
      expect((await listSegments(tx)).segments[0]).toMatchObject({
        explicitCount: 1,
        memberCount: 1,
      });
      await expect(addCsvToSegment(tx, { ...input, connectionId: other })).rejects.toThrow(/CSV/);
    });
  });

  it('refuses another workspace’s CSV connection, and a selection past 10,000', async () => {
    const elsewhere = await seedWorkspace(t.system);
    const foreign = await t.db.tenant(elsewhere, (tx) => seedConnection(tx, 'csv'));
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Bounded' });
      // Row-level security hides the other workspace's connection, so it is
      // refused as "not a CSV connection here" rather than read.
      await expect(
        addCsvToSegment(tx, { connectionId: foreign, segment: segment.id }),
      ).rejects.toThrow(/CSV connection in this workspace/);
      const csv = await seedConnection(tx, 'csv');
      await tx.execute(sql`
        with m as (
          insert into members (created_at) select now() from generate_series(1, 10001)
          returning id
        )
        insert into identities (connection_id, source_kind, external_id, member_id)
        select ${csv}::uuid, 'csv', 'bulk-' || row_number() over (), id from m
      `);
      const refusal = await addCsvToSegment(tx, { connectionId: csv, segment: segment.id }).catch(
        (err: unknown) => err,
      );
      expect(refusal).toBeInstanceOf(BulkLimitError);
      // About a connection, not a list the caller sent: no "named 10001", no
      // "send them in chunks".
      const message = (refusal as Error).message;
      expect(message).toMatch(/CSV connection has more than 10,000 people/);
      expect(message).not.toMatch(/named|Send them in chunks/);
      expect((await listSegments(tx)).segments[0]?.explicitCount).toBe(0);
    });
  });

  it('adds the remaining import contacts after one contact has been erased', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const erased = await seedIdentity(tx, csv);
      const retained = await seedIdentity(tx, csv);
      const segment = await createSegment(tx, { name: 'Remaining contacts' });
      return { csv, erased, retained, segment };
    });
    await redactMember(t.db, ws, {
      memberId: seeded.erased.memberId,
      reason: 'Contact requested erasure',
    });
    await t.db.tenant(ws, async (tx) => {
      expect(
        await addCsvToSegment(tx, { connectionId: seeded.csv, segment: seeded.segment.id }),
      ).toMatchObject({ added: 1, memberIds: [seeded.retained.memberId] });
      expect((await listSegments(tx)).segments[0]).toMatchObject({
        explicitCount: 1,
        memberCount: 1,
      });
    });
  });
});
