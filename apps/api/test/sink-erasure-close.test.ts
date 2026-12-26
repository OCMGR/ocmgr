import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { SINK_REFUSED_ERASURE_CREDENTIALS_ERROR } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pauseHosting, seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('closing a held erasure over REST', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness({ hosted: true });
    await pauseHosting(h.t);
  });
  afterAll(async () => {
    await h?.close();
  });
  async function fixture(lastError: string | null = SINK_REFUSED_ERASURE_CREDENTIALS_ERROR) {
    return h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const { memberId } = await seedIdentity(tx, connectionId);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: randomUUID(),
          kind: lastError === 'awaiting_admin_confirmation' ? 'analytics' : 'warehouse',
          mapping: lastError === 'awaiting_admin_confirmation' ? 'amplitude' : 'snowflake',
          connectionId,
        })
        .returning();
      const [delivery] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink?.id as string,
          eventId: randomUUID(),
          memberId,
          action: 'redact',
          lastError,
        })
        .returning();
      return delivery?.id as string;
    });
  }
  const route = (id: string) => `/v1/sink-deliveries/${id}/close-erasure`;
  const row = async (id: string) =>
    (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      )
    )[0];

  it('allows only stored cleanup retries and erasure resolution on REST and MCP', async () => {
    const mcp = (name: string, delivery_id: string) =>
      h.request(`/mcp/${h.workspaceId}`, {
        ...post(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: { delivery_id } },
          },
          h.adminToken,
        ),
        headers: { accept: 'application/json, text/event-stream' },
      });
    const held = await fixture();
    const preview = await mcp('close_sink_erasure', held);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ result: { content: expect.any(Array) } });
    const sample = await row(held);
    if (!sample) throw new Error('Missing sink');
    for (const action of ['redact', 'dissolve', 'upsert', 'merge']) {
      for (const transport of ['rest', 'mcp']) {
        const [delivery] = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .insert(schema.sinkDeliveries)
            .values({
              sinkId: sample.sinkId,
              eventId: randomUUID(),
              action,
              status: 'failed',
              attempts: 6,
              ...(action === 'dissolve'
                ? { subjectKind: 'organisation', organisationId: randomUUID() }
                : { memberId: sample.memberId }),
            })
            .returning(),
        );
        if (!delivery) throw new Error('Missing delivery');
        const retry = `/v1/sink-deliveries/${delivery.id}/retry`;
        expect((await h.request(retry, post({}, h.token))).status).toBe(403);
        const response =
          transport === 'rest'
            ? await h.request(retry, post({}, h.adminToken))
            : await mcp('retry_sink_delivery', delivery.id);
        const cleanup = action === 'redact' || action === 'dissolve';
        expect(response.status, await response.clone().text()).toBe(cleanup ? 200 : 402);
        expect((await row(delivery.id))?.status).toBe(cleanup ? 'pending' : 'failed');
      }
    }
  });

  it('counts and pages requested erasures before newer successes can hide them', async () => {
    const held = await row(await fixture('awaiting_admin_confirmation'));
    if (!held) throw new Error('Missing erasure fixture');
    const { sinkId, memberId } = held;
    const deletion = {
      state: 'requested' as const,
      userIds: ['ada@example.com'],
      vendorStatus: 'staging',
      days: ['2026-12-26'],
    };
    const delivery = (day: number) => ({
      sinkId,
      memberId,
      eventId: randomUUID(),
      action: 'redact',
      status: 'sent',
      createdAt: new Date(Date.UTC(2026, 10, day)),
    });
    const ids = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const rows = await tx
        .insert(schema.sinkDeliveries)
        .values([
          { ...delivery(1), deletion },
          { ...delivery(2), deletion },
          { ...delivery(3), status: 'pending', deletion },
          { ...delivery(4), deletion: { ...deletion, state: 'confirmed' } },
          delivery(5),
          { ...delivery(6), action: 'upsert' },
        ])
        .returning({ id: schema.sinkDeliveries.id });
      return rows.map((r) => r.id);
    });
    const url = `/v1/sink-deliveries?sink_id=${sinkId}&requested_erasures=true&limit=1`;
    for (const offset of [0, 1]) {
      const page = await h.json(`${url}&offset=${offset}`, {
        headers: { authorization: `Bearer ${h.readToken}` },
      });
      expect(page).toMatchObject({
        total: 2,
        deliveries: [
          { id: ids[1 - offset], deletion: { ...deletion, userIds: ['a***@example.com'] } },
        ],
      });
    }
    expect(
      await h.json(`${url}&status=pending`, {
        headers: { authorization: `Bearer ${h.adminToken}` },
      }),
    ).toMatchObject({ deliveries: [], total: 0 });
  });

  it('refuses read and write keys, which is what a non-owner holds', async () => {
    const id = await fixture();
    for (const action of ['close', 'confirm_vendor_deletion'])
      for (const token of [h.readToken, h.token])
        expect(
          (await h.request(route(id), post({ action, confirm: true, reason: 'x' }, token))).status,
        ).toBe(403);
    expect((await row(id))?.status).toBe('pending');
  });

  it('refuses non-admin confirmation over hosted MCP before reading the delivery', async () => {
    for (const token of [h.readToken, h.token]) {
      const response = await h.request(`/mcp/${h.workspaceId}`, {
        ...post(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'close_sink_erasure',
              arguments: {
                delivery_id: randomUUID(),
                action: 'confirm_vendor_deletion',
                confirm: true,
                reason: 'TICKET-1',
              },
            },
          },
          token,
        ),
        headers: {
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
        },
      });
      if (token === h.readToken) expect(response.status).toBe(403);
      else {
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          result: { isError?: boolean; content?: unknown };
        };
        expect(body.result.isError).toBe(true);
        expect(JSON.stringify(body.result.content)).toContain('admin scope');
      }
    }
  });

  it('previews, requires a reason, closes, and answers a repeat the same way', async () => {
    const id = await fixture();
    const preview = await h.json<{ status: string; warning: string }>(
      route(id),
      post({}, h.adminToken),
    );
    expect(preview.status).toBe('preview');
    expect(preview.warning).toContain('Snowflake');
    expect((await row(id))?.status).toBe('pending');
    expect(
      (await h.request(route(id), post({ confirm: true }, h.adminToken))).status,
    ).toBeGreaterThanOrEqual(400);
    const closed = await h.json<{ status: string; delivery: { status: string } }>(
      route(id),
      post({ confirm: true, reason: 'TICKET-1' }, h.adminToken),
    );
    expect(closed).toMatchObject({ status: 'closed', delivery: { status: 'skipped' } });
    expect(
      await h.json<{ status: string }>(
        route(id),
        post({ confirm: true, reason: 'TICKET-1' }, h.adminToken),
      ),
    ).toMatchObject({ status: 'already_closed' });
  });

  it('confirms an analytics hold through the existing admin route, once', async () => {
    const id = await fixture('awaiting_admin_confirmation');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          deletion: {
            state: 'awaiting_admin_confirmation',
            userIds: ['ada@example.com'],
            vendorStatus: 'unknown',
            confirmation: { userIds: ['ada@example.com'] },
          },
        })
        .where(eq(schema.sinkDeliveries.id, id)),
    );
    const body = { action: 'confirm_vendor_deletion', confirm: true, reason: 'T-1' };
    expect(
      (await h.request(route(id), post({ ...body, reason: undefined }, h.adminToken))).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await h.json(route(id), post(body, h.adminToken))).toMatchObject({
      status: 'confirmed',
      delivery: { deletion: { state: 'confirmed' } },
    });
    expect(await h.json(route(id), post(body, h.adminToken))).toMatchObject({
      status: 'already_confirmed',
    });
  });

  it('uses the URL delivery over a body one, refuses a delivery that is not held', async () => {
    const held = await fixture();
    const ordinary = await fixture(null);
    const refused = await h.request(
      route(ordinary),
      post({ delivery_id: held, confirm: true, reason: 'x' }, h.adminToken),
    );
    expect(refused.status).toBe(409);
    expect((await row(held))?.status).toBe('pending');
    expect((await row(ordinary))?.status).toBe('pending');
    const listed = await h.json<{ deliveries: { id: string }[] }>(
      `/v1/sink-deliveries?held_erasures=true&limit=200`,
      { headers: { authorization: `Bearer ${h.adminToken}` } },
    );
    expect(listed.deliveries.map((d) => d.id)).toContain(held);
    expect(listed.deliveries.map((d) => d.id)).not.toContain(ordinary);
  });
});
