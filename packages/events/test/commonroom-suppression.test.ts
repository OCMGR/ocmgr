import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { claimAutomaticPublish, getEvent, recordEvent } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { publishEvent } from '../src/publish.js';
import { redactOutboundEvents } from '../src/redaction.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('Common Room automatic-copy policy', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it.each([false, true])(
    'suppresses only automatic copies and preserves MCP receipts (recovery=%s)',
    async (recovery) => {
      const ws = await seedDeliveryWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      await run((tx) =>
        tx.insert(schema.mcpSubscriptions).values({
          id: `sub_${randomUUID()}`,
          principal: 'api:copy-test',
          eventName: 'member.created',
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(Date.now() + 86400000),
        }),
      );
      const row = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Ada' } },
        }),
      );
      const owner = randomUUID();
      if (!recovery) await run((tx) => claimAutomaticPublish(tx, row.id, owner));
      const publish = vi.fn(async () => {});
      const hasCommonRoomDestination = vi.fn(async () => false);
      const client = {
        publish,
        hasCommonRoomDestination,
        upsertMcpDestination: async () => {},
      } as unknown as EventsClient;
      expect(
        await publishEvent(run, ws, row.id, client, recovery ? {} : { automaticJobId: owner }),
      ).toEqual({ status: 'published' });
      expect(publish.mock.calls).toHaveLength(recovery ? 2 : 1);
      expect(hasCommonRoomDestination).toHaveBeenCalledTimes(recovery ? 0 : 1);
      const current = await run((tx) => getEvent(tx, row.id));
      expect(current).toMatchObject({ attempts: 1 });
      expect(current?.publishedAt).not.toBeNull();
      const receipts = await run((tx) =>
        tx
          .select()
          .from(schema.mcpEventDeliveries)
          .where(eq(schema.mcpEventDeliveries.eventId, row.id)),
      );
      expect(receipts).toHaveLength(1);
      // A successful row is still idempotent even if subscriptions change later.
      expect(await publishEvent(run, ws, row.id, client)).toEqual({ status: 'already_published' });
      expect(publish.mock.calls).toHaveLength(recovery ? 2 : 1);
    },
  );
  it('re-reads erasure after the fresh Common Room destination preflight', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const memberId = randomUUID();
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const row = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'], profile: { name: 'Private name' } },
      }),
    );
    const owner = randomUUID();
    await run((tx) => claimAutomaticPublish(tx, row.id, owner));
    const sent: string[] = [];
    const client: Partial<EventsClient> = {
      hasCommonRoomDestination: async () => true,
      publishCurrent: async (_ws, read, options) => {
        if (options?.freshDestinations)
          await t.db.redactor(ws, (tx) => redactOutboundEvents(tx, [memberId], [], new Date()));
        const input = await read();
        if (input) sent.push(input.id);
        return null;
      },
    };
    expect(
      await publishEvent(run, ws, row.id, client as EventsClient, { automaticJobId: owner }),
    ).toEqual({
      status: 'published',
    });
    expect(sent).toEqual([row.id]);
  });
});
