import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { SINK_REFUSED_ERASURE_CREDENTIALS_ERROR } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('closing a held erasure over REST', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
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
