import { BLOCKING_KEY_VERSION, blockingKeys } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { rebuildKeys } from '../src/keys.js';

/** rebuildKeys writes only what changed: rows, counts and their exact deltas. */
describe.skipIf(databaseUrl() === null)('blocking keys written as a difference', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function account(tx: TenantTx, fields: Record<string, string>) {
    const connectionId = await seedConnection(tx, 'slack');
    const ingestRunId = await seedIngestRun(tx, connectionId);
    const [member] = await tx.insert(schema.members).values({}).returning();
    if (!member) throw new Error('no member');
    const [identity] = await tx
      .insert(schema.identities)
      .values({
        connectionId,
        memberId: member.id,
        sourceKind: 'slack',
        externalId: crypto.randomUUID(),
      })
      .returning();
    if (!identity) throw new Error('no identity');
    await observe(tx, identity.id, ingestRunId, fields);
    return { id: identity.id, ingestRunId };
  }
  async function observe(
    tx: TenantTx,
    identityId: string,
    ingestRunId: string,
    fields: Record<string, string>,
  ) {
    for (const [field, value] of Object.entries(fields))
      await tx.insert(schema.observations).values({
        identityId,
        field: field as 'email',
        value,
        valueNorm: value.toLowerCase(),
        verified: true,
        observedAt: new Date(),
        ingestRunId,
      });
  }
  const keys = async (tx: TenantTx, id: string) =>
    (
      await tx.execute<{ kind: string; value: string; v: number | null; xmin: string }>(
        sql`select kind::text, value, key_version as v, xmin::text from identity_keys
          where identity_id = ${id}::uuid order by kind, value`,
      )
    ).rows;
  const drift = async (tx: TenantTx) =>
    (
      await tx.execute(sql`
        (select kind, value, count(*)::int as n from identity_keys group by kind, value
          except select kind, value, n from identity_key_counts)
        union all
        (select kind, value, n from identity_key_counts
          except select kind, value, count(*)::int from identity_keys group by kind, value)`)
    ).rows;

  it('leaves unchanged rows untouched and moves counts only by real changes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const a = await account(tx, { email: 'ada@acme.com', name: 'Ada Lovelace' });
      await rebuildKeys(tx, [a.id]);
      const before = await keys(tx, a.id);
      expect(before.length).toBeGreaterThan(0);
      const counts = await tx.select().from(schema.identityKeyCounts);
      // Same observations: no row is deleted or rewritten (xmin unchanged), counts identical.
      await rebuildKeys(tx, [a.id]);
      expect(await keys(tx, a.id)).toEqual(before);
      expect(await tx.select().from(schema.identityKeyCounts)).toEqual(counts);
      expect(await drift(tx)).toEqual([]);
    });
  });

  it('adds and removes only the keys whose evidence changed, with exact deltas', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const a = await account(tx, { email: 'ada@acme.com' });
      const b = await account(tx, { email: 'ada@acme.com' });
      await rebuildKeys(tx, [a.id, b.id]);
      const email = async () =>
        (
          await tx.execute<{ n: number }>(
            sql`select n from identity_key_counts where kind = 'email' and value = 'ada@acme.com'`,
          )
        ).rows[0]?.n;
      expect(await email()).toBe(2);
      const kept = (await keys(tx, a.id)).find((k) => k.kind === 'email');
      // A new name adds its keys; the email row stays the same physical row.
      await observe(tx, a.id, a.ingestRunId, { name: 'Ada Lovelace' });
      await rebuildKeys(tx, [a.id]);
      const after = await keys(tx, a.id);
      expect(after.find((k) => k.kind === 'email')).toEqual(kept);
      expect(after.some((k) => k.kind !== 'email')).toBe(true);
      expect(await email()).toBe(2);
      expect(await drift(tx)).toEqual([]);
      // b's evidence disappears from the derivation: its row goes, the count drops by one.
      await rebuildKeys(tx, [b.id], { keyer: () => [] });
      expect(await keys(tx, b.id)).toEqual([]);
      expect(await email()).toBe(1);
      expect(await drift(tx)).toEqual([]);
    });
  });

  it('rewrites rows at an older key version and handles empty derivations', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const a = await account(tx, { email: 'grace@acme.com', name: 'Grace Hopper' });
      const empty = await account(tx, { name: 'X' });
      await rebuildKeys(tx, [a.id, empty.id], {
        keyer: (identity, options) =>
          identity.id === empty.id ? [] : blockingKeys(identity, options),
      });
      const marker = async () =>
        (
          await tx.execute<{ v: number | null }>(
            sql`select keys_version as v from identities where id = ${empty.id}::uuid`,
          )
        ).rows[0]?.v;
      // An empty derivation leaves no key row and records its completion marker.
      expect(await keys(tx, empty.id)).toEqual([]);
      expect(await marker()).toBe(BLOCKING_KEY_VERSION);
      // Mixed versions: one row stale, the rest current.
      await tx.execute(sql`update identity_keys set key_version = null
        where identity_id = ${a.id}::uuid and kind = 'email'`);
      const current = (await keys(tx, a.id)).filter((k) => k.kind !== 'email');
      expect(current.length).toBeGreaterThan(0);
      await rebuildKeys(tx, [a.id, empty.id], {
        keyer: (identity, options) =>
          identity.id === empty.id ? [] : blockingKeys(identity, options),
      });
      const rows = await keys(tx, a.id);
      expect(rows.every((k) => k.v === BLOCKING_KEY_VERSION)).toBe(true);
      expect(rows.filter((k) => k.kind === 'email')).toHaveLength(1);
      // Current-version rows are the same physical rows (xmin unchanged).
      expect(rows.filter((k) => k.kind !== 'email')).toEqual(current);
      expect(await keys(tx, empty.id)).toEqual([]);
      expect(await marker()).toBe(BLOCKING_KEY_VERSION);
      expect(await drift(tx)).toEqual([]);
    });
  });
});
