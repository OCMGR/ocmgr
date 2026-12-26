/**
 * Better Auth sends a failed authorization to `/?error=…`; the page must
 * show the failure before rendering Home.
 */
import { act, screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { ssoLookupOptions } from '../src/api/auth.js';
import { authErrorCode } from '../src/screens/AuthErrorPage.js';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(() => reset());

it('says an unknown agent is not registered, and never repeats the library description', async () => {
  mountAt('/?error=invalid_client&error_description=client_id+is+required');
  expect(
    await screen.findByRole('heading', { name: 'This agent isn’t registered with Datum' }),
  ).toBeVisible();
  expect(screen.getByText(/Remove the Datum connector from your agent/)).toBeVisible();
  expect(screen.queryByText(/client_id is required/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Continue to Datum' })).toHaveAttribute('href', '/');
});

it('treats an unknown code as a sign-in that did not finish', async () => {
  mountAt('/?error=state_mismatch');
  expect(await screen.findByRole('heading', { name: 'Signing in didn’t finish' })).toBeVisible();
});

it('leaves an authorization request, and ordinary pages, alone', () => {
  expect(authErrorCode('?client_id=abc&error=x')).toBeNull();
  expect(authErrorCode('?view=all')).toBeNull();
  expect(authErrorCode('?error=<script>')).toBeNull();
  expect(authErrorCode('?error=invalid_client')).toBe('invalid_client');
});

it.each([
  ['UNVERIFIED_SSO_EMAIL', 'Verify your email with your identity provider, then sign in again.'],
  ['SSO_DOMAIN_MISMATCH', "This address isn't on the domain this sign-in is set up for."],
  [
    'SIGN_IN_LIMIT',
    'Your sign-in link still works. Wait a minute, then open it from your email again.',
  ],
  [
    'INVALID_TOKEN',
    'Each link works once and for a short time. Enter your email on the sign-in page to get a new one.',
  ],
  [
    'EXPIRED_TOKEN',
    'Each link works once and for a short time. Enter your email on the sign-in page to get a new one.',
  ],
  [
    'UNVERIFIED_SSO_DOMAIN',
    "Your workspace's SSO domain isn't verified yet. Ask a workspace owner to verify it, then sign in again.",
  ],
])('explains %s without reflecting redirect details', async (code, message) => {
  mountAt(
    `/?error=${code}&error_description=private%40other.test&email=private%40other.test&domain=other.test`,
  );
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByText(code)).toBeVisible();
  expect(screen.queryByText(/private@other.test/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Continue to Datum' })).toHaveAttribute('href', '/');
  expect(screen.queryByRole('link', { name: /Connection troubleshooting/ })).toBeNull();
});

it.each([
  ['provider-1', '/auth/sso/start?providerId=provider-1', 'Acme Login'],
  ['https://evil.test', '/', 'SSO'],
  ['../evil', '/', 'SSO'],
  ['', '/', 'SSO'],
  ['other-provider', '/auth/sso/start?providerId=other-provider', 'SSO'],
])('requires SSO with a safe provider restart: %j', async (providerId, href, label) => {
  server.use(
    http.get('/auth/sso/lookup', ({ request }) => {
      expect([...new URL(request.url).searchParams]).toEqual([['domain', 'acme.test']]);
      return HttpResponse.json({
        sso: true,
        required: true,
        providerId: 'provider-1',
        preset: 'okta',
        displayName: 'Acme Login',
      });
    }),
  );
  mountAt(
    `/?error=SSO_REQUIRED&providerId=${encodeURIComponent(providerId)}&ssoLabel=Call+0800+support&ssoDomain=acme.test&error_description=private%40other.test`,
  );
  expect(await screen.findByRole('heading', { name: `Sign in with ${label}` })).toBeVisible();
  expect(screen.getByText('acme.test requires single sign-on for Datum.')).toBeVisible();
  expect(screen.getByRole('link', { name: `Continue with ${label}` })).toHaveAttribute(
    'href',
    href,
  );
  expect(screen.queryByText(/private@other.test/)).toBeNull();
  expect(screen.queryByText(/0800/)).toBeNull();
});

it('keeps the SSO label when discovery returns an unnamed SAML provider', async () => {
  server.use(
    http.get('/auth/sso/lookup', () =>
      HttpResponse.json({ sso: true, required: true, providerId: 'saml-1', preset: 'saml' }),
    ),
  );
  const { queryClient } = mountAt('/?error=SSO_REQUIRED&providerId=saml-1&ssoDomain=acme.test');
  await act(async () => {
    await queryClient.fetchQuery(ssoLookupOptions('acme.test'));
  });
  expect(await screen.findByRole('link', { name: 'Continue with SSO' })).toHaveAttribute(
    'href',
    '/auth/sso/start?providerId=saml-1',
  );
});

it.each([
  ['provider-1', '/auth/sso/start?providerId=provider-1'],
  ['', '/'],
  ['https://evil.test', '/'],
  ['../other', '/'],
])('offers a safe same-provider restart for %j', async (id, href) => {
  mountAt(
    `/?error=sso_request_expired&providerId=${encodeURIComponent(id)}&target_link_uri=https://evil.test`,
  );
  expect(
    await screen.findByRole('heading', { name: 'That sign-in took too long to finish' }),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'Start again' })).toHaveAttribute('href', href);
});

it.each(['community.inc', 'xn--bcher-kva.test'])(
  'names the validated SSO domain %s on mismatch',
  async (domain) => {
    mountAt(
      `/?error=SSO_DOMAIN_MISMATCH&ssoDomain=${domain}&error_description=private%40other.test`,
    );
    expect(
      await screen.findByText(
        `This address isn't on ${domain}, the domain this sign-in is set up for.`,
      ),
    ).toBeVisible();
    expect(screen.queryByText(/private@other.test/)).toBeNull();
  },
);
it.each([
  '<script>alert(1)</script>',
  'person@community.inc',
  'community.inc/path',
  'example.xn--p1ai',
])('ignores unsafe domain %s', async (domain) => {
  mountAt(`/?error=SSO_DOMAIN_MISMATCH&ssoDomain=${encodeURIComponent(domain)}`);
  expect(
    await screen.findByText("This address isn't on the domain this sign-in is set up for."),
  ).toBeVisible();
});
