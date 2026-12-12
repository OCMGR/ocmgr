/**
 * Postgres reads upper- and lowercase uuid spellings as one id and returns
 * lowercase ids. Matching must normalise the caller’s scope too, or an
 * uppercase identity id would load a neighbourhood but match none of it.
 */
import { schema } from '@ocmgr/db';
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

describe.skipIf(databaseUrl() === null)('scoped match and the case of an id', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function pair(): Promise<{ ws: string; a: string }> {
    const ws = await seedWorkspace(t.system);
    const a = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, connectionId, { externalId: 'case-a' });
      const b = await seedIdentity(tx, connectionId, { externalId: 'case-b' });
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
      return a.id;
    });
    return { ws, a };
  }

  it('scores the same pairs for an uppercase id as for its lowercase form', async () => {
    const lower = await pair();
    const upper = await pair();
    const expected = await t.db.tenant(lower.ws, (tx) => matchIdentities(tx, [lower.a]));
    expect(expected.candidates).toBeGreaterThan(0);
    const report = await t.db.tenant(upper.ws, (tx) =>
      matchIdentities(tx, [upper.a.toUpperCase()]),
    );
    expect(report).toMatchObject({
      scoped: 1,
      identities: expected.identities,
      candidates: expected.candidates,
    });
  });
});
