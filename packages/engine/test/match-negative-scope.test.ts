/** Scoped matching must not transfer unrelated workspace assertion history. */
import { createDb, schema } from '@ocmgr/db';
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
import { matchIdentities } from '../src/match.js';
import { markKeysCurrent } from './key-version-helper.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('scoped negative assertion loading', () => {
  let t: TestDatabase;
  let ws: string;
  let candidate: string;
  const unrelated = 2000;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, connectionId, { externalId: 'candidate-a' });
      const b = await seedIdentity(tx, connectionId, { externalId: 'candidate-b' });
      candidate = a.id;
      // The loaded candidates share a key, but their negative is attached to
      // siblings with no blocking keys. Restricting by loaded identity id
      // instead of member id would silently stop honoring the negative.
      const siblings = await tx
        .insert(schema.identities)
        .values([
          { connectionId, sourceKind: 'github', externalId: 'sibling-a', memberId: a.memberId },
          { connectionId, sourceKind: 'github', externalId: 'sibling-b', memberId: b.memberId },
        ])
        .returning({ id: schema.identities.id });
      const pair = siblings.map((s) => s.id).sort();
      await tx.insert(schema.negativeAssertions).values({
        aIdentityId: pair[0] as string,
        bIdentityId: pair[1] as string,
        authorType: 'user',
        groupId: crypto.randomUUID(),
      });
      await tx.insert(schema.identityKeys).values(
        [a, b].map((i) => ({
          identityId: i.id,
          kind: 'email' as const,
          value: 'person@acme.example',
        })),
      );
      await tx
        .insert(schema.identityKeyCounts)
        .values({ kind: 'email', value: 'person@acme.example', n: 2 });
      // Mark these hand-written keys current, or matching would rebuild them
      // from the absent observations.
      await markKeysCurrent(tx);

      // Two large unrelated members can accumulate thousands of rejected
      // account pairs. No assertion between them can affect this match job.
      const members = await tx
        .insert(schema.members)
        .values([{}, {}])
        .returning({ id: schema.members.id });
      await tx.execute(sql`
        insert into ${schema.identities} (connection_id, source_kind, external_id, member_id)
        select ${connectionId}::uuid, 'github', 'unrelated-' || n,
          case when n % 2 = 0 then ${members[0]?.id}::uuid else ${members[1]?.id}::uuid end
        from generate_series(1, ${unrelated * 2}) n
      `);
      await tx.execute(sql`
        insert into ${schema.negativeAssertions} (a_identity_id, b_identity_id, author_type, group_id)
        select least(a.id, b.id), greatest(a.id, b.id), 'user', gen_random_uuid()
        from generate_series(1, ${unrelated}) n
        join ${schema.identities} a on a.external_id = 'unrelated-' || (2 * n - 1)
        join ${schema.identities} b on b.external_id = 'unrelated-' || (2 * n)
      `);
    });
  });
  afterAll(async () => t?.close());

  it('reads only relevant assertions and preserves a negative on unloaded siblings', async () => {
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report = await db.tenant(ws, (tx) => matchIdentities(tx, [candidate]));
    expect(report).toMatchObject({ identities: 2, negated: 1, candidates: 0, links: { total: 0 } });
    const reads = measured.statements.filter((s) =>
      /from "negative_assertions" inner join/.test(s.text),
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.rows).toBe(1);
  });

  it('keeps the whole-workspace path complete', async () => {
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report = await db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.total).toBe(0);
    const reads = measured.statements.filter((s) =>
      /from "negative_assertions" inner join/.test(s.text),
    );
    expect(reads[0]?.rows).toBe(unrelated + 1);
  });
});
