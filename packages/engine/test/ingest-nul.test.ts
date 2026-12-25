/**
 * A NUL or half an emoji in a source’s record must not fail its ingest page.
 * jsonb cannot hold either, so one in a name, title or payload must be made
 * storable before insertion to avoid failing the whole page on every retry.
 */
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/index.js';
import { lockIngestMembers } from '../src/ingest-page-locks.js';

describe.skipIf(databaseUrl() === null)('ingest and NUL characters', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('locks the existing member before a worker normalises a raw provider page', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId, { externalId: 'user1' });
      const owners = await lockIngestMembers(tx, connectionId, {
        fragments: [],
        activities: [],
        identityExternalIds: ['user\u00001'],
      });
      expect(owners.get(person.id)).toBe(person.memberId);
    });
  });

  it('stores a page holding NUL and half an emoji instead of failing it', async () => {
    const ws = await seedWorkspace(t.system);
    const stored = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      const at = '2026-01-01T00:00:00.000Z';
      await ingest(tx, {
        connectionId: c,
        ingestRunId: run,
        fragments: [
          {
            source: 'slack',
            connectionId: c,
            externalId: 'u\u00001',
            field: 'name',
            value: 'Ada\u0000 Lovelace',
            verified: false,
            observedAt: at,
            ingestRunId: run,
          },
          {
            source: 'slack',
            connectionId: c,
            externalId: 'u\u00001',
            field: 'handle',
            value: 'ada\u0000l',
            verified: false,
            observedAt: at,
            ingestRunId: run,
          },
        ],
        activities: [
          {
            source: 'slack',
            connectionId: c,
            externalId: 'msg\u00001',
            identityExternalId: 'u\u00001',
            type: 'message',
            occurredAt: at,
            payload: { title: 'Cut here \ud83d', 'k\u0000ey': ['a\u0000b'] },
            ingestRunId: run,
          },
        ],
      });
      const obs = await tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .orderBy(schema.observations.value);
      const [identity] = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, c));
      const [activity] = await tx
        .select({ payload: schema.activityEvents.payload })
        .from(schema.activityEvents);
      return {
        obs: obs.map((o) => o.value).sort(),
        identity: identity?.externalId,
        payload: activity?.payload,
      };
    });
    expect(stored.obs).toEqual(['Ada Lovelace', 'adal'].sort());
    expect(stored.identity).toBe('u1');
    expect(stored.payload).toMatchObject({ title: 'Cut here \ufffd' });
  });
});
