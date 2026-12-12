import { createHmac, randomBytes } from 'node:crypto';
import { lumaConnector } from '@ocmgr/connector-luma';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, processInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  calendarMetadata,
  eventRow,
  guestRow,
} from '../../../packages/connectors/luma/test/fake-luma.js';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const { lumaFetch } = vi.hoisted(() => ({ lumaFetch: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: lumaFetch,
}));

describe.skipIf(databaseUrl() === null)('Luma authenticated durable intake', () => {
  let h: ApiHarness, id: string;
  const secret = 'whsec_fake-test-secret';
  const now = new Date('2026-09-30T12:00:00Z');
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({ now: () => now });
    id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'luma', config: {}, credentials: { apiKey: 'fake', webhookSecret: secret } },
          lumaConnector as unknown as Connector,
        ),
      )
    ).id;
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  it('rejects unauthenticated writes, ignores unsigned delivery IDs, strips transport words and processes replay-safe activity and event changes', async () => {
    const path = `/webhooks/luma/${id}`;
    const send = (body: string, stamp = String(+now / 1000), delivery = 'fake') =>
      h.request(path, {
        method: 'POST',
        token: null,
        body,
        headers: {
          'Webhook-Id': delivery,
          'Webhook-Signature': `t=${stamp},v1=${createHmac('sha256', secret).update(`${stamp}.${body}`).digest('hex')}`,
        },
      });
    const body = JSON.stringify({
      type: 'guest.registered',
      data: { ...guestRow('g'), event: eventRow('e') },
    });
    expect((await h.request(path, { method: 'POST', token: null, body })).status).toBe(401);
    expect((await send(body, String(+now / 1000 - 301))).status).toBe(401);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)),
    ).toHaveLength(0);
    const accepted = await send(body);
    expect(accepted.status).toBe(202);
    const receipt = (await accepted.json()) as { inbound_event_id: string };
    expect(await (await send(body, undefined, 'changed unsigned header')).json()).toMatchObject({
      ...receipt,
      duplicate: true,
    });
    const process = (receiptId: string) =>
      processInbound(h.t.db, h.workspaceId, receiptId, nativeInboundPrepare(h.t.db));
    lumaFetch.mockImplementation(async (url) => {
      const current = { ...eventRow('e'), name: 'Current API title after cancellation' };
      return calendarMetadata(new URL(String(url)), [current]) ?? Response.error();
    });
    await process(receipt.inbound_event_id);
    await process(receipt.inbound_event_id);
    for (const payload of [
      {
        type: 'guest.updated',
        data: { ...guestRow('g', { approval_status: 'declined' }), event: eventRow('e') },
      },
      { type: 'event.canceled', data: eventRow('e') },
      { type: 'event.updated', data: { ...eventRow('e'), name: 'Renamed after cancellation' } },
    ]) {
      const r = await send(JSON.stringify(payload));
      expect(r.status).toBe(202);
      await process(((await r.json()) as { inbound_event_id: string }).inbound_event_id);
    }
    const stored = await h.t.db.tenant(h.workspaceId, async (tx) => ({
      inbound: await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, id)),
      events: await tx.select().from(schema.communityEvents),
      activities: await tx.select().from(schema.activityEvents),
      observations: await tx.select().from(schema.observations),
    }));
    expect(stored.activities).toHaveLength(3);
    expect(
      stored.activities.find((a) => a.type === 'event_registration_cancelled')?.occurredAt,
    ).toEqual(now);
    expect(stored.events).toHaveLength(1);
    expect(stored.events[0]).toMatchObject({
      status: 'cancelled',
      title: 'Current API title after cancellation',
    });
    expect(lumaFetch).toHaveBeenCalledTimes(8);
    expect(stored.inbound.every((r) => r.status === 'processed')).toBe(true);
    expect(JSON.stringify(stored)).not.toContain('PRIVATE');
    expect(JSON.stringify(stored)).not.toContain(secret);
  });
});
