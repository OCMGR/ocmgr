/**
 * The same-site check for browser requests with ambient session cookies.
 *
 * `crossSiteWrite` checks both `Origin` and `Sec-Fetch-Site`. A browser can send
 * `Origin: null` on a same-origin form POST under `no-referrer`; null alone
 * proves nothing, so the check needs the other same-site proofs.
 *
 * These tests cover `/v1` sessions, HTTPS public URLs behind HTTP proxies,
 * and the consent form's four cases: `Origin`, `Sec-Fetch-Site`, a hidden
 * token, and no proof at all.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, PUBLIC_URL } from './harness.js';

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

describe.skipIf(databaseUrl() === null)('the same-site check on a session write', () => {
  let h: ApiHarness;
  let owner: string[];

  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    owner = await (h.signIn as NonNullable<ApiHarness['signIn']>)('owner@csrf.example');
  });
  afterAll(async () => {
    await h.close();
  });

  /** A cookie-authorised POST with a JSON body, as the app's own `fetch` sends it. */
  const tag = (name: string, headers: Record<string, string>) =>
    h.request('/v1/tags', {
      method: 'POST',
      body: JSON.stringify({ name }),
      cookies: owner,
      token: null,
      origin: null,
      headers: { 'content-type': 'application/json', ...headers },
    });

  it('resolves the session and passes CSRF on a cookie, an Origin and a JSON body', async () => {
    /*
     * The session must survive body-describing headers, which every web UI
     * write sends.
     */
    const res = await tag(`origin-${Date.now()}`, { origin: PUBLIC_URL });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it('accepts an opaque `Origin: null` that Fetch Metadata says is same-origin', async () => {
    const res = await tag(`opaque-${Date.now()}`, {
      origin: 'null',
      'sec-fetch-site': 'same-origin',
    });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it('refuses `Origin: null` with no Fetch Metadata to corroborate it', async () => {
    // Nothing has said this is same-site; `null` is not a claim, so the answer
    // is the same as sending no headers at all.
    const res = await tag(`opaque-alone-${Date.now()}`, { origin: 'null' });
    expect(res.status).toBe(403);
  });

  it('refuses `Origin: null` that Fetch Metadata says is cross-site', async () => {
    // A sandboxed iframe on somebody else's page sends exactly this.
    const res = await tag(`opaque-cross-${Date.now()}`, {
      origin: 'null',
      'sec-fetch-site': 'cross-site',
    });
    expect(res.status).toBe(403);
  });

  it('requires consistent origin evidence across browser settings and graph writes', async () => {
    for (const path of [
      '/v1/tags',
      '/auth/sign-out',
      '/auth/update-user',
      '/auth/avatar',
      '/auth/organization/set-active',
      '/auth/passkey/delete-passkey',
      '/auth/two-factor/enable',
      '/auth/oauth/connectors/revoke',
    ]) {
      for (const headers of [
        {},
        { origin: PUBLIC_URL, 'sec-fetch-site': 'same-site' },
        { origin: PUBLIC_URL, 'sec-fetch-site': 'cross-site' },
        { origin: `${PUBLIC_URL}/path` },
      ]) {
        const response = await h.request(path, {
          method: 'POST',
          cookies: owner,
          origin: null,
          headers: { 'content-type': 'application/json', ...headers },
          body: '{}',
        });
        expect(response.status, path).toBe(403);
      }
    }
    expect(await h.json('/auth/context', { cookies: owner })).toMatchObject({ signedIn: true });
  });

  it('still refuses a write from another origin, and from a sibling subdomain', async () => {
    const evil = await tag(`evil-${Date.now()}`, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    const sibling = await tag(`sibling-${Date.now()}`, { origin: 'https://blog.ocmgr.test' });
    expect(sibling.status).toBe(403);
  });
});

describe.skipIf(databaseUrl() === null)(
  'the same-site check behind a proxy, with an https public URL',
  () => {
    let h: ApiHarness;
    let owner: string[];

    beforeAll(async () => {
      /*
       * The hosted shape: the process listens on plain http and something else
       * holds the TLS, so the scheme in the request URL is not the scheme the
       * caller used. The trusted origin is the *public URL* regardless, which is
       * what makes a browser's `Origin: https://…` match.
       */
      h = await apiHarness({ auth: true, trustProxy: { kind: 'hops', hops: 1 } });
      owner = await (h.signIn as NonNullable<ApiHarness['signIn']>)('owner@proxy.example');
    });
    afterAll(async () => {
      await h.close();
    });

    it('resolves the session on a forwarded cookie, Origin and JSON body', async () => {
      const res = await h.request('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: `forwarded-${Date.now()}` }),
        cookies: owner,
        token: null,
        origin: null,
        headers: {
          'content-type': 'application/json',
          origin: PUBLIC_URL,
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '203.0.113.7',
        },
      });
      expect(res.status, await res.clone().text()).toBe(201);
    });

    it('refuses a forwarded request from another origin', async () => {
      const res = await h.request('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: `forwarded-evil-${Date.now()}` }),
        cookies: owner,
        token: null,
        origin: null,
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '203.0.113.7',
        },
      });
      expect(res.status).toBe(403);
    });
  },
);

