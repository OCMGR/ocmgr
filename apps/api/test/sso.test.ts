import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('SSO administration over REST', () => {
  let h: ApiHarness;
  let owner: string[];
  let member: string[];
  let viewer: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    expect.assert(h.auth);
    vi.spyOn(h.auth, 'fetchOidc').mockImplementation(async (input) => {
      expect(String(input)).toBe('https://idp.example.com/.well-known/openid-configuration');
      return Response.json({
        issuer: 'https://idp.example.com',
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    });
    owner = (await h.signIn?.('owner@acme.test', {
      workspaceId: h.workspaceId,
      role: 'owner',
    })) as string[];
    member = (await h.signIn?.('member@acme.test', {
      workspaceId: h.workspaceId,
      role: 'member',
    })) as string[];
    viewer = (await h.signIn?.('viewer@acme.test', {
      workspaceId: h.workspaceId,
      role: 'viewer',
    })) as string[];
  });
  afterAll(async () => {
    await h?.close();
    vi.restoreAllMocks();
  });
  function call(path: string, method = 'GET', body?: unknown, cookies = owner) {
    return h.request(path, {
      method,
      token: null,
      cookies,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  }
  it('rejects members, viewers and admin API keys on every wrapper', async () => {
    for (const [path, method, body] of [
      ['/v1/sso/scim', 'GET', undefined],
      ['/v1/sso/scim', 'POST', {}],
      ['/v1/sso/scim/rotate', 'POST', {}],
      ['/v1/sso/scim/revoke', 'POST', { credentialId: 'credential-test' }],
      ['/v1/sso/scim', 'DELETE', undefined],
      ['/v1/sso/domains', 'GET', undefined],
      ['/v1/sso/domains', 'POST', { domain: 'acme.test' }],
      ['/v1/sso/domains/acme.test/verify', 'POST', {}],
      ['/v1/sso/domains/acme.test', 'DELETE', undefined],
      ['/v1/sso/provider', 'GET', undefined],
      [
        '/v1/sso/provider',
        'PUT',
        { issuer: 'https://idp.example.com', clientId: 'client', clientSecret: 'private-value' },
      ],
      ['/v1/sso/provider', 'DELETE', undefined],
      ['/v1/sso/provider/test', 'POST', {}],
      ['/v1/settings', 'PATCH', { ssoDefaultRole: 'viewer' }],
    ] as const) {
      for (const cookies of [member, viewer])
        expect((await call(path, method, body, cookies)).status, path).toBe(403);
      const keyed = await h.request(path, {
        method,
        token: h.adminToken,
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      expect(keyed.status, path).toBe(403);
    }
  });
  it('returns DNS instructions, safe provider projections and mutation audits', async () => {
    expect((await call('/v1/sso/domains', 'POST', { domain: 'acme.test' })).status).toBe(200);
    await h.t.superuser.query(
      'update auth_sso_domain set domain_verified=true where organization_id=$1',
      [h.workspaceId],
    );
    const saved = await call('/v1/sso/provider', 'PUT', {
      issuer: 'https://idp.example.com',
      clientId: 'client',
      clientSecret: 'private-value',
      preset: 'auth0',
      displayName: 'Acme Login',
      tokenAuth: 'post',
    });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(await saved.json())).not.toContain('private-value');
    const raw = await h.t.superuser.query(
      'select oidc_config from auth_sso_provider where organization_id=$1',
      [h.workspaceId],
    );
    expect(JSON.stringify(raw.rows)).not.toContain('private-value');
    expect(JSON.stringify(await (await call('/v1/sso/provider')).json())).not.toContain(
      'private-value',
    );
    expect((await call('/v1/settings', 'PATCH', { ssoDefaultRole: 'viewer' })).status).toBe(200);
    for (const role of ['owner', 'admin'])
      expect((await call('/v1/settings', 'PATCH', { ssoDefaultRole: role })).status).toBe(400);
    expect(
      await (
        await h.request('/auth/sso/lookup?email=nonexistent@acme.test', { token: null })
      ).json(),
    ).toEqual({ sso: false });
    const enabled = await call('/v1/sso/provider', 'PUT', {
      issuer: 'https://idp.example.com',
      clientId: 'client',
      enabled: true,
    });
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({
      provider: {
        enabled: true,
        clientSecretSet: true,
        preset: 'auth0',
        displayName: 'Acme Login',
        tokenAuth: 'post',
        tokenAuthOverride: 'post',
      },
    });
    const lookup = await h.request('/auth/sso/lookup?email=nonexistent@acme.test', { token: null });
    expect(await lookup.json()).toEqual({
      sso: true,
      providerId: expect.any(String),
      preset: 'auth0',
      displayName: 'Acme Login',
      required: false,
    });
    const required = await call('/v1/sso/provider', 'PUT', {
      issuer: 'https://idp.example.com',
      clientId: 'client',
      requireSso: true,
    });
    expect(await required.json()).toMatchObject({
      provider: { requireSso: true },
      sessionsEnded: 4,
    });
    expect((await call('/v1/sso/provider', 'GET', undefined, member)).status).toBe(401);
    expect((await h.request('/v1/stats', { token: h.adminToken })).status).toBe(200);
    for (const invalid of [{ displayName: 'x'.repeat(41) }, { tokenAuth: 'invalid' }]) {
      expect(
        (
          await call('/v1/sso/provider', 'PUT', {
            issuer: 'https://idp.example.com',
            clientId: 'client',
            ...invalid,
          })
        ).status,
      ).toBe(400);
    }
    // A provider-dependent domain still cannot be removed; the policy stays.
    expect((await call('/v1/sso/domains/acme.test', 'DELETE')).status).toBe(409);
    expect(await (await call('/v1/sso/provider')).json()).toMatchObject({
      provider: { requireSso: true, status: 'verified' },
    });
    expect((await call('/v1/sso/provider', 'DELETE')).status).toBe(200);
    expect(
      await (await h.request('/auth/sso/lookup?domain=acme.test', { token: null })).json(),
    ).toEqual({
      sso: false,
    });
    expect((await call('/v1/sso/domains/acme.test', 'DELETE')).status).toBe(200);
    const rows = await h.t.superuser.query(
      "select action, after from audit_events where workspace_id=$1 and action like 'sso.%'",
      [h.workspaceId],
    );
    expect(rows.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'sso.add_sso_domain',
        'sso.set_sso_provider',
        'sso.enable_sso_provider',
        'sso.require_sso',
        'sso.remove_sso_provider',
        'sso.remove_sso_domain',
      ]),
    );
    expect(JSON.stringify(rows.rows)).not.toContain('private-value');
    expect(rows.rows.find((row) => row.action === 'sso.require_sso')?.after).toEqual({
      sessionsEnded: 4,
      agentConnectionsEnded: 0,
    });
  });
  it('saves and enables manual SAML through the same owner REST boundary', async () => {
    expect((await call('/v1/sso/domains', 'POST', { domain: 'saml.test' })).status).toBe(200);
    await h.t.superuser.query(
      'update auth_sso_domain set domain_verified=true where organization_id=$1',
      [h.workspaceId],
    );
    const body = {
      protocol: 'saml',
      domain: 'saml.test',
      displayName: 'SAML Login',
      enabled: true,
      manual: {
        entryPoint: 'https://idp.example.com/sso',
        idpEntityId: 'https://idp.example.com/entity',
        certificate: readFileSync(
          new URL('../../../packages/auth/test/fixtures/saml/idp-cert.pem', import.meta.url),
          'utf8',
        ),
      },
    };
    member = (await h.signIn?.('member@acme.test', {
      workspaceId: h.workspaceId,
      role: 'member',
    })) as string[];
    expect((await call('/v1/sso/provider', 'PUT', body, member)).status).toBe(403);
    const created = await call('/v1/sso/provider', 'PUT', body);
    expect(created.status).toBe(200);
    const result = (await created.json()) as {
      provider: { providerId: string; saml: { acsUrl: string; metadataUrl: string } };
    };
    expect(result).toMatchObject({
      provider: {
        protocol: 'saml',
        enabled: false,
        clientSecretSet: false,
        saml: {
          idpEntityId: body.manual.idpEntityId,
          entryPoint: body.manual.entryPoint,
          certificates: [
            { fingerprint: expect.any(String), expiresAt: expect.any(String), expiresSoon: false },
          ],
        },
      },
    });
    const updated = await call('/v1/sso/provider', 'PUT', { protocol: 'saml', enabled: true });
    expect(await updated.json()).toMatchObject({
      provider: { providerId: result.provider.providerId, enabled: true },
    });
    expect(
      (await call('/v1/sso/provider', 'PUT', { protocol: 'saml', refreshMetadata: true })).status,
    ).toBe(400);
    const diagnostics = await call('/v1/sso/provider/test', 'POST', {});
    expect(await diagnostics.json()).toMatchObject({
      protocol: 'saml',
      issuerMatch: true,
      tokenEndpoint: null,
    });
    expect((await call('/v1/sso/provider', 'DELETE')).status).toBe(200);
  });
});
