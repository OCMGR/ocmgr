import { lookupSso } from '@ocmgr/auth';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { SsoDomainsResponse } from '@ocmgr/auth/sso-routing';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl } from '../../../packages/auth/test/harness.js';
import { createApp } from '../src/app.js';

const secret = 'b'.repeat(64);
describe.skipIf(databaseUrl() === null)('control SSO discovery database', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('accepts a single signed request only once across concurrent router instances', async () => {
    const id = 'sso-domains:replicas';
    const requests = [1, 2].map(() =>
      createApp({ db: h.t.db, auth: h.auth, controlSecret: secret }).request(
        '/webhooks/control/sso-domains',
        {
          method: 'POST',
          body: '{}',
          headers: {
            'webhook-id': id,
            'x-ocmgr-forward-signature': signForward('{}', id, secret),
          },
        },
      ),
    );
    expect((await Promise.all(requests)).map((r) => r.status).sort()).toEqual([200, 401]);
  });
  it('shares lookup’s verified/enabled predicate and exposes no config, secrets or member data', async () => {
    const cases = [
      ['okta', null, true, true, 'Okta'],
      ['entra', null, true, true, 'Microsoft Entra ID'],
      ['google', null, true, true, 'Google Workspace'],
      ['auth0', null, true, true, 'Auth0'],
      ['oidc', null, true, true, 'SSO'],
      ['saml', 'Company SAML', true, true, 'Company SAML'],
      ['okta', 'Disabled', true, false, null],
      ['okta', 'Unverified', false, true, null],
    ] as const;
    const expected = [];
    for (const [i, [preset, displayName, verified, enabled, label]] of cases.entries()) {
      const organizationId = await h.workspace(`SSO ${i}`);
      const domain = `company${i}.test`;
      const providerId = `provider-${i}`;
      await h.auth.db.insert(schema.authSsoDomain).values({
        id: crypto.randomUUID(),
        organizationId,
        domain,
        domainVerified: verified,
        domainVerificationToken: 'private-verification-token',
      });
      await h.auth.db.insert(schema.authSsoProvider).values({
        id: crypto.randomUUID(),
        organizationId,
        domain,
        providerId,
        domainVerified: verified,
        enabled,
        requireSso: verified && enabled,
        preset,
        issuer: 'https://private-issuer.test',
        ...(preset === 'saml'
          ? { samlConfig: JSON.stringify({ displayName, metadata: 'private-metadata' }) }
          : {
              oidcConfig: JSON.stringify({ displayName, clientSecret: 'encrypted-private-secret' }),
            }),
      });
      expect((await lookupSso(h.auth, `nobody@${domain}`)).sso).toBe(verified && enabled);
      if (label) expected.push({ domain, providerId, label, required: true });
    }
    const app = createApp({ db: h.t.db, auth: h.auth, controlSecret: secret });
    const id = 'sso-domains:db';
    const response = await app.request('/webhooks/control/sso-domains', {
      method: 'POST',
      body: '{}',
      headers: { 'webhook-id': id, 'x-ocmgr-forward-signature': signForward('{}', id, secret) },
    });
    expect(response.status).toBe(200);
    const body = SsoDomainsResponse.parse(await response.json());
    expect(body).toEqual({ domains: expected });
    for (const row of body.domains)
      expect(Object.keys(row).sort()).toEqual(['domain', 'label', 'providerId', 'required']);
    expect(JSON.stringify(body)).not.toContain('private');
    const unmounted = createApp({ db: h.t.db, auth: h.auth });
    expect(
      (await unmounted.request('/webhooks/control/sso-domains', { method: 'POST', body: '{}' }))
        .status,
    ).toBe(404);
  });
});
