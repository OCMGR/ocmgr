import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const config = {
  name: 'Kong',
  authMethod: 'client_secret_basic',
  allowedGrants: ['token_exchange'],
  enabled: true,
};
describe.skipIf(databaseUrl() === null)('gateway clients REST', () => {
  let h: ApiHarness;
  let owner: string[];
  let member: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    expect.assert(h.signIn);
    owner = await h.signIn('owner@client.test', { workspaceId: h.workspaceId, role: 'owner' });
    member = await h.signIn('member@client.test', { workspaceId: h.workspaceId, role: 'member' });
  });
  afterAll(async () => {
    await h?.close();
  });
  const call = (path: string, method = 'GET', body?: unknown, cookies = owner) =>
    h.request(path, {
      method,
      token: null,
      cookies,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  it('refuses members and admin API keys on every surface', async () => {
    for (const [path, method, body] of [
      ['/v1/idp/clients', 'GET', undefined],
      ['/v1/idp/clients', 'POST', config],
      ['/v1/idp/clients/missing', 'GET', undefined],
      ['/v1/idp/clients/missing', 'PATCH', { enabled: false }],
      ['/v1/idp/clients/missing', 'DELETE', undefined],
      ['/v1/idp/clients/missing/rotate-secret', 'POST', {}],
    ] as const) {
      expect((await call(path, method, body, member)).status).toBe(403);
      expect(
        (
          await h.request(path, {
            method,
            token: h.adminToken,
            ...(body === undefined
              ? {}
              : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
          })
        ).status,
      ).toBe(403);
    }
  });
  it('returns creation/rotation secrets once and keeps previews, reads and audit secret-free', async () => {
    const preview = await call('/v1/idp/clients', 'POST', { ...config, dry_run: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).not.toHaveProperty('clientSecret');
    expect(await (await call('/v1/idp/clients')).json()).toEqual({ clients: [] });
    const added = await call('/v1/idp/clients', 'POST', config);
    expect(added.status).toBe(200);
    expect(added.headers.get('cache-control')).toContain('no-store');
    const first = (await added.json()) as {
      client: { id: string; clientId: string; secretRotatedAt: string | null };
      clientSecret: string;
    };
    expect(first.client.secretRotatedAt).toBeNull();
    expect(first.client.clientId).toMatch(/^dcl_[\w-]{32}$/);
    expect(first.clientSecret).toMatch(/^dcs_[\w-]{43}$/);
    const path = `/v1/idp/clients/${first.client.id}`;
    for (const url of ['/v1/idp/clients', path, `/v1/idp/clients?id=${first.client.id}`]) {
      const response = await call(url);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(first.clientSecret);
      expect(text).not.toContain('clientSecret');
    }
    expect(
      await (await call(`${path}/rotate-secret`, 'POST', { dry_run: true })).json(),
    ).not.toHaveProperty('clientSecret');
    const rotated = await call(`${path}/rotate-secret`, 'POST', {});
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get('cache-control')).toContain('no-store');
    const second = (await rotated.json()) as {
      clientSecret: string;
      client: { secretRotatedAt: string };
    };
    expect(second.client.secretRotatedAt).toEqual(expect.any(String));
    expect(new Date(second.client.secretRotatedAt).toISOString()).toBe(
      second.client.secretRotatedAt,
    );
    for (const url of ['/v1/idp/clients', path]) {
      expect(await (await call(url)).json()).toMatchObject({
        clients: [expect.objectContaining({ secretRotatedAt: second.client.secretRotatedAt })],
      });
    }
    expect(second.clientSecret).toMatch(/^dcs_[\w-]{43}$/);
    expect(second.clientSecret).not.toBe(first.clientSecret);
    const update = await call(path, 'PATCH', { name: 'Renamed', enabled: false });
    expect(update.status).toBe(200);
    const updated = await update.json();
    expect(updated).not.toHaveProperty('clientSecret');
    expect(updated).toMatchObject({ client: { secretRotatedAt: second.client.secretRotatedAt } });
    expect((await call(`${path}?dry_run=true`, 'DELETE', { dry_run: false })).status).toBe(400);
    expect((await call(`${path}?dry_run=no`, 'DELETE')).status).toBe(400);
    expect(await (await call(`${path}?dry_run=true`, 'DELETE')).json()).toMatchObject({
      dryRun: true,
    });
    expect((await call(path)).status).toBe(200);
    expect((await call(path, 'DELETE', { dry_run: true })).status).toBe(200);
    expect((await call(path)).status).toBe(200);
    expect((await call(path, 'DELETE')).status).toBe(200);
    expect((await call(path)).status).toBe(404);
    expect(await (await call('/v1/idp/clients')).json()).toEqual({ clients: [] });
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    const text = JSON.stringify(audit);
    expect(text).not.toContain(first.clientSecret);
    expect(text).not.toContain(second.clientSecret);
    expect(text).not.toContain('clientSecret');
    expect(audit.filter((a) => a.subjects.enterpriseClientId === first.client.id)).toHaveLength(4);
  });
});
