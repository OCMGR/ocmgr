/**
 * A trusted push’s verified address links an identical address from an
 * untrusted push, regardless of arrival order, in full and scoped matching.
 * Both sources are generic, so trust must distinguish them without requiring
 * two different source kinds.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';

async function genericConnection(tx: TenantTx, trusted: boolean): Promise<string> {
  const id = await seedConnection(tx, 'generic');
  await tx.execute(
    sql`update connections set config = ${JSON.stringify({ connector: 'generic', ...(trusted ? { trusted: true } : {}) })}::jsonb where id = ${id}`,
  );
  return id;
}

async function pushed(
  tx: TenantTx,
  connectionId: string,
  externalId: string,
  email: string,
  verified: boolean,
): Promise<string> {
  const run = await seedIngestRun(tx, connectionId);
  const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  if (m === undefined) throw new Error('no member row');
  const [i] = await tx
    .insert(schema.identities)
    .values({ connectionId, sourceKind: 'generic', externalId, memberId: m.id })
    .returning({ id: schema.identities.id });
  if (i === undefined) throw new Error('no identity row');
  await tx.insert(schema.observations).values([
    {
      identityId: i.id,
      field: 'email',
      value: email,
      valueNorm: email,
      verified,
      observedAt: new Date(),
      ingestRunId: run,
    },
    {
      identityId: i.id,
      field: 'name',
      value: 'Hannah Novak',
      valueNorm: 'hannah novak',
      verified: false,
      observedAt: new Date(),
      ingestRunId: run,
    },
  ]);
  return i.id;
}

describe.skipIf(databaseUrl() === null)('trusted push ↔ untrusted push', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([
    ['untrusted first, scoped match on the trusted arrival', 'untrusted-first', 'scoped'],
    ['untrusted first, full match', 'untrusted-first', 'all'],
    ['trusted first, scoped match on the untrusted arrival', 'trusted-first', 'scoped'],
  ] as const)('%s', async (_label, order, scope) => {
    const ws = await seedWorkspace(t.system);
    const { rsvp, signin, later } = await t.db.tenant(ws, async (tx) => {
      const meetup = await genericConnection(tx, false);
      const product = await genericConnection(tx, true);
      if (order === 'untrusted-first') {
        const rsvp = await pushed(tx, meetup, 'evt-1', 'hannah.novak@example.com', false);
        const signin = await pushed(tx, product, 'user-1', 'hannah.novak@example.com', true);
        return { rsvp, signin, later: signin };
      }
      const signin = await pushed(tx, product, 'user-1', 'hannah.novak@example.com', true);
      const rsvp = await pushed(tx, meetup, 'evt-1', 'hannah.novak@example.com', false);
      return { rsvp, signin, later: rsvp };
    });
    await t.db.tenant(ws, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    const report = await t.db.tenant(ws, (tx) =>
      matchIdentities(tx, scope === 'all' ? 'all' : [later]),
    );
    expect(report.links.byMethod).toEqual({ 'deterministic:verified_email': 1 });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities);
      const memberOf = (id: string) => rows.find((row) => row.id === id)?.memberId;
      expect(memberOf(rsvp)).toBe(memberOf(signin));
      const open = await tx
        .select({ id: schema.reviewItems.id })
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.status, 'open'));
      expect(open).toEqual([]);
    });
  });
});
