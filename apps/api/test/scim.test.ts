import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('SCIM owner REST lifecycle', () => {
  let h: ApiHarness;
  let cookies: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    expect.assert(h.auth);
    cookies = (await h.signIn?.('owner@scim-api.test', {
      workspaceId: h.workspaceId,
      role: 'owner',
    })) as string[];
    const [owner] = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'owner@scim-api.test'));
    expect.assert(owner);
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: h.workspaceId,
      domain: 'scim-api.test',
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: randomUUID(),
      organizationId: h.workspaceId,
      userId: owner.id,
      domain: 'scim-api.test',
      domainVerified: true,
      issuer: 'https://idp.example.test',
      enabled: true,
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  function call(path: string, method = 'GET', body?: unknown) {
    return h.request(path, {
      method,
      token: null,
      cookies,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  }
  it('issues tokens once, lists safe metadata, rotates, revokes and disconnects', async () => {
    const created = await call('/v1/sso/scim', 'POST', { days: 30 });
    expect(created.status).toBe(200);
    const first = (await created.json()) as { token: string; credentialId: string };
    expect(first.token).toMatch(/^ba_scim_credential_/);
    const status = await call('/v1/sso/scim');
    expect(status.status).toBe(200);
    const info = await status.json();
    expect(info).toMatchObject({ state: 'connected', activeUsers: 0, groups: 0 });
    expect(JSON.stringify(info)).not.toContain(first.token);
    expect(JSON.stringify(info)).not.toContain('tokenDigest');
    const rotated = await call('/v1/sso/scim/rotate', 'POST', {});
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as { token: string };
    expect(second.token).not.toBe(first.token);
    expect(
      (await call('/v1/sso/scim/revoke', 'POST', { credentialId: first.credentialId })).status,
    ).toBe(200);
    expect((await call('/v1/sso/scim', 'DELETE')).status).toBe(200);
    expect(await (await call('/v1/sso/scim')).json()).toMatchObject({ state: 'disconnected' });
  });
});