describe.skipIf(databaseUrl() === null)('the consent form', () => {
  let h: ApiHarness;
  let owner: string[];
  let csrf: string;

  /*
   * The query is not a signed authorization request, so the grant cannot
   * succeed — and that is what makes this a clean test of the *check*: passing
   * the same-site gate lands on the authorization server's own refusal (400),
   * and failing it lands on ours (403). The two are never confused.
   */
  const OAUTH_QUERY = 'client_id=probe&scope=read';

  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    owner = await (h.signIn as NonNullable<ApiHarness['signIn']>)('owner@consent.example');
    const page = await h.request(`/consent?${OAUTH_QUERY}`, {
      cookies: owner,
      token: null,
      origin: null,
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    csrf = /name="csrf" value="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(csrf).not.toBe('');
    // `no-referrer` makes a browser send `Origin: null` on this form POST.
    expect(page.headers.get('referrer-policy')).toBe('same-origin');
  });
  afterAll(async () => {
    await h.close();
  });

  const post = (fields: Record<string, string>, headers: Record<string, string>) =>
    h.request('/consent', {
      method: 'POST',
      body: form(fields),
      cookies: owner,
      token: null,
      origin: null,
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    });

  it("lets the browser follow the approval to the client's registered redirect", async () => {
    /*
     * Chrome applies `form-action` to the redirect a form submission ends in,
     * not only to the URL it posts to. The consent POST answers with a 302 to
     * the client's `redirect_uri`, so a bare `'self'` would block approval of
     * a hosted client. The allow-list admits the client's registered redirect
     * origins and a loopback host with any port.
     */
    const registered = await h.request('/auth/oauth2/register', {
      method: 'POST',
      token: null,
      origin: null,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Hosted Agent',
        redirect_uris: ['https://agent.example/api/callback', 'http://127.0.0.1:41234/callback'],
        // A desktop client may register a loopback callback beside a hosted one.
        application_type: 'native',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const body = await registered.text();
    expect(registered.status, body).toBe(201);
    const { client_id: clientId } = JSON.parse(body) as { client_id: string };
    const page = await h.request(`/consent?client_id=${clientId}&scope=read`, {
      cookies: owner,
      token: null,
      origin: null,
    });
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy') ?? '';
    const css = (await page.text()).match(/<style>([\s\S]+?)<\/style>/)?.[1];
    expect(css).toBeTruthy();
    const hash = createHash('sha256')
      .update(css ?? '')
      .digest('base64');
    expect(csp).toContain(`style-src 'sha256-${hash}'`);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).toContain("form-action 'self' https://agent.example http://127.0.0.1:*;");
    const selection = new URLSearchParams({
      client_id: clientId,
      scope: 'read',
      resource: `${PUBLIC_URL}/mcp/${h.workspaceId}`,
      redirect_uri: 'http://127.0.0.1:41234/callback',
    });
    const selected = await h.request(`/consent?${selection}`, { cookies: owner, token: null });
    expect(selected.headers.get('content-security-policy')).not.toContain('agent.example');
    const pageText = await selected.text();
    expect(pageText).toContain('<code>127.0.0.1</code>');
    expect(pageText).toContain('a program on this computer');
    expect(pageText).not.toContain('<code>agent.example</code>');
    // A client nobody registered gets nowhere but this page — unless the
    // request itself names a redirect, which a CIMD client's does (its
    // redirects live in its metadata document, not in a row here).
    const unknown = await h.request(`/consent?${OAUTH_QUERY}`, {
      cookies: owner,
      token: null,
      origin: null,
    });
    expect(unknown.headers.get('content-security-policy') ?? '').toContain("form-action 'self';");
    const cimd = await h.request(
      `/consent?${OAUTH_QUERY}&redirect_uri=${encodeURIComponent('https://claude.example/api/mcp/auth_callback')}`,
      { cookies: owner, token: null, origin: null },
    );
    expect(cimd.headers.get('content-security-policy') ?? '').toContain(
      "form-action 'self' https://claude.example;",
    );
  });

  it('is accepted on an Origin alone', async () => {
    const res = await post({ decision: 'deny', oauth_query: OAUTH_QUERY }, { origin: PUBLIC_URL });
    expect(res.status).toBe(400);
  });

  it('requires the session-bound form token for an approval', async () => {
    const response = await post(
      { decision: 'allow', oauth_query: OAUTH_QUERY },
      { origin: PUBLIC_URL },
    );
    expect(response.status).toBe(409);
  });

  it('requires a fresh form after the signed-in account changes in another tab', async () => {
    const other = await (h.signIn as NonNullable<ApiHarness['signIn']>)('other@consent.example');
    const result = await h.request('/consent', {
      method: 'POST',
      body: form({ decision: 'allow', oauth_query: OAUTH_QUERY, csrf }),
      cookies: other,
      token: null,
      origin: PUBLIC_URL,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(result.status).toBe(409);
  });

  it('is accepted on Sec-Fetch-Site alone', async () => {
    const res = await post(
      { decision: 'deny', oauth_query: OAUTH_QUERY },
      { 'sec-fetch-site': 'same-origin' },
    );
    expect(res.status).toBe(400);
  });

  it('is accepted on the hidden token alone, which is the Safari-shaped browser', async () => {
    /*
     * Neither header arrives — no `Origin`, no Fetch Metadata — and the click
     * is still somebody's. The token is the proof, and it is one a cross-site
     * page cannot read off this one.
     */
    const res = await post({ decision: 'deny', oauth_query: OAUTH_QUERY, csrf }, {});
    expect(res.status).toBe(400);
  });

  it('is accepted on the hidden token when the Origin is the opaque `null`', async () => {
    const res = await post(
      { decision: 'deny', oauth_query: OAUTH_QUERY, csrf },
      { origin: 'null' },
    );
    expect(res.status).toBe(400);
  });

  it('is refused with none of the three', async () => {
    const res = await post({ decision: 'deny', oauth_query: OAUTH_QUERY }, {});
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('did not come from this site');
  });

  it('is refused from another origin, token or no token', async () => {
    const withToken = await post(
      { decision: 'allow', oauth_query: OAUTH_QUERY, csrf },
      { origin: 'https://evil.example' },
    );
    // The token is a *third* proof of same-site, and a page on another origin
    // cannot have read it; a forged one does not verify either.
    expect(withToken.status).toBe(400);
    const forged = await post(
      { decision: 'allow', oauth_query: OAUTH_QUERY, csrf: `${csrf}x` },
      { origin: 'https://evil.example' },
    );
    expect(forged.status).toBe(403);
  });

  it('will not take a token minted for a different authorization request', async () => {
    // Binding to the session alone would let a token from one consent page
    // approve a different client, with different scopes, for somebody who only
    // ever saw the first page.
    const res = await post(
      { decision: 'allow', oauth_query: 'client_id=other&scope=read+write', csrf },
      {},
    );
    expect(res.status).toBe(403);
  });
});
