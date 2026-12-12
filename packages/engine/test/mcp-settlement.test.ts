import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApiKey, schema } from '@ocmgr/db';
import {
  type EventsClient,
  listEvents,
  mcpSubscriptions,
  publishEvent,
  publishMcpEvent,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { mcpCreationState } from '../../events/src/mcp-settlement.js';
import { ingest, matchIdentities, tagMember } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('settled MCP member creation', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  it.each([0, 3])(
    'suppresses creation with %i activities on the new account, in live and replay delivery',
    async (activityCount) => {
      const ws = await seedWorkspace(db.system);
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
      await run((tx) => recordEventsDeliverySince(tx, new Date('2000-01-01')));
      const key = await run((tx) =>
        createApiKey(tx, { name: 'agent', scopes: ['read'], createdBy: { type: 'system' } }),
      );
      const publish = vi.fn(async () => {});
      const client = {
        publish,
        attempts: async () => ({ attempts: [] }),
        upsertMcpDestination: async () => {},
      } as unknown as EventsClient;
      const input = {
        name: 'member.created',
        delivery: {
          mode: 'webhook',
          url: 'https://example.com/callback',
          secret: `whsec_${randomBytes(32).toString('base64')}`,
        },
      };
      const service = mcpSubscriptions({
        run,
        workspaceId: ws,
        principal: { principal: `api:${key.id}` },
        client,
        verify: async () => {},
      });
      const add = async (kind: 'github' | 'slack', email = 'same@example.com') =>
        run(async (tx) => {
          const connectionId = await seedConnection(tx, kind);
          const ingestRunId = await seedIngestRun(tx, connectionId);
          await ingest(tx, {
            connectionId,
            ingestRunId,
            fragments: [
              {
                source: kind,
                connectionId,
                externalId: kind,
                field: 'email',
                value: email,
                verified: true,
                observedAt: new Date().toISOString(),
                ingestRunId,
              },
            ],
            activities: [],
          });
          const [identity] = await tx
            .select()
            .from(schema.identities)
            .where(eq(schema.identities.connectionId, connectionId));
          if (!identity) throw new Error('missing identity');
          return identity;
        });
      const existing = await add('github');
      await run((tx) => matchIdentities(tx, [existing.id]));
      const inheritedTag = await run((tx) =>
        tagMember(tx, { memberId: existing.memberId, tag: 'Champion' }),
      );
      const sub = await service.subscribe(input);
      const fresh = await add('slack');
      if (activityCount)
        await run(async (tx) => {
          await tx.insert(schema.activityEvents).values(
            Array.from({ length: activityCount }, (_, i) => ({
              connectionId: fresh.connectionId,
              identityId: fresh.id,
              externalId: `history-${i}`,
              type: 'message',
              occurredAt: new Date(),
              payload: {},
            })),
          );
        });
      const event = (
        await run((tx) => listEvents(tx, { topic: 'member.created', limit: 20 }))
      ).events.find((e) => e.payload.member_id === fresh.memberId);
      if (!event) throw new Error('missing creation');
      await publishEvent(run, ws, event.id, client);
      expect(publish).toHaveBeenCalled();
      publish.mockClear();
      await publishMcpEvent(run, ws, event.id, `api:${key.id}`, client, 'https://ocmgr.test');
      expect((await service.subscribe({ ...input, cursor: sub.cursor })).cursor).toBe(sub.cursor);
      expect(publish).not.toHaveBeenCalled();
      const work = await run((tx) => tx.select().from(schema.mcpEventDeliveries));
      expect(work[0]?.attempts).toBe(0);
      await run((tx) => matchIdentities(tx, [fresh.id]));
      const [moved] = await run((tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.id, fresh.id)),
      );
      expect(moved?.memberId).toBe(activityCount ? fresh.memberId : existing.memberId);
      expect(moved?.initialMatchedAt).not.toBeNull();
      if (activityCount) {
        const tagged = await run((tx) =>
          tx
            .select()
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'member.tagged')),
        );
        expect(
          tagged.some(
            (e) =>
              e.payload.member_id === fresh.memberId && e.payload.tag_id === inheritedTag.tagId,
          ),
        ).toBe(true);
      }
      await publishMcpEvent(run, ws, event.id, `api:${key.id}`, client, 'https://ocmgr.test');
      await service.subscribe({ ...input, cursor: sub.cursor });
      expect(publish).not.toHaveBeenCalled();
      // No worker: a stuck account is released at the bounded deadline.
      const waiting = await add('github', 'unmatched@different.dev');
      const waitingEvent = (
        await run((tx) => listEvents(tx, { topic: 'member.created', limit: 20 }))
      ).events.find((e) => e.payload.member_id === waiting.memberId);
      if (!waitingEvent) throw new Error('missing waiting event');
      await publishEvent(run, ws, waitingEvent.id, client);
      publish.mockClear();
      await publishMcpEvent(
        run,
        ws,
        waitingEvent.id,
        `api:${key.id}`,
        client,
        'https://ocmgr.test',
      );
      expect(publish).not.toHaveBeenCalled();
      await publishMcpEvent(
        run,
        ws,
        waitingEvent.id,
        `api:${key.id}`,
        client,
        'https://ocmgr.test',
        new Date(Date.now() + 300_001),
      );
      expect(publish).toHaveBeenCalledTimes(1);
    },
  );
  it('settles pre-upgrade identities immediately after the batched backfill', async () => {
    const ws = await seedWorkspace(db.system);
    const event = await db.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      return recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: person.memberId, sources: ['github'] },
      });
    });
    expect(await db.db.tenant(ws, (tx) => mcpCreationState(tx, event.id))).toBe('pending');
    const migration = readFileSync(
      new URL('../../db/migrations/0187_mcp_settlement_existing_identities.sql', import.meta.url),
      'utf8',
    );
    await db.pool.query(migration);
    expect(await db.db.tenant(ws, (tx) => mcpCreationState(tx, event.id))).toBe('ready');
  });
  it('does not rewrite completion markers on repeated full matching', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      await seedIdentity(tx, await seedConnection(tx));
      await matchIdentities(tx, 'all');
      const before = (await tx.execute(sql`select id, ctid::text from identities`)).rows;
      await matchIdentities(tx, 'all');
      expect((await tx.execute(sql`select id, ctid::text from identities`)).rows).toEqual(before);
    });
  });
});
