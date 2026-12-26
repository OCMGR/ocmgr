import { schema } from '@ocmgr/db';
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
import { boundPage } from '../src/bound-cursor.js';
import { encodeCursor, listActivity } from '../src/query.js';
import { decodeKeysetCursor } from '../src/query-helpers.js';

describe.skipIf(databaseUrl() === null)('activity keysets and projection', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('reports source event provenance and ingestion time independently of occurrence, masking addresses', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'event:someone@example.com',
        type: 'issue',
        occurredAt: new Date('2025-01-01T00:00:00Z'),
        createdAt: new Date('2026-12-01T01:00:00Z'),
      });
      const page = await listActivity(tx, { limit: 10 });
      expect(page.events[0]).toMatchObject({
        connectionId: connection,
        occurredAt: '2025-01-01T00:00:00.000Z',
        ingestedAt: '2026-12-01T01:00:00.000Z',
      });
      expect(page.events[0]?.sourceEventId).toContain('event:');
      expect(page.events[0]?.sourceEventId).not.toContain('someone@example.com');
    });
  });
  it('links Slack conversations without thread facts but leaves opaque repository refs alone', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: connection,
          sourceKind: 'slack',
          externalId: 'U123',
          memberId: member.id,
        })
        .returning();
      if (!identity) throw new Error('missing identity');
      for (const [externalId, ref, threadRef] of [
        ['reply', '#general', 'slack:C123:1790000000.000001'],
        ['opaque', 'org/webhooks', null],
        ['malformed', '#general', 'slack:C123:not-a-timestamp'],
      ] as const) {
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: identity.id,
          externalId,
          type: 'message',
          occurredAt: new Date(),
          ref,
          threadRef,
        });
      }
      const page = await listActivity(tx, { limit: 10 });
      expect(
        page.events.find((event) => event.threadRef === 'slack:C123:1790000000.000001')?.url,
      ).toBe('https://slack.com/archives/C123/p1790000000000001');
      expect(page.events.filter((event) => event.url !== undefined)).toHaveLength(1);
    });
  });
  it('pages tied and microsecond timestamps without changing titles; refuses unbound or mismatched cursors', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      const ids = [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
      ] as const;
      for (const [i, id] of ids.entries()) {
        await tx.insert(schema.activityEvents).values({
          id,
          identityId: identity.id,
          connectionId: connection,
          externalId: `page-${i}`,
          type: 'issue',
          occurredAt:
            i === 2
              ? sql`'2026-09-01 10:00:00.100001+00'::timestamptz`
              : sql`'2026-09-01 10:00:00.100002+00'::timestamptz`,
          payload: {
            title: i === 0 ? '  A title  ' : i === 1 ? '   ' : 42,
            body: 'not for the feed',
          },
        });
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await listActivity(tx, { limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...page.events.map((e) => e.id));
        expect(page.events[0]).not.toHaveProperty('payload');
        if (seen.length === 1) expect(page.events[0]?.title).toBe('  A title  ');
        else expect(page.events[0]).not.toHaveProperty('title');
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(ids);
      await expect(listActivity(tx, { limit: 1, cursor: encodeCursor(1) })).rejects.toThrow(
        /cursor/i,
      );
      // Pre-upgrade cursors included the daily bucket settings in their binding.
      const settings = { type: 'issue', tz: 'UTC', days: 7, limit: 1 };
      const old = await boundPage(ws, 'listActivity', settings, async () => ({
        nextCursor: encodeCursor(1),
      }));
      const resumed = await listActivity(tx, { ...settings, cursor: old.nextCursor });
      expect(resumed.events.map((e) => e.id)).toEqual([ids[1]]);
      expect(resumed.nextCursor).toBeDefined();
      // A second replica can still run the previous code during a rolling upgrade.
      // It will only accept the original binding, with the original settings.
      const checkOlderReplica = (cursor: string, options: { type: string }, id: string) =>
        boundPage(ws, 'listActivity', { ...options, cursor }, async ({ cursor: position }) => {
          expect(decodeKeysetCursor(position, 'activity')).toMatchObject({ id });
          return {};
        });
      await checkOlderReplica(resumed.nextCursor as string, settings, ids[1]);
      await expect(
        listActivity(tx, { ...settings, type: 'reply', cursor: resumed.nextCursor as string }),
      ).rejects.toThrow(/filters or sort/);
      const final = await listActivity(tx, { type: 'issue', cursor: resumed.nextCursor as string });
      expect(final.events.map((e) => e.id)).toEqual([ids[2]]);
      const first = await listActivity(tx, { limit: 1, type: 'issue' });
      await checkOlderReplica(first.nextCursor as string, { type: 'issue' }, ids[0]);
      await expect(
        listActivity(tx, { limit: 1, type: 'reply', cursor: first.nextCursor as string }),
      ).rejects.toThrow(/filters or sort/);
      expect(
        (await listActivity(tx, { limit: 10, type: 'issue', cursor: first.nextCursor as string }))
          .events,
      ).toHaveLength(2);
    });
  });
});
