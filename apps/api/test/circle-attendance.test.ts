import { randomBytes } from 'node:crypto';
import { createCircleConnector } from '@ocmgr/connector-circle';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, processInbound, redactMember, replayInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { safeRequestPath } from '../src/inbound-webhooks.js';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const { circleFetch } = vi.hoisted(() => ({ circleFetch: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: circleFetch,
}));

describe.skipIf(databaseUrl() === null)('Circle durable attendance receipt', () => {
  let h: ApiHarness, connection: string, memberId: string;
  const secret = 'synthetic-circle-secret-123456789012345678';
  const gatewayToken = 'synthetic-gateway-delivery-token-123456789012345678';
  const now = new Date('2026-10-01T12:00:00Z');
  const payload = {
    type: 'live_event_ended',
    data: {
      event_id: 30,
      space_id: 20,
      community_id: 42,
      community_member_id: 10,
      event_name: 'PRIVATE TITLE',
      email: 'PRIVATE EMAIL',
    },
  };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({ now: () => now });
    connection = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'circle',
            config: {
              communityId: '42',
              monthlyRequestBudget: 100,
              headlessMemberId: '10',
              attendanceEvents: [
                { eventId: '30', spaceId: '20' },
                { eventId: '31', spaceId: '20' },
              ],
            },
            credentials: { token: 'synthetic', secret, hookdeckDeliveryToken: gatewayToken },
          },
          createCircleConnector() as unknown as Connector,
        ),
      )
    ).id;
    circleFetch.mockImplementation(async (url) =>
      Response.json(
        String(url).includes('community_members/')
          ? { id: 10, user_id: 77, community_id: 42 }
          : {
              id: 30,
              name: 'Event',
              space: { id: 20, community_id: 42 },
              starts_at: '2026-10-01T13:00:00Z',
              location_type: 'live_room',
            },
      ),
    );
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const send = (body: unknown = payload, key = secret, headers: Record<string, string> = {}) =>
    h.request(`/webhooks/circle/${connection}/${key}`, {
      method: 'POST',
      token: null,
      headers,
      body: JSON.stringify(body),
    });
  const process = (id: string) =>
    processInbound(h.t.db, h.workspaceId, id, nativeInboundPrepare(h.t.db));
  it('validates explicit selected-chat collection and permits disabling with selection removal', async () => {
    const change = (config: Record<string, unknown>) =>
      h.request(`/v1/connections/${connection}`, {
        method: 'PATCH',
        body: JSON.stringify({ config }),
        token: h.adminToken,
      });
    expect((await change({ chatEnabled: true })).status).toBe(400);
    expect(
      (
        await change({
          headlessMemberId: '10',
          chatEnabled: true,
          chatAccessCheck: {
            spaceId: '20',
            roomUuid: '78491644-48b5-4c66-9248-fb4287e5dcf9',
            threadId: '50',
          },
        })
      ).status,
    ).toBe(200);
    expect((await change({ chatAccessCheck: null })).status).toBe(400);
    expect((await change({ chatEnabled: false, chatAccessCheck: null })).status).toBe(200);
    // Every surface shares this refusal: attendance is selected, so the admin stays.
    expect((await change({ headlessMemberId: null })).status).toBe(400);
  });
  it('requires exact URL authentication, rejects wrong bindings and strips retained transport', async () => {
    for (const kind of ['circle', 'discourse', 'generic', 'piece'])
      expect(safeRequestPath(`/webhooks/${kind}/${connection}/${secret}`)).not.toContain(secret);
    expect((await send(payload, 'wrong')).status).toBe(401);
    // Hookdeck forwards the suffix supplied by Circle. Its added headers do not
    // authorize a missing/wrong suffix, even if a filter is changed upstream.
    for (const suffix of ['', '/wrong', `/${secret}/extra`]) {
      const response = await h.request(`/webhooks/circle/${connection}${suffix}`, {
        method: 'POST',
        token: null,
        headers: { 'x-ocmgr-gateway-token': gatewayToken, 'x-hookdeck-verified': 'true' },
        body: JSON.stringify(payload),
      });
      expect([401, 404]).toContain(response.status);
    }
    expect((await send({ ...payload, data: { ...payload.data, space_id: 21 } })).status).toBe(400);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)),
    ).toHaveLength(0);
    const response = await send(payload, secret, { 'x-ocmgr-gateway-token': gatewayToken });
    expect(response.status).toBe(202);
    const receipt = (await response.json()) as { inbound_event_id: string };
    expect(await (await send({ ...payload, ignored: 'DIFFERENT PRIVATE' })).json()).toMatchObject({
      ...receipt,
      duplicate: true,
    });
    const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    expect(stored?.rawPayload).toBeNull();
    expect(JSON.stringify(stored)).not.toMatch(/PRIVATE|event_name|email/);
    await expect(process(receipt.inbound_event_id)).rejects.toThrow('Import Circle members');
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)))[0]
        ?.status,
    ).toBe('failed');
  });
  it('recovers after member import, preserves original observation, and erases original plus replay receipts', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('fixture');
      memberId = member.id;
      await tx.insert(schema.identities).values({
        connectionId: connection,
        sourceKind: 'circle',
        externalId: '42:user:77',
        memberId,
      });
    });
    const [original] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    if (!original) throw new Error('receipt');
    const replay = await h.t.db.tenant(h.workspaceId, (tx) => replayInbound(tx, original.id));
    await process(replay.inbound_event_id);
    // A later cancellation does not erase the confirmation, and an API lacking
    // cancellation knowledge cannot restore scheduled state on replay.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.communityEvents)
        .set({ status: 'cancelled' })
        .where(eq(schema.communityEvents.connectionId, connection)),
    );
    const repeat = await h.t.db.tenant(h.workspaceId, (tx) =>
      replayInbound(tx, replay.inbound_event_id),
    );
    await process(repeat.inbound_event_id);
    const state = await h.t.db.tenant(h.workspaceId, async (tx) => ({
      rows: await tx.select().from(schema.attendanceObservations),
      activity: await tx.select().from(schema.activityEvents),
      receipts: await tx.select().from(schema.inboundEvents),
    }));
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.communityEvents)))[0]
        ?.status,
    ).toBe('cancelled');
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]?.observedAt).toEqual(now);
    expect(state.rows[0]?.occurredAt).toBeNull();
    // Announced once, whatever was replayed, and dated by the first receipt.
    expect(state.activity).toMatchObject([
      {
        type: 'circle.event_attended',
        occurredAt: now,
        payload: { title: 'Event', eventId: '30', datedBy: 'received' },
      },
    ]);
    expect(
      state.receipts
        .filter((row) => row.status === 'processed')
        .every(
          (row) =>
            (row.effects as { touchedIdentityIds?: string[] }).touchedIdentityIds?.length === 1,
        ),
    ).toBe(true);
    await redactMember(h.t.db, h.workspaceId, { memberId, reason: 'Synthetic attendance erasure' });
    const receipts = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    expect(receipts.every((row) => row.payload === null && row.rawPayload === null)).toBe(true);
    expect(
      (
        await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.attendanceObservations))
      )[0]?.redactedAt,
    ).not.toBeNull();
    const [activity] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.activityEvents),
    );
    expect(activity?.payload).toBeNull();
  });
  it('discards a genuinely new delivery about an erased account rather than retaining its payload', async () => {
    circleFetch.mockImplementation(async (url) =>
      Response.json(
        String(url).includes('community_members/')
          ? { id: 10, user_id: 77, community_id: 42 }
          : {
              id: 31,
              name: 'Other event',
              space: { id: 20, community_id: 42 },
              starts_at: '2026-10-01T13:00:00Z',
              location_type: 'live_room',
            },
      ),
    );
    const response = await send({ ...payload, data: { ...payload.data, event_id: 31 } });
    expect(response.status).toBe(202);
    const receipt = (await response.json()) as { inbound_event_id: string };
    expect(await process(receipt.inbound_event_id)).toBeNull();
    const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(stored).toMatchObject({ status: 'ignored', payload: null, rawPayload: null });
    expect(stored?.redactedAt).not.toBeNull();
  });
  it('acknowledges an authenticated setup probe as ignored and cannot ingest its replay', async () => {
    const probeConnection = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'circle',
          config: {
            communityId: '42',
            monthlyRequestBudget: 100,
            headlessMemberId: '10',
            attendanceEvents: [{ eventId: '30', spaceId: '20' }],
          },
          credentials: { token: 'synthetic', secret },
        },
        createCircleConnector() as unknown as Connector,
      ),
    );
    const probe = {
      type: 'live_event_ended',
      data: { community_id: 42, community_member_id: 10, event_id: 1, space_id: 1 },
    };
    const sendProbe = (key = secret, body: unknown = probe) =>
      h.request(`/webhooks/circle/${probeConnection.id}/${key}`, {
        method: 'POST',
        token: null,
        body: JSON.stringify(body),
      });
    const observations = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => ({
        attendance: await tx.select().from(schema.attendanceObservations),
        activity: await tx.select().from(schema.activityEvents),
        identities: await tx.select().from(schema.identities),
        events: await tx.select().from(schema.communityEvents),
      }));
    const before = await observations();
    circleFetch.mockClear();
    expect((await sendProbe('wrong')).status).toBe(401);
    expect(
      (await sendProbe(secret, { ...probe, data: { ...probe.data, community_id: 43 } })).status,
    ).toBe(400);
    expect(
      (await sendProbe(secret, { ...probe, data: { ...probe.data, community_member_id: 11 } }))
        .status,
    ).toBe(400);
    const response = await sendProbe();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, setupProbe: true });
    expect((await sendProbe()).status).toBe(200);
    const receipts = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, probeConnection.id)),
    );
    expect(receipts).toHaveLength(1);
    const original = receipts[0];
    if (!original) throw new Error('probe receipt');
    expect(original).toMatchObject({ status: 'ignored', verified: true, rawPayload: null });
    const replay = await h.t.db.tenant(h.workspaceId, (tx) => replayInbound(tx, original.id));
    await expect(process(replay.inbound_event_id)).resolves.toBeNull();
    const [replayed] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, replay.inbound_event_id)),
    );
    expect(replayed).toMatchObject({
      status: 'ignored',
      error:
        'Circle setup probe is not attendance. Nothing was imported, and replaying it will not change that.',
    });
    expect(await observations()).toEqual(before);
    expect(circleFetch).not.toHaveBeenCalled();
  });
});
