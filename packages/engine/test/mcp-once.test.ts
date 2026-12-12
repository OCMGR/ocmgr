import { randomBytes } from 'node:crypto';
import { createApiKey, schema } from '@ocmgr/db';
import {
  cancelMcpSubscription,
  type EventsClient,
  eventsJobs,
  mcpSubscriptions,
  publishEvent,
  publishMcpEvent,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { acceptMcpOnce, closeMcpFailures, mcpOnceAllowed } from '../../events/src/mcp-once.js';
import { mergeMembers, redactMember } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('once per member MCP delivery', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  it('admits one occurrence under concurrency, retries it, follows merges, isolates tenants and erases reservations', async () => {
    const ws = await seedWorkspace(db.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
    const { a, b, key } = await run(async (tx) => {
      const connection = await seedConnection(tx);
      await recordEventsDeliverySince(tx, new Date('2000-01-01'));
      return {
        a: await seedIdentity(tx, connection),
        b: await seedIdentity(tx, connection),
        key: await createApiKey(tx, {
          name: 'once',
          scopes: ['read'],
          createdBy: { type: 'system' },
        }),
      };
    });
    const publish = vi.fn(async (_input: import('../../events/src/outpost.js').PublishInput) => {});
    const client = {
      publish,
      attempts: async () => ({ attempts: [] }),
      upsertMcpDestination: async () => {},
      deleteMcpDestination: async () => {},
    } as unknown as EventsClient;
    const principal = `api:${key.id}`;
    const service = mcpSubscriptions({
      run,
      workspaceId: ws,
      principal: { principal },
      client,
      verify: async () => {},
    });
    const input = {
      name: 'member.tagged',
      arguments: { once_per_member: true },
      delivery: {
        mode: 'webhook',
        url: 'https://example.com/once',
        secret: `whsec_${randomBytes(32).toString('base64')}`,
      },
    };
    const sub = await service.subscribe(input);
    const event = async (member: string) => {
      const e = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.tagged',
          data: { member_id: member, tag_id: crypto.randomUUID() },
        }),
      );
      await publishEvent(run, ws, e.id, client);
      return e;
    };
    const first = await event(a.memberId);
    const second = await event(a.memberId);
    publish.mockClear();
    await Promise.all(
      [first, second].map((e) =>
        publishMcpEvent(run, ws, e.id, principal, client, 'https://ocmgr.test'),
      ),
    );
    expect(publish).toHaveBeenCalledTimes(1);
    const chosen = publish.mock.calls[0]?.[0].id;
    await service.subscribe({ ...input, cursor: sub.cursor });
    expect(publish.mock.calls.map(([p]) => p.id)).toEqual([chosen, chosen]);
    expect(await run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toHaveLength(1);
    const other = await seedWorkspace(db.system);
    expect(
      await db.db.tenant(other, (tx) => tx.select().from(schema.mcpSubscriptionMembers)),
    ).toEqual([]);
    await run((tx) =>
      mergeMembers(tx, { memberId: b.memberId, otherMemberId: a.memberId, reason: 'same person' }),
    );
    const third = await event(b.memberId);
    publish.mockClear();
    await publishMcpEvent(run, ws, third.id, principal, client, 'https://ocmgr.test');
    expect(publish).not.toHaveBeenCalled();
    await redactMember(db.db, ws, {
      memberId: b.memberId,
      reason: 'erasure request',
      actor: { type: 'system' },
    });
    expect(await run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toEqual([]);
    await cancelMcpSubscription(run, ws, client, sub.id);
  });
  it.each(['failure', 'crash'])('releases reservations after terminal publish %s', async (mode) => {
    const ws = await seedWorkspace(db.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
    const { member, key } = await run(async (tx) => {
      await recordEventsDeliverySince(tx, new Date('2000-01-01'));
      return {
        member: await seedIdentity(tx, await seedConnection(tx)),
        key: await createApiKey(tx, {
          name: 'once-failure',
          scopes: ['read'],
          createdBy: { type: 'system' },
        }),
      };
    });
    const publish = vi.fn(async () => {});
    const client = {
      publish,
      attempts: async () => ({ attempts: [] }),
      upsertMcpDestination: async () => {},
      deleteMcpDestination: async () => {},
    } as unknown as EventsClient;
    const principal = `api:${key.id}`;
    const service = mcpSubscriptions({
      run,
      workspaceId: ws,
      principal: { principal },
      client,
      verify: async () => {},
    });
    const sub = await service.subscribe({
      name: 'member.tagged',
      arguments: { once_per_member: true },
      delivery: {
        mode: 'webhook',
        url: 'https://example.com/terminal',
        secret: `whsec_${randomBytes(32).toString('base64')}`,
      },
    });
    const record = () =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'member.tagged',
          data: { member_id: member.memberId, tag_id: crypto.randomUUID() },
        }),
      );
    const first = await record();
    await publishEvent(run, ws, first.id, client);
    await run(async (tx) => {
      await tx
        .update(schema.mcpEventDeliveries)
        .set({ attempts: mode === 'failure' ? 8 : 9, lastAttemptAt: new Date('2000-01-01') })
        .where(eq(schema.mcpEventDeliveries.eventId, first.id));
      await mcpOnceAllowed(
        tx,
        { id: sub.id, arguments: { once_per_member: true } },
        { id: first.id, topic: 'member.tagged', payload: { member_id: member.memberId } },
        true,
      );
    });
    if (mode === 'failure') {
      publish.mockRejectedValueOnce(new Error('offline'));
      await expect(
        publishMcpEvent(run, ws, first.id, principal, client, 'https://ocmgr.test'),
      ).rejects.toThrow('offline');
    } else {
      const jobs = eventsJobs({ client: () => client });
      await jobs.mcpSweep.run({}, {
        db: db.db,
        now: () => new Date(),
        log: () => {},
        enqueue: async () => null,
      } as unknown as import('@ocmgr/jobs').JobContext);
    }
    expect(await run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toEqual([]);
    const next = await record();
    await publishEvent(run, ws, next.id, client);
    publish.mockClear();
    await publishMcpEvent(run, ws, next.id, principal, client, 'https://ocmgr.test');
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it('keeps accepted destinations reserved when another destination exhausts retries', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const event = {
        id: crypto.randomUUID(),
        topic: 'member.tagged',
        payload: { member_id: member.memberId },
      };
      for (const id of ['accepted', 'failed']) {
        const sub = { id, arguments: { once_per_member: true } };
        await tx.insert(schema.mcpSubscriptions).values({
          ...sub,
          principal: 'api:test',
          eventName: event.topic,
          callbackHash: 'hash',
          expiresAt: new Date(Date.now() + 60000),
        });
        await mcpOnceAllowed(tx, sub, event, true);
      }
      await acceptMcpOnce(tx, 'accepted', event.id);
      await tx
        .insert(schema.mcpEventDeliveries)
        .values({ eventId: event.id, principal: 'api:test', attempts: 9 });
      await closeMcpFailures(tx, 'api:test', new Date());
      expect(
        (await tx.select().from(schema.mcpSubscriptionMembers)).map((r) => r.subscriptionId),
      ).toEqual(['accepted']);
    });
  });
  it('deletes reservations with the subscription', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      await tx.insert(schema.mcpSubscriptions).values({
        id: 'test-cascade',
        principal: 'api:test',
        eventName: 'member.tagged',
        arguments: {},
        callbackHash: 'hash',
        expiresAt: new Date(),
      });
      await tx.insert(schema.mcpSubscriptionMembers).values({
        subscriptionId: 'test-cascade',
        memberId: member.memberId,
        eventId: crypto.randomUUID(),
      });
      await tx.delete(schema.mcpSubscriptions);
      expect(await tx.select().from(schema.mcpSubscriptionMembers)).toEqual([]);
    });
  });
  it('keeps both pre-merge selected occurrences retryable and never suppresses erasure', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const sub = { id: 'merge-retries', arguments: { once_per_member: true } };
      await tx.insert(schema.mcpSubscriptions).values({
        ...sub,
        principal: 'api:test',
        eventName: 'member.tagged',
        callbackHash: 'hash',
        expiresAt: new Date(Date.now() + 60000),
      });
      const event = (memberId: string) => ({
        id: crypto.randomUUID(),
        topic: 'member.tagged',
        payload: { member_id: memberId },
      });
      const first = event(a.memberId);
      const second = event(b.memberId);
      // Omission leaves suppression off, including repeated logical occurrences.
      for (const e of [first, event(a.memberId)])
        expect(await mcpOnceAllowed(tx, { ...sub, arguments: {} }, e, true)).toBe(true);
      expect(await tx.select().from(schema.mcpSubscriptionMembers)).toEqual([]);
      for (const e of [first, second]) expect(await mcpOnceAllowed(tx, sub, e, true)).toBe(true);
      await mergeMembers(tx, {
        memberId: b.memberId,
        otherMemberId: a.memberId,
        reason: 'same person',
      });
      for (const e of [first, second]) expect(await mcpOnceAllowed(tx, sub, e, true)).toBe(true);
      expect(await mcpOnceAllowed(tx, sub, event(b.memberId), true)).toBe(false);
      expect(
        await mcpOnceAllowed(tx, sub, { ...event(b.memberId), topic: 'member.redacted' }, true),
      ).toBe(true);
      expect(
        await mcpOnceAllowed(
          tx,
          sub,
          { id: crypto.randomUUID(), topic: 'organisation_set.entered', payload: {} },
          true,
        ),
      ).toBe(true);
      expect(await tx.select().from(schema.mcpSubscriptionMembers)).toHaveLength(2);
    });
  });
});
