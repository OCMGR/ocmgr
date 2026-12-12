import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitIdentity, unlink } from '../src/cluster.js';
import { negativeAssertions } from '../src/schema/index.js';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('graph mutation UUID spelling', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function pair() {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { id: `a${randomUUID().slice(1)}` });
      const b = await seedIdentity(tx, connection, { id: `b${randomUUID().slice(1)}` });
      return { ws, a, b };
    });
  }

  it('links uppercase endpoints and treats mixed-case reversed retries as the same pair', async () => {
    const { ws, a, b } = await pair();
    await t.db.tenant(ws, async (tx) => {
      const original = await linkPair(tx, a.id.toUpperCase(), b.id.toUpperCase());
      expect(await memberOf(tx, a.id)).toBe(await memberOf(tx, b.id));
      // Uppercase B sorts before lowercase a in JS, unlike their UUID order.
      const retried = await linkPair(tx, b.id.toUpperCase(), a.id);
      expect(retried).toMatchObject({ linkId: original.linkId, redundant: true, auditIds: [] });
    });
  });

  it('unlinks an uppercase link ID and preserves retry idempotence', async () => {
    const { ws, a, b } = await pair();
    const original = await t.db.tenant(ws, (tx) =>
      linkPair(tx, a.id, b.id, { linkId: `c${randomUUID().slice(1)}` }),
    );
    await t.db.tenant(ws, async (tx) => {
      const removed = await unlink(tx, original.linkId.toUpperCase(), { by: userActor });
      expect(removed.audit.map((row) => row.action)).toContain('link.removed');
      expect(await memberOf(tx, a.id)).not.toBe(await memberOf(tx, b.id));
      expect(await unlink(tx, original.linkId, { by: userActor })).toMatchObject({ auditIds: [] });
    });
  });

  it('splits an uppercase identity ID and writes canonical negative assertions', async () => {
    const { ws, a, b } = await pair();
    await t.db.tenant(ws, (tx) => linkPair(tx, a.id, b.id));
    await t.db.tenant(ws, async (tx) => {
      const result = await splitIdentity(tx, a.id.toUpperCase(), {
        by: userActor,
        withNegatives: true,
      });
      expect(result.negativeGroupId).toBeDefined();
      expect(await memberOf(tx, a.id)).not.toBe(await memberOf(tx, b.id));
      expect(
        await tx
          .select({ a: negativeAssertions.aIdentityId, b: negativeAssertions.bIdentityId })
          .from(negativeAssertions)
          .where(eq(negativeAssertions.groupId, result.negativeGroupId as string)),
      ).toEqual([{ a: a.id, b: b.id }]);
    });
  });

  it('does not invent a negative group when an uppercase identity is already alone', async () => {
    const { ws, a } = await pair();
    await t.db.tenant(ws, async (tx) => {
      const result = await splitIdentity(tx, a.id.toUpperCase(), {
        by: userActor,
        withNegatives: true,
      });
      expect(result.negativeGroupId).toBeUndefined();
    });
  });

  it('rejects a self-link even when the same UUID uses different cases', async () => {
    const { ws, a } = await pair();
    await expect(t.db.tenant(ws, (tx) => linkPair(tx, a.id, a.id.toUpperCase()))).rejects.toThrow(
      /cannot link .* to itself/,
    );
  });
});
