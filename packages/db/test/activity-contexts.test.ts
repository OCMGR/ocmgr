import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('activity context boundaries', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;
  let activityId: string;
  const hash = 'a'.repeat(64);
  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedWorkspace(t.system);
    b = await seedWorkspace(t.system);
    await t.db.tenant(a, async (tx) => {
      const c = await seedConnection(tx);
      await seedIdentity(tx, c, { activity: 1 });
      const [event] = await tx.select().from(schema.activityEvents);
      if (!event) throw new Error('missing activity');
      activityId = event.id;
      await tx.insert(schema.activityContexts).values({
        activityEventId: activityId,
        scopeHash: hash,
        contentHash: hash,
        kind: 'reply',
        targetContentHash: hash,
      });
    });
  });
  afterAll(async () => t?.close());
  it('isolates tenants and rejects a cross-tenant activity reference', async () => {
    expect(await t.db.tenant(b, (tx) => tx.select().from(schema.activityContexts))).toEqual([]);
    await expectDbError(
      t.db.tenant(b, (tx) =>
        tx
          .insert(schema.activityContexts)
          .values({ activityEventId: activityId, scopeHash: hash, contentHash: hash }),
      ),
      /foreign key|duplicate key/,
    );
    await expectDbError(
      t.db.tenant(b, (tx) =>
        tx.insert(schema.activityContexts).values({
          workspaceId: a,
          activityEventId: activityId,
          scopeHash: hash,
          contentHash: hash,
        }),
      ),
      /row-level security/,
    );
  });
  it('denies edits, deletion and truncation to the app', async () => {
    for (const statement of [
      sql`update activity_contexts set target_content_hash = null`,
      sql`delete from activity_contexts`,
      sql`truncate activity_contexts`,
    ]) {
      await expectDbError(
        t.db.tenant(a, (tx) => tx.execute(statement)),
        /permission denied|immutable/,
      );
    }
  });
  it('allows separate irreversible recipient and author erasure', async () => {
    const stamp = new Date('2026-10-25T12:00:00Z');
    await t.db.redactor(a, (tx) =>
      tx
        .update(schema.activityContexts)
        .set({ targetContentHash: null, targetRedactedAt: stamp })
        .where(eq(schema.activityContexts.activityEventId, activityId)),
    );
    const [recipientErased] = await t.db.tenant(a, (tx) =>
      tx.select().from(schema.activityContexts),
    );
    expect(recipientErased).toMatchObject({
      contentHash: hash,
      targetContentHash: null,
      authorRedactedAt: null,
      targetRedactedAt: stamp,
    });
    await expectDbError(
      t.db.redactor(a, (tx) =>
        tx.update(schema.activityContexts).set({ targetContentHash: hash, targetRedactedAt: null }),
      ),
      /immutable/,
    );
    await t.db.redactor(a, (tx) =>
      tx.update(schema.activityContexts).set({ authorRedactedAt: stamp }),
    );
    await expectDbError(
      t.db.redactor(a, (tx) => tx.update(schema.activityContexts).set({ authorRedactedAt: null })),
      /immutable/,
    );
    await expectDbError(
      t.db.redactor(a, (tx) =>
        tx.execute(sql`update activity_contexts set content_hash = ${'b'.repeat(64)}`),
      ),
      /permission denied|immutable/,
    );
  });
  it('rejects malformed and unclassified targets', async () => {
    for (const extra of [
      { contentHash: 'raw-id' },
      { kind: 'reply' as const },
      { targetContentHash: hash },
    ]) {
      await expectDbError(
        t.db.tenant(a, async (tx) => {
          const c = await seedConnection(tx);
          const identity = await seedIdentity(tx, c);
          const [event] = await tx
            .insert(schema.activityEvents)
            .values({
              connectionId: c,
              externalId: 'context',
              identityId: identity.id,
              type: 'message',
              occurredAt: new Date(),
            })
            .returning();
          if (!event) throw new Error('missing activity');
          await tx
            .insert(schema.activityContexts)
            .values({ activityEventId: event.id, scopeHash: hash, contentHash: hash, ...extra });
        }),
        /check constraint/,
      );
    }
  });
});
