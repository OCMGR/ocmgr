/** Minimal local OIDC issuer: no external service or additional dependency. */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export async function mockOidcIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  const codes = new Map<
    string,
    {
      nonce: string | null;
      challenge: string | null;
      redirect: string;
      email: string;
      tokenEmailVerified: boolean;
      userInfoEmailVerified: boolean;
    }
  >();
  const tokens = new Map<string, { email: string; emailVerified: boolean }>();
  let issuer = '';
  let authMethods: string[] | undefined = ['client_secret_basic'];
  let requiredMethod: 'basic' | 'post' = 'basic';
  const tokenMethods: string[] = [];
  let discoveryFailure = false;
  let email = 'member@acme.test';
  let tokenEmailVerified = true;
  let userInfoEmailVerified = true;
  const json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    const reply = (value: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      if (discoveryFailure) return reply({ error: 'unavailable' }, 503);
      return reply({
        issuer,
        authorization_endpoint: `${issuer.replace(/\/$/, '')}/authorize`,
        token_endpoint: `${issuer.replace(/\/$/, '')}/token`,
        userinfo_endpoint: `${issuer.replace(/\/$/, '')}/userinfo`,
        jwks_uri: `${issuer.replace(/\/$/, '')}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        ...(authMethods === undefined
          ? {}
          : { token_endpoint_auth_methods_supported: authMethods }),
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['openid', 'email', 'profile'],
      });
    }
    if (url.pathname === '/jwks') return reply({ keys: [jwk] });
    if (url.pathname === '/authorize') {
      const code = randomUUID();
      codes.set(code, {
        nonce: url.searchParams.get('nonce'),
        challenge: url.searchParams.get('code_challenge'),
        redirect: url.searchParams.get('redirect_uri') ?? '',
        email,
        tokenEmailVerified,
        userInfoEmailVerified,
      });
      const callback = new URL(url.searchParams.get('redirect_uri') ?? issuer);
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: callback.href });
      res.end();
      return;
    }
    if (url.pathname === '/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const code = form.get('code') ?? '';
      const grant = codes.get(code);
      codes.delete(code);
      if (
        !grant ||
        grant.redirect !== form.get('redirect_uri') ||
        (grant.challenge &&
          createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url') !== grant.challenge)
      )
        return reply({ error: 'invalid_grant' }, 400);
      const basic =
        req.headers.authorization ===
          `Basic ${Buffer.from('test-client:test-secret').toString('base64')}` &&
        !form.has('client_secret');
      const post =
        !req.headers.authorization &&
        form.get('client_id') === 'test-client' &&
        form.get('client_secret') === 'test-secret';
      tokenMethods.push(basic ? 'basic' : post ? 'post' : 'invalid');
      if (!(requiredMethod === 'basic' ? basic : post))
        return reply({ error: 'invalid_client' }, 401);
      const token = randomUUID();
      tokens.set(token, { email: grant.email, emailVerified: grant.userInfoEmailVerified });
      const now = Math.floor(Date.now() / 1000);
      const unsigned = `${json({ alg: 'RS256', kid: 'test-key' })}.${json({ iss: issuer, aud: 'test-client', sub: grant.email, email: grant.email, email_verified: grant.tokenEmailVerified, name: 'SSO Person', iat: now, exp: now + 300, ...(grant.nonce ? { nonce: grant.nonce } : {}) })}`;
      return reply({
        access_token: token,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`,
      });
    }
    if (url.pathname === '/userinfo') {
      const profile = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      return profile
        ? reply({
            sub: profile.email,
            email: profile.email,
            email_verified: profile.emailVerified,
            name: 'SSO Person',
          })
        : reply({ error: 'invalid_token' }, 401);
    }
    reply({ error: 'not_found' }, 404);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    get issuer() {
      return issuer;
    },
    tokenMethods,
    setTokenAuthMethods(methods: string[] | undefined, required: 'basic' | 'post' = 'basic') {
      authMethods = methods;
      requiredMethod = required;
    },
    setDiscoveryFailure(value: boolean) {
      discoveryFailure = value;
    },
    setTrailingSlash(value: boolean) {
      issuer = issuer.replace(/\/$/, '') + (value ? '/' : '');
    },
    setEmailVerified(token: boolean, userInfo: boolean) {
      tokenEmailVerified = token;
      userInfoEmailVerified = userInfo;
    },
    setEmail(value: string) {
      email = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
