import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('Slack export upload REST contract', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('creates a path-free source and durably accepts owner-only batches with stable receipts', async () => {
    const create = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'slack-export',
        name: 'Browser history',
        config: { browserUpload: true, teamId: 'TTEST' },
      }),
    });
    expect(create.status).toBe(201);
    const { id } = (await create.json()) as { id: string };
    const body = JSON.stringify({
      batchId: 'a'.repeat(64),
      observedAt: '2026-01-01T00:00:00.000Z',
      kind: 'users',
      records: [{ id: 'UTEST', name: 'example', team_id: 'TTEST' }],
    });
    const path = `/v1/connections/${id}/slack-export`;
    expect((await h.request(path, { method: 'POST', token: h.readToken, body })).status).toBe(403);
    expect((await h.request(path, { method: 'POST', body })).status).toBe(403);
    const response = await h.request(path, { method: 'POST', token: h.adminToken, body });
    expect(response.status).toBe(202);
    const first = (await response.json()) as { inbound_event_id: string; duplicate: boolean };
    const again = await h.request(path, { method: 'POST', token: h.adminToken, body });
    expect(await again.json()).toEqual({ ...first, duplicate: true });
  });
});
