import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('POST /v1/members/{id}/send-agent', () => {
  let h: ApiHarness;
  let memberId: string;
  beforeAll(async () => {
    h = await apiHarness();
    memberId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const source = await seedConnection(tx, 'github');
      return (await seedIdentity(tx, source, { externalId: 'send-agent-scope' })).memberId;
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('is admin-only: a read or write key is refused before anything is sent', async () => {
    const body = JSON.stringify({ destination_id: 'cr_does_not_matter' });
    for (const token of [h.readToken, h.token]) {
      const response = await h.request(`/v1/members/${memberId}/send-agent`, {
        method: 'POST',
        body,
        token,
      });
      expect(response.status).toBe(403);
    }
    // An admin key gets past the gate and meets the destination check.
    const admin = await h.request(`/v1/members/${memberId}/send-agent`, {
      method: 'POST',
      body,
      token: h.adminToken,
    });
    expect(admin.status).toBe(404);
  });
});
