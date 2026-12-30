import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { backfillSink, bulkUnmerge, previewSinkBackfill } from '../src/index.js';
import { checkBackfill, checkBulk, mappings } from './preview-cases.js';

describe.skipIf(databaseUrl() === null)('bind previews', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each(mappings)('checks the %s audience', async (mapping) => {
    const ws = await seedWorkspace(t.system);
    await checkBackfill(
      t,
      ws,
      mapping,
      (sink) => t.db.tenant(ws, (tx) => previewSinkBackfill(tx, sink)),
      (sink, scopeVersion) =>
        t.db.tenant(ws, (tx) => backfillSink(tx, sink, scopeVersion ? { scopeVersion } : {})),
    );
    const [sink] = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinks));
    if (!sink) throw new Error('missing sink');
    const { scopeVersion } = await t.db.tenant(ws, (tx) => previewSinkBackfill(tx, sink.id));
    // Cursor and timestamp changes do not invalidate a review, even for restart.
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ backfillCursor: 'later', updatedAt: new Date() }),
    );
    expect(
      await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { scopeVersion })),
    ).toMatchObject({ cursor: 'later' });
    expect(
      await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { scopeVersion, restart: true })),
    ).not.toHaveProperty('cursor');
    await t.db.tenant(ws, (tx) => tx.update(schema.sinks).set({ fields: ['changed'] }));
    await expect(
      t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { scopeVersion, restart: true })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('binds before counting, even when a member joins during the preview', async () => {
    const ws = await seedWorkspace(t.system);
    const sink = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.sinks)
        .values({
          connectionId: await seedConnection(tx),
          name: 'Test',
          mapping: 'hubspot',
          kind: 'crm',
        })
        .returning();
      if (!row) throw new Error('missing sink');
      return row;
    });
    const review = await t.db.tenant(ws, (tx) => {
      let joined = false;
      return previewSinkBackfill(
        new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return async (query: SQLWrapper) => {
                const result = await target.execute(query);
                if (!joined && result.rows[0] && 'sum1' in result.rows[0]) {
                  joined = true;
                  await t.db.tenant(ws, (other) => other.insert(schema.members).values({}));
                }
                return result;
              };
            return Reflect.get(target, key, receiver);
          },
        }),
        sink.id,
      );
    });
    expect(review.users).toBe(1);
    await expect(
      t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { scopeVersion: review.scopeVersion })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('includes a staff-only company when the walk gains a copy to clean up', async () => {
    const ws = await seedWorkspace(t.system);
    const sinkId = randomUUID(),
      organisationId = randomUUID(),
      memberId = randomUUID(),
      tagId = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.sinks).values({
        id: sinkId,
        connectionId: await seedConnection(tx),
        name: 'Test',
        subject: 'organisation',
        mapping: 'hubspot-companies',
        kind: 'crm',
      });
      await tx.insert(schema.members).values({ id: memberId });
      await tx.insert(schema.tags).values({ id: tagId, name: 'team' });
      await tx.insert(schema.memberTags).values({ memberId, tagId });
      await tx.insert(schema.organisations).values({
        id: organisationId,
        key: 'domain:staff.example',
        kind: 'email_domain',
        name: 'Staff',
      });
      await tx.insert(schema.organisationMembers).values({ organisationId, memberId });
    });
    const preview = () => t.db.tenant(ws, (tx) => previewSinkBackfill(tx, sinkId));
    const before = await preview();
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId,
        subjectKind: 'organisation',
        organisationId,
        eventId: randomUUID(),
        status: 'sent',
        farId: 'copy',
      }),
    );
    const after = await preview();
    expect([before.groups, after.groups]).toEqual([0, 0]);
    expect(after.scopeVersion).not.toBe(before.scopeVersion);
  });
  it('checks the exact removable set', async () => {
    const ws = await seedWorkspace(t.system);
    const base = { by: userActor, reason: 'undo import' };
    await checkBulk(
      t,
      ws,
      async (connectionId) => {
        const { until, scopeVersion } = await t.db.tenant(ws, (tx) =>
          bulkUnmerge(tx, { ...base, filter: { connectionId }, dryRun: true }),
        );
        if (!until || !scopeVersion) throw new Error('missing bulk preview bounds');
        return { until, scopeVersion };
      },
      (connectionId, review) =>
        t.db.tenant(ws, (tx) =>
          bulkUnmerge(tx, {
            ...base,
            filter: { connectionId, ...(review ? { until: review.until } : {}) },
            ...(review ? { scopeVersion: review.scopeVersion } : {}),
          }),
        ),
    );
  });
  it('includes the exact microsecond, excludes later links and distinguishes forced pins', async () => {
    const ws = await seedWorkspace(t.system);
    const until = '2026-01-01T01:02:03.123456Z';
    const base = { by: userActor, reason: 'undo', filter: { until } };
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      for (const [at, pinned] of [
        [until, false],
        [until, true],
        ['2026-01-01T01:02:03.123457Z', false],
      ] as const) {
        const a = await seedIdentity(tx, connection);
        // Seed both accounts on the same member. Insert the immutable timestamp
        // directly because linkPair's Date would truncate it to milliseconds.
        const bId = randomUUID();
        await tx.insert(schema.identities).values({
          id: bId,
          connectionId: connection,
          sourceKind: 'github',
          externalId: bId,
          memberId: a.memberId,
        });
        await tx.insert(schema.links).values({
          aIdentityId: a.id < bId ? a.id : bId,
          bIdentityId: a.id < bId ? bId : a.id,
          method: 'deterministic:verified_email',
          confidence: 0.99,
          createdByType: 'system',
          pinned,
          createdAt: sql`${at}::timestamptz`,
        });
      }
    });
    const review = await t.db.tenant(ws, (tx) => bulkUnmerge(tx, { ...base, dryRun: true }));
    expect(review).toMatchObject({ until, selected: 2, pinned: 1, preview: [expect.anything()] });
    if (!review.scopeVersion) throw new Error('missing version');
    const confirm = { ...base, scopeVersion: review.scopeVersion };
    await expect(
      t.db.tenant(ws, (tx) => bulkUnmerge(tx, { ...confirm, dryRun: true })),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      t.db.tenant(ws, (tx) => bulkUnmerge(tx, { ...confirm, allowPinned: true })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await t.db.tenant(ws, (tx) => bulkUnmerge(tx, { ...confirm, allowRelink: true })),
    ).toMatchObject({ removed: 1 });
  });
});
