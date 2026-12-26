import { schema } from '@ocmgr/db';
import { erasedGuard, processInbound, recordInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedWorkspace } from '../../../packages/db/test/harness.js';
import { exemptFromGate } from '../src/hosting-gate.js';
import { exemptToolCall } from '../src/mcp.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

it('keeps native erasure available when a hosted instance is read-only', () => {
  expect(exemptFromGate('POST', '/v1/members/member-id/erase')).toBe(true);
  expect(exemptToolCall({ method: 'tools/call', params: { name: 'redact_member' } })).toBe(true);
  expect(exemptFromGate('POST', '/v1/members/member-id/merge')).toBe(false);
});

describe.skipIf(databaseUrl() === null)('member-ID erasure REST authorization', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  async function fixture(workspaceId = h.workspaceId) {
    return h.t.db.tenant(workspaceId, async (tx) => {
      const c = await seedConnection(tx);
      return seedIdentity(tx, c);
    });
  }
  it('refuses read/write keys before preview, while admin preview leaves the member unchanged', async () => {
    const target = await fixture();
    const route = `/v1/members/${target.memberId}/erase`;
    for (const token of [h.readToken, h.token]) {
      expect((await h.request(route, post({}, token))).status).toBe(403);
    }
    const preview = await h.json<{
      status: string;
      memberId: string;
      preview: { scopeVersion: string };
    }>(route, post({}, h.adminToken));
    expect(preview.status).toBe('preview');
    expect(preview.memberId).toBe(target.memberId);
    expect(preview.preview.scopeVersion).toMatch(/^[a-f0-9]{64}$/);
    const erased = await h.t.db.tenant(h.workspaceId, (tx) =>
      erasedGuard(tx, [target.memberId], 'drop'),
    );
    expect(erased.size).toBe(0);
  });
  it('uses the URL member rather than an injected body member and requires the confirmed scope', async () => {
    const target = await fixture();
    const bystander = await fixture();
    const route = `/v1/members/${target.memberId}/erase`;
    const preview = await h.json<{ memberId: string; preview: { scopeVersion: string } }>(
      route,
      post({ member_id: bystander.memberId }, h.adminToken),
    );
    expect(preview.memberId).toBe(target.memberId);
    expect(
      (await h.request(route, post({ confirm: true, reason: 'request-1' }, h.adminToken))).status,
    ).toBe(400);
    const erased = await h.json<{ status: string; memberId: string }>(
      route,
      post(
        { confirm: true, scope_version: preview.preview.scopeVersion, reason: 'request-1' },
        h.adminToken,
      ),
    );
    expect(erased).toMatchObject({ status: 'erased', memberId: target.memberId });
    const erasedMembers = await h.t.db.tenant(h.workspaceId, (tx) =>
      erasedGuard(tx, [target.memberId, bystander.memberId], 'drop'),
    );
    expect([...erasedMembers]).toEqual([target.memberId]);
  });
  it('keeps the other person in a shared delivery replayable (A-admin-5)', async () => {
    const connectionId = await h.t.db.tenant(h.workspaceId, (tx) => seedConnection(tx, 'generic'));
    const receipt = await h.t.db.tenant(h.workspaceId, (tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(
          JSON.stringify({
            users: [
              { id: 'quinn', name: 'Quinn' },
              { id: 'tamsin', name: 'Tamsin' },
            ],
          }),
        ),
        verified: true,
      }),
    );
    await processInbound(h.t.db, h.workspaceId, receipt.inbound_event_id);
    const [target] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:quinn')),
    );
    if (!target) throw new Error('missing target');
    const route = `/v1/members/${target.memberId}/erase`;
    const preview = await h.json<{ preview: { scopeVersion: string } }>(
      route,
      post({}, h.adminToken),
    );
    expect(
      await h.json(
        route,
        post(
          { confirm: true, scope_version: preview.preview.scopeVersion, reason: 'request-2' },
          h.adminToken,
        ),
      ),
    ).toMatchObject({ status: 'erased' });
    expect(
      await h.json(`/v1/inbound/${receipt.inbound_event_id}`, { token: h.adminToken }),
    ).toMatchObject({ redacted: false, partiallyRedacted: true });
    const replay = await h.request(
      `/v1/inbound/${receipt.inbound_event_id}/replay`,
      post({}, h.adminToken),
    );
    expect(replay.status, await replay.clone().text()).toBe(202);
    const [retained] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(retained?.payload).toEqual({ users: [{ id: 'tamsin', name: 'Tamsin' }] });
  });

  it('cannot preview or erase a member in another tenant', async () => {
    const otherWorkspace = await seedWorkspace(h.t.system);
    const target = await fixture(otherWorkspace);
    expect(
      (await h.request(`/v1/members/${target.memberId}/erase`, post({}, h.adminToken))).status,
    ).toBe(404);
  });
});
