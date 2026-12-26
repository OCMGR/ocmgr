import { fireEvent, render, screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthError, call, sendMagicLink, socialSignIn, ssoSignInUrl } from '../src/api/auth.js';
import { workspaceFetch } from '../src/api/browser-session.js';
import { ApiError, SERVER_ERROR, unwrap } from '../src/api/client.js';
import { errorCopy } from '../src/lib/error-copy.js';
import { connectionHref, localCallback, manageHref, providerHref } from '../src/lib/redirect.js';
import { Boundary } from '../src/ui/Boundary.js';
import { mountAt } from './render.js';
import { server } from './server.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('limits authorization to the expected destination for each flow', () => {
  expect(manageHref('https://polar.sh/ocmgr/portal')).toBe('https://polar.sh/ocmgr/portal');
  for (const refused of ['http://polar.sh/portal', 'javascript:alert(1)', '/settings', null])
    expect(manageHref(refused)).toBeUndefined();
  const github = 'https://github.com/login/oauth/authorize?state=one';
  const slack = 'https://slack.com/openid/connect/authorize?state=two';
  expect(providerHref(github, 'github')).toBe(github);
  expect(providerHref(slack, 'slack')).toBe(slack);
  expect(() => providerHref(slack, 'github')).toThrow();
  expect(() => providerHref('https://github.com/other', 'github')).toThrow();
  expect(() => providerHref('http://github.com/login/oauth/authorize', 'github')).toThrow();
  expect(() => providerHref('https://other.example/auth/sso/start', 'sso')).toThrow();
  expect(() => providerHref('/settings', 'sso')).toThrow();
  expect(() => providerHref('https://other.example/connect/gateway/start', 'connect')).toThrow();
  expect(connectionHref('/connect/gateway/callback')).toBeUndefined();
  expect(connectionHref('/connect/piece%3Ahubspot/start?connection=one&scopes=sinks')).toBe(
    'http://ocmgr.test/connect/piece%3Ahubspot/start?connection=one&scopes=sinks',
  );
});

it('checks both callback and fallback after normalization without changing signed queries', () => {
  for (const value of [
    '/a/..//other.example',
    '/%2Fother.example',
    '/%255cother.example',
    'http://user@ocmgr.test/',
    'blob:http://ocmgr.test/id',
    '/l/public-link',
  ]) {
    expect(localCallback(value, '/account')).toBe('/account');
    expect(localCallback(null, value)).toBe('/');
  }
  const path =
    '/auth/oauth2/authorize?client_id=one&redirect_uri=https%3A%2F%2Fclient.test&sig=a%2Bb';
  expect(localCallback(path)).toBe(path);
  expect(new URL(ssoSignInUrl('one', '//other.example')).searchParams.has('callbackURL')).toBe(
    false,
  );
});

it('restricts fetch redirects and sends only local callbacks when starting sign-in', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  await sendMagicLink('ada@example.org', '//other.example');
  await socialSignIn('github', 'https://other.example/');
  await workspaceFetch(new Request('http://ocmgr.test/v1/stats'));
  await call('/two-factor/verify-totp', {});
  await call('/passkey/list-user-passkeys');
  await expect(workspaceFetch(new Request('https://other.example/v1/stats'))).rejects.toThrow();
  const requests = fetch.mock.calls.map(([request]) => request as Request);
  expect(requests.map((r) => r.mode)).toEqual(Array(5).fill('same-origin'));
  // A same-origin request under the page's no-referrer policy would send
  // Origin: null, which Better Auth refuses behind a TLS-terminating proxy.
  expect(requests.map((r) => r.referrerPolicy)).toEqual(Array(5).fill('same-origin'));
  expect(requests.map((r) => r.redirect)).toEqual(['error', 'error', 'error', 'follow', 'error']);
  for (const request of requests.slice(0, 2))
    expect(await request.json()).toMatchObject({ callbackURL: '/' });
});

it('handles an empty session response as a failed read', async () => {
  server.use(http.get('/auth/context', () => new HttpResponse(null, { status: 204 })));
  mountAt('/');
  expect(await screen.findByRole('alert')).toHaveTextContent('We couldn’t load this screen');
});

it('withholds production diagnostics and preserves actionable validation failures', () => {
  vi.stubEnv('PROD', true);
  const detail = 'private diagnostic';
  expect(errorCopy(new Error(detail)).message).not.toContain(detail);
  const api = new ApiError(503, 'DATABASE', detail, detail);
  expect(api.message).toBe(SERVER_ERROR);
  expect(api.hint).toBeUndefined();
  expect(api.code).toBe('DATABASE');
  expect(new AuthError(500, detail, detail)).toMatchObject({
    message: SERVER_ERROR,
    code: 'INTERNAL',
  });
  expect(() =>
    unwrap({ error: '<html/>', response: new Response(null, { status: 502, statusText: detail }) }),
  ).toThrow(SERVER_ERROR);
  expect(new ApiError(400, 'USAGE', 'Choose a name.').message).toBe('Choose a name.');
});

it('offers recovery without rendering an exception', () => {
  vi.stubEnv('DEV', false);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let broken = true;
  function Page() {
    if (broken) throw new Error('private diagnostic');
    return <p>Recovered</p>;
  }
  render(
    <Boundary>
      <Page />
    </Boundary>,
  );
  expect(screen.getByRole('alert')).not.toHaveTextContent('private diagnostic');
  broken = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.getByText('Recovered')).toBeVisible();
});

it('shows a retryable session error instead of a sign-in form when context is unavailable', async () => {
  server.use(
    http.get('/auth/context', () =>
      HttpResponse.json({ message: 'private diagnostic' }, { status: 503 }),
    ),
  );
  mountAt('/');
  expect(await screen.findByRole('alert')).toHaveTextContent('We couldn’t load this screen');
  expect(screen.queryByText('private diagnostic')).toBeNull();
  expect(screen.queryByLabelText('Work email')).toBeNull();
});
