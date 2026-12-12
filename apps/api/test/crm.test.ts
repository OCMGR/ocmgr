import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('CRM read route', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('requires authentication and validates read options', async () => {
    expect((await h.request('/v1/crm', { token: null })).status).toBe(401);
    expect((await h.request('/v1/crm?cursor=invalid', { token: h.readToken })).status).toBe(400);
    expect(await h.json('/v1/crm', { token: h.readToken })).toEqual({ records: [] });
  });
});
