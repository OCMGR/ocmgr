import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('instance statements REST', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  const get = vi.fn();
  const reset = vi.fn();
  const request = (path: string, token: string, body?: unknown) =>
    createApp({ db: h.t.db, dbStatements: { get, reset } }).request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  it('refuses every workspace role before accessing the instance pool', async () => {
    for (const token of [h.readToken, h.token, h.adminToken]) {
      expect((await request('/v1/ops/statements', token)).status).toBe(403);
      expect((await request('/v1/ops/statements/reset', token, { confirm: true })).status).toBe(
        403,
      );
    }
    expect(get).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });
  it('retains shared input validation without exposing statement data', async () => {
    expect((await request('/v1/ops/statements?top=101', h.adminToken)).status).toBe(400);
    expect((await request('/v1/ops/statements/reset', h.adminToken, {})).status).toBe(400);
    expect(get).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });
});
