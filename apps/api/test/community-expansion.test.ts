import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('native community expansion connection surface', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `expansion:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  it.each([
    {
      kind: 'verint',
      config: { baseUrl: 'https://community.example', version: '13' },
      scope: { baseUrl: 'https://other.example' },
      secret: 'apiKey',
    },
    {
      kind: 'bettermode',
      config: { networkId: 'network' },
      scope: { networkId: 'other' },
      secret: 'clientSecret',
    },
    {
      kind: 'circle',
      config: { communityId: '123', monthlyRequestBudget: 4000 },
      scope: { communityId: '456' },
      secret: 'token',
    },
    {
      kind: 'flarum',
      config: { baseUrl: 'https://forum.example', version: '1.8', userId: '9' },
      scope: { baseUrl: 'https://other.example' },
      secret: 'token',
    },
  ])(
    '$kind creates through REST with vault secrets and guards immutable identity scope',
    async ({ kind, config, scope, secret }) => {
      const response = await h.request('/v1/connections', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          kind,
          config,
          credentials: { [secret]: 'test-secret-never-returned' },
        }),
      });
      expect(response.status, await response.clone().text()).toBe(201);
      const created = (await response.json()) as { id: string };
      const detail = await h.request(`/v1/connections/${created.id}`, { token: h.adminToken });
      expect(detail.status).toBe(200);
      const value = await detail.json();
      expect(JSON.stringify(value)).toContain(kind);
      expect(JSON.stringify(value)).not.toContain('test-secret-never-returned');
      const misplaced = await h.request(`/v1/connections/${created.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ config: { [secret]: 'misplaced' } }),
      });
      expect(misplaced.status).toBe(400);
      const changed = await h.request(`/v1/connections/${created.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ config: scope }),
      });
      expect(changed.status).toBe(400);
    },
  );
});
