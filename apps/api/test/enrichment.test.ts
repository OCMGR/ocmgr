import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { setCredentials } from '@ocmgr/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('enrichment public surfaces', () => {
  let h: ApiHarness, member: string;
  beforeEach(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `enrichment:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
    member = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
  });
  afterEach(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  async function configureProvider() {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'Test enrichment',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning({ id: schema.connections.id });
      if (!connection) throw new Error('No enrichment connection');
      await setCredentials(tx, connection.id, { apiKey: 'test-key' });
    });
    return h.request('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ enrichment_caps: { pdl: 5, apollo: 0 } }),
    });
  }
  it('reports zero caps by default and restricts cap changes to admin', async () => {
    expect(await h.json('/v1/enrichment/usage', { token: h.readToken })).toMatchObject({
      providers: [
        { provider: 'pdl', cap: 0, calls: 0, hasKey: false },
        { provider: 'apollo', cap: 0 },
        { provider: 'mcp', cap: 0 },
      ],
    });
    expect(
      (
        await h.request('/v1/settings', {
          method: 'PATCH',
          token: h.readToken,
          body: JSON.stringify({ enrichment_caps: { pdl: 5, apollo: 0 } }),
        })
      ).status,
    ).toBe(403);
    const unconfigured = await h.request('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ enrichment_caps: { pdl: 5, apollo: 0 } }),
    });
    expect(unconfigured.status).toBe(400);
    expect(await unconfigured.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining('No pdl enrichment credentials') },
    });
    const changed = await configureProvider();
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ enrichmentCaps: { pdl: 5, apollo: 0 } });
  });
  it('requires write and durably queues a manual lookup without making a vendor call', async () => {
    expect((await configureProvider()).status).toBe(200);
    expect(
      (await h.request(`/v1/members/${member}/enrich`, { method: 'POST', token: h.readToken }))
        .status,
    ).toBe(403);
    const response = await h.request(`/v1/members/${member}/enrich`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ memberId: member, status: 'queued' });
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.enrichmentRequests),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ manual: true, pending: true });
  });
});
