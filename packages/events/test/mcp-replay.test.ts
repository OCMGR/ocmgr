import { randomBytes, randomUUID } from 'node:crypto';
import { createApiKey, revokeApiKey } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  type EventsClient,
  listEvents,
  mcpSubscriptions,
  mcpTenantId,
  publishEvent,
  recordEvent,
  recordEventsDeliverySince,
  withEventActor,
} from '../src/index.js';
import { MCP_REPLAY_LIMIT } from '../src/mcp-replay.js';

describe.skipIf(databaseUrl() === null)('MCP durable replay', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(db.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
    const key = await run((tx) =>
      createApiKey(tx, { name: 'replay', scopes: ['read'], createdBy: { type: 'system' } }),
    );
    const acked = new Set<string>();
    const publish = vi.fn(async (_input: import('../src/outpost.js').PublishInput) => {});
    const client = {
      publish,
      upsertMcpDestination: async () => {},
      attempts: async (_ws: string, input: { destinationId: string }) => ({
        attempts: [...acked].map((eventId) => ({
          eventId,
          destinationId: input.destinationId,
          status: 'success',
        })),
      }),
    } as unknown as EventsClient;
    const service = () =>
      mcpSubscriptions({
        run,
        workspaceId: ws,
        principal: { principal: `api:${key.id}` },
        client,
        verify: async () => {},
      });
    const input = {
      name: 'member.created',
      arguments: { source: 'github' },
      delivery: {
        mode: 'webhook',
        url: 'https://example.com/events',
        secret: `whsec_${randomBytes(32).toString('base64')}`,
      },
    };
    const record = (source = 'github', occurredAt = new Date()) =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          occurredAt,
          data: { member_id: randomUUID(), sources: [source] },
        }),
      );
    return { ws, run, key, acked, publish, service, input, record };
  }
  it('starts at the durable head and replays only this subscription without skipping unacked events', async () => {
    const s = await setup();
    await s.record();
    const initial = await s.service().subscribe(s.input);
    expect(initial.cursor).not.toBe('0');
    const first = await s.record('github', new Date('2020-01-01'));
    await s.record('slack');
    const second = await s.record();
    const replay = await s.service().subscribe({ ...s.input, cursor: initial.cursor });
    expect(replay.cursor).toBe(initial.cursor);
    expect(s.publish.mock.calls.map(([x]) => x.id)).toEqual(
      [first, second].map(
        (e) => `mcp.${s.ws}.${e.id}.${mcpTenantId(s.ws, `api:${s.key.id}`)}.${initial.id}`,
      ),
    );
    for (const [event] of s.publish.mock.calls) {
      expect(event.destinationId).toBe(initial.id);
      expect(event.data.cursor).toBe(initial.cursor);
    }
    const ids = s.publish.mock.calls.map(([x]) => x.id);
    s.acked.add(ids[1] as string); // Later callback arrives first.
    expect((await s.service().subscribe({ ...s.input, cursor: initial.cursor })).cursor).toBe(
      initial.cursor,
    );
    s.acked.add(ids[0] as string);
    const advanced = await s.service().subscribe({ ...s.input, cursor: initial.cursor });
    const page = await s.run((tx) => listEvents(tx, { limit: 1 }));
    expect(advanced.cursor).toBe(page.events[0]?.position);
  });
  it('records concurrent principals and skips the subscriber own changes by default', async () => {
    const s = await setup();
    await withEventActor({ type: 'api', id: s.key.id }, () => s.record());
    await withEventActor({ type: 'user', id: 'another-person' }, () => s.record());
    await s.service().subscribe({ ...s.input, cursor: '0' });
    expect(s.publish).toHaveBeenCalledTimes(1);
    expect(s.publish.mock.calls[0]?.[0].data.data).toMatchObject({
      actor: { type: 'user', id: 'another-person' },
    });
    s.publish.mockClear();
    await s.service().subscribe({
      ...s.input,
      arguments: { ...s.input.arguments, skip_self: false },
      cursor: '0',
    });
    expect(s.publish).toHaveBeenCalledTimes(2);
  });
  it('does not send the pre-subscription backlog live, and advances a quiet checkpoint safely', async () => {
    const s = await setup();
    await s.run((tx) => recordEventsDeliverySince(tx, new Date('2000-01-01')));
    const before = await s.record();
    const initial = await s.service().subscribe(s.input);
    await publishEvent(
      s.run,
      await s.run(async (tx) => tx.workspaceId),
      before.id,
      { publish: s.publish, upsertMcpDestination: async () => {} } as unknown as EventsClient,
      { publicUrl: 'https://ocmgr.test' },
    );
    expect(s.publish.mock.calls.some(([event]) => event.topic.startsWith('mcp.'))).toBe(false);
    await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.updated',
        data: { member_id: randomUUID(), changed: ['profile'] },
      }),
    );
    const quiet = await s.service().subscribe({ ...s.input, cursor: initial.cursor });
    expect(quiet.cursor).toBe(
      (await s.run((tx) => listEvents(tx, { limit: 1 }))).events[0]?.position,
    );
  });
  it('does not label a remaining page as unavailable history', async () => {
    const s = await setup();
    for (let i = 0; i < MCP_REPLAY_LIMIT + 1; i++) await s.record('slack');
    const page = await s.service().subscribe({ ...s.input, cursor: '0' });
    expect(page.truncated).toBe(false);
    expect(page.cursor).not.toBe('0');
    expect(s.publish).not.toHaveBeenCalled();
    expect((await s.service().subscribe({ ...s.input, cursor: page.cursor })).truncated).toBe(
      false,
    );
  });
  it('excludes erased history, honors maxAgeMs, and refuses invalid cursors and revoked access', async () => {
    const s = await setup();
    const erased = await s.record();
    await s.run(async (tx) => {
      const { getEvent, redactOutboundEvents } = await import('../src/index.js');
      const row = await getEvent(tx, erased.id);
      await db.db.redactor(tx.workspaceId, (redact) =>
        redactOutboundEvents(redact, [String(row?.payload.member_id)], [], new Date()),
      );
    });
    await s.record('github', new Date('2020-01-01'));
    const result = await s.service().subscribe({ ...s.input, cursor: '0', maxAgeMs: 1000 });
    expect(result.truncated).toBe(true);
    expect(s.publish).not.toHaveBeenCalled();
    await expect(s.service().subscribe({ ...s.input, cursor: 'invalid' })).rejects.toMatchObject({
      code: -32602,
    });
    await s.run((tx) => revokeApiKey(tx, s.key.id));
    await expect(s.service().subscribe({ ...s.input, cursor: '0' })).rejects.toMatchObject({
      code: -32012,
    });
  });
});
