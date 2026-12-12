import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/schema/index.js';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('entity image role boundary', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('lets the redactor delete tenant images but never insert or reach another tenant', async () => {
    const a = await seedWorkspace(t.system),
      b = await seedWorkspace(t.system);
    const seed = (workspace: string) =>
      t.db.tenant(workspace, async (tx) => {
        const connection = await seedConnection(tx),
          identity = await seedIdentity(tx, connection);
        await tx.insert(schema.entityImages).values({
          identityId: identity.id,
          sourceDigest: 'url',
          sourceVersion: 'url',
          contentDigest: 'image',
          image: Buffer.from('webp'),
          kind: 'photo',
        });
        return identity.id;
      });
    const own = await seed(a),
      foreign = await seed(b);
    await t.db.redactor(a, async (tx) => {
      expect(await tx.select().from(schema.entityImages)).toHaveLength(1);
      expect(
        await tx
          .delete(schema.entityImages)
          .where(eq(schema.entityImages.identityId, foreign))
          .returning(),
      ).toEqual([]);
      expect(
        await tx
          .delete(schema.entityImages)
          .where(eq(schema.entityImages.identityId, own))
          .returning(),
      ).toHaveLength(1);
    });
    expect(await t.db.tenant(b, (tx) => tx.select().from(schema.entityImages))).toHaveLength(1);
    await expectDbError(
      t.db.redactor(a, (tx) =>
        tx.insert(schema.entityImages).values({
          identityId: own,
          sourceDigest: 'url',
          sourceVersion: 'url',
          contentDigest: 'image',
          image: Buffer.from('restored'),
          kind: 'photo',
        }),
      ),
      /permission denied/i,
    );
  });
});
