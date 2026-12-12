import { afterEach, expect, it, vi } from 'vitest';
import { cookieSecurityCheck, githubTokenCheck } from '../src/doctor/checks.js';

afterEach(() => {
  vi.restoreAllMocks();
});

// `@ocmgr/auth` issues non-Secure cookies on any plain-http public URL, and
// a browser accepts that on every loopback host, not only on two spellings.
it('accepts plain http on every loopback spelling', () => {
  for (const url of ['http://localhost:3000', 'http://[::1]:3000', 'http://127.0.0.2:3000']) {
    const r = cookieSecurityCheck({ OCMGR_AUTH_SECRET: 'x'.repeat(32), OCMGR_PUBLIC_URL: url });
    expect(r.status, url).toBe('ok');
  }
  const r = cookieSecurityCheck({
    OCMGR_AUTH_SECRET: 'x'.repeat(32),
    OCMGR_PUBLIC_URL: 'http://community.example',
  });
  expect(r.status).toBe('failed');
});

// The classic `user` scope includes `read:user`; only its absence (both
// absent) means the connector reads no profile emails.
it('does not report a missing read:user scope for a token with `user`', async () => {
  const answer = (scopes: string) =>
    new Response(JSON.stringify({ login: 'ada' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-oauth-scopes': scopes },
    });
  const fetch = vi.spyOn(globalThis, 'fetch');
  fetch.mockResolvedValueOnce(answer('read:org, user, repo'));
  expect((await githubTokenCheck({ GITHUB_TOKEN: 'ghp_x' })).detail).toBe('valid, ada');
  fetch.mockResolvedValueOnce(answer('read:org, user:email'));
  expect((await githubTokenCheck({ GITHUB_TOKEN: 'ghp_x' })).detail).toMatch(/no read:user/);
});
