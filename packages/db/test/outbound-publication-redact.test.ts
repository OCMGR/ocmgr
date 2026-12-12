import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

let t: TestDatabase;
beforeAll(async () => {
  if (databaseUrl() !== null) t = await freshDatabase();
});
afterAll(async () => {
  await t?.close();
});

it.skipIf(databaseUrl() === null)(
  'erasure keeps a failed publication failed and drops only its error detail',
  async () => {
    const ws = await seedWorkspace(t.system);
    const [failed, unpublished, clean] = [randomUUID(), randomUUID(), randomUUID()];
    await t.db.tenant(ws, async (tx) => {
      for (const id of [failed, unpublished, clean])
        await tx.execute(sql`insert into outbound_events (id, topic, payload)
          values (${id}, 'member.merged', '{"old":true}')`);
      // Both tables carry the error: Release A's publishers write the ledger
      // and its forward trigger mirrors it into the narrow table.
      await tx.execute(sql`update outbound_events set attempts = 2,
        last_error = 'provider echoed ada@example.com' where id = ${failed}`);
      await tx.execute(sql`update outbound_events set unpublished_at = now(),
        last_error = 'recorded before delivery started' where id = ${unpublished}`);
    });
    // A partial erasure rewrites the body without setting redacted_at.
    await t.db.redactor(ws, (tx) =>
      tx.execute(sql`update outbound_events set payload = '{}'
        where id = any(${sql.param([failed, unpublished, clean])}::uuid[])`),
    );
    const rows = await t.db.tenant(ws, (tx) =>
      tx.execute<{
        id: string;
        status: string;
        last_error: string | null;
        changed: boolean | null;
      }>(
        sql`select id, status, last_error, delivery_body_changed as changed
        from outbound_publications where id = any(${sql.param([failed, unpublished, clean])}::uuid[])`,
      ),
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(failed)).toMatchObject({
      status: 'failed',
      last_error: 'Delivery error detail removed by erasure.',
      changed: true,
    });
    expect(byId.get(unpublished)).toMatchObject({
      status: 'unpublished',
      last_error: 'recorded before delivery started',
    });
    expect(byId.get(clean)).toMatchObject({ status: 'pending', last_error: null });
    // The ledger is scrubbed in the same UPDATE, so the event log reader shows
    // no provider text and a later legacy write cannot forward it back.
    const ledger = await t.db.tenant(ws, (tx) =>
      tx.execute<{ id: string; status: string; last_error: string | null }>(
        sql`select id, status, last_error from outbound_events
        where id = any(${sql.param([failed, unpublished, clean])}::uuid[])`,
      ),
    );
    expect(new Map(ledger.rows.map((row) => [row.id, row]))).toEqual(
      new Map([
        [
          failed,
          { id: failed, status: 'failed', last_error: 'Delivery error detail removed by erasure.' },
        ],
        [
          unpublished,
          {
            id: unpublished,
            status: 'unpublished',
            last_error: 'recorded before delivery started',
          },
        ],
        [clean, { id: clean, status: 'pending', last_error: null }],
      ]),
    );
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update outbound_events set attempts = 3 where id = ${failed}`),
    );
    const forwarded = await t.db.tenant(ws, (tx) =>
      tx.execute<{ last_error: string | null }>(
        sql`select last_error from outbound_publications where id = ${failed}`,
      ),
    );
    expect(forwarded.rows).toEqual([{ last_error: 'Delivery error detail removed by erasure.' }]);
  },
);
