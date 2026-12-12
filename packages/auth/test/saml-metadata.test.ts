import { X509Certificate } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  acceptsSamlIdentity,
  currentSamlConfig,
  manualSamlMetadata,
  normalizedSamlMetadata,
  parseSamlMetadata,
  samlCertificate,
  samlTransport,
} from '../src/saml.js';
import { fixture, idpMetadata, mockSamlIdp } from './saml-idp.js';

describe('SAML metadata boundary', () => {
  it('reads entity, endpoint and SHA-256 certificate details', () => {
    const result = parseSamlMetadata(idpMetadata());
    expect(result.idpEntityId).toBe('https://idp.acme.test/entity');
    expect(result.entryPoint).toBe('https://idp.acme.test/sso');
    expect(result.certificateInfo[0]?.fingerprint).toBe(
      new X509Certificate(fixture('idp-cert')).fingerprint256,
    );
    expect(
      parseSamlMetadata(idpMetadata().replaceAll('HTTP-Redirect', 'HTTP-POST')).binding,
    ).toContain('HTTP-POST');
  });
  it('normalizes manual public certificates and refuses invalid XML, XXE, multiple entities and missing signing keys', () => {
    const manual = manualSamlMetadata({
      idpEntityId: 'https://idp.acme.test/entity',
      entryPoint: 'https://idp.acme.test/sso',
      certificate: fixture('idp-cert'),
    });
    expect(parseSamlMetadata(manual).certificateInfo).toEqual(
      parseSamlMetadata(idpMetadata()).certificateInfo,
    );
    for (const xml of [
      'broken',
      '<a>',
      '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>',
      `<EntitiesDescriptor>${idpMetadata()}${idpMetadata()}</EntitiesDescriptor>`,
      idpMetadata().replace('use="signing"', 'use="encryption"'),
      idpMetadata().replaceAll('HTTP-Redirect', 'HTTP-Artifact'),
      'x'.repeat(102401),
    ])
      expect(() => parseSamlMetadata(xml)).toThrow();
  });
  it('warns below 30 days and rejects expired certificates', () => {
    const pem = fixture('idp-cert');
    const expiry = Date.parse(new X509Certificate(pem).validTo);
    expect(samlCertificate(pem, expiry - 29 * 86400000).expiresSoon).toBe(true);
    expect(() => samlCertificate(pem, expiry)).toThrow('expired');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(expiry + 1);
      expect(() => parseSamlMetadata(idpMetadata())).toThrow('expired');
      vi.setSystemTime(expiry - 86400000);
      expect(parseSamlMetadata(idpMetadata()).certificateInfo[0]?.expiresSoon).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('drops an expired signing key from plugin trust while preserving the other rollover key', () => {
    const source = parseSamlMetadata(idpMetadata());
    const later = fixture('other-cert');
    const expired = {
      ...samlCertificate(fixture('idp-cert')),
      expiresAt: new Date(0).toISOString(),
    };
    const saved = JSON.stringify({
      certificateInfo: [expired, samlCertificate(later)],
      idpMetadata: {
        metadata: normalizedSamlMetadata({
          ...source,
          certificates: [...source.certificates, later],
        }),
      },
    });
    const active = parseSamlMetadata(JSON.parse(currentSamlConfig(saved)).idpMetadata.metadata);
    expect(active.certificateInfo).toEqual([samlCertificate(later)]);
  });
  it('refuses private endpoints, credentials, HTTP and fragments without sending requests', async () => {
    for (const url of [
      'http://idp.example.com/metadata',
      'https://127.0.0.1/metadata',
      'https://10.0.0.1/metadata',
      'https://[::1]/metadata',
      'https://user:password@idp.example.com/metadata',
      'https://idp.example.com/metadata#fragment',
    ]) {
      await expect(samlTransport()(url)).rejects.toThrow('public HTTPS');
      expect(() => parseSamlMetadata(idpMetadata(url))).toThrow();
    }
  });
  it('pins loopback to the explicit test origin and refuses redirects and oversized bodies', async () => {
    const idp = await mockSamlIdp();
    try {
      const transport = samlTransport(idp.origin);
      expect(await transport(`${idp.origin}/metadata`)).toBe(idp.xml);
      await expect(samlTransport()(`${idp.origin}/metadata`)).rejects.toThrow();
      await expect(transport(`${idp.origin}/redirect`)).rejects.toThrow('metadata fetch failed');
      await expect(transport(`${idp.origin}/large`)).rejects.toThrow('metadata fetch failed');
    } finally {
      await idp.close();
    }
  });
  it('trusts DNS ownership only for exact-domain mailboxes', () => {
    expect(acceptsSamlIdentity('acme.test', 'person@ACME.TEST')).toBeNull();
    expect(acceptsSamlIdentity('acme.test', 'person@other.test')).toBe('SSO_DOMAIN_MISMATCH');
    expect(acceptsSamlIdentity('acme.test', 'person@sub.acme.test')).toBe('SSO_DOMAIN_MISMATCH');
    for (const email of ['', 'opaque-id', 'a@b@acme.test'])
      expect(acceptsSamlIdentity('acme.test', email)).toBe('MISSING_SSO_EMAIL');
  });
});

it('the mock produces verifiable signed responses and unsigned/wrong-key negatives', async () => {
  const { default: samlify } = await import('samlify');
  const { samlResponse } = await import('./saml-idp.js');
  const sp = samlify.ServiceProvider({
    entityID: 'https://sp.example/metadata',
    authnRequestsSigned: false,
    assertionConsumerService: [
      {
        Binding: 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST',
        Location: 'https://sp.example/acs/provider',
      },
    ],
  });
  const idp = samlify.IdentityProvider({ metadata: idpMetadata() });
  const start = { url: sp.createLoginRequest(idp, 'redirect').context };
  for (const assertionSigned of [false, true]) {
    const response = await samlResponse(sp.getMetadata(), start, { assertionSigned });
    expect((await sp.parseLoginResponse(idp, 'post', { body: response })).extract.nameID).toBe(
      'person@acme.test',
    );
  }
  for (const opts of [{ unsigned: true }, { wrongCert: true }]) {
    const response = await samlResponse(sp.getMetadata(), start, opts);
    await expect(sp.parseLoginResponse(idp, 'post', { body: response })).rejects.toBeDefined();
  }
});

it('the patched plugin creates a POST AuthnRequest for POST-only metadata', async () => {
  const { betterAuth } = await import('better-auth');
  const { sso } = await import('@better-auth/sso');
  const auth = betterAuth({
    baseURL: 'https://sp.example',
    basePath: '/auth',
    secret: 'test-only-saml-plugin-memory-adapter-secret',
    advanced: { disableOriginCheck: false },
    plugins: [
      sso({
        domainVerification: { enabled: true },
        defaultSSO: [
          {
            providerId: 'post-provider',
            domain: 'acme.test',
            samlConfig: {
              issuer: 'https://sp.example/metadata',
              entryPoint: 'https://idp.acme.test/sso',
              idpMetadata: { metadata: idpMetadata().replaceAll('HTTP-Redirect', 'HTTP-POST') },
              authnRequestsSigned: false,
            },
          },
        ],
      }),
    ],
  });
  const response = await auth.handler(
    new Request('https://sp.example/auth/sign-in/sso', {
      method: 'POST',
      headers: { origin: 'https://sp.example', 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'post-provider', callbackURL: '/' }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    url: string;
    samlPost: { SAMLRequest: string; RelayState: string };
  };
  expect(body.url).toBe('https://idp.acme.test/sso');
  expect(Buffer.from(body.samlPost.SAMLRequest, 'base64').toString()).toContain('AuthnRequest');
  expect(body.samlPost.RelayState).toBeTruthy();
});
