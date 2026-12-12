import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { ssoSignInUrl } from '../src/api/auth.js';
import type { SsoDomain, SsoProvider, SsoProviderInput } from '../src/api/sso.js';
import { settingsSections } from '../src/lib/settings.js';
import { keyboardFocus } from './member-focus.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, server, setAuth } from './server.js';

const domain = (name = 'acme.test', verified = true): SsoDomain => ({
  domain: name,
  status: verified ? 'verified' : 'pending',
  usedForSso: false,
  txt: { name: `_datum-verify.${name}`, value: `datum-verify=${'a'.repeat(32)}` },
});
const provider: SsoProvider = {
  providerId: 'sso-1',
  protocol: 'oidc',
  saml: null,
  preset: 'okta',
  displayName: null,
  tokenAuth: 'basic',
  tokenAuthOverride: null,
  enabled: false,
  requireSso: false,
  issuer: 'https://acme.okta.com',
  clientId: 'client',
  clientSecretSet: true,
  domain: 'acme.test',
  status: 'verified',
  redirectUri: 'https://ocmgr.test/auth/sso/callback/sso-1',
  startUrl: 'https://ocmgr.test/auth/sso/start?providerId=sso-1',
};
function mockSecurity(
  initialDomains: SsoDomain[] = [],
  initialProvider: SsoProvider | null = null,
) {
  let domains = initialDomains;
  let current = initialProvider;
  let role = 'member';
  const saves: SsoProviderInput[] = [];
  let agentEnables = 0;
  server.use(
    http.get('/v1/sso/domains', () => HttpResponse.json({ domains })),
    http.get('/v1/sso/provider', () => HttpResponse.json({ provider: current })),
    http.post('/v1/sso/domains', async ({ request }) => {
      const body = (await request.json()) as { domain: string };
      domains = [...domains, domain(body.domain, false)];
      return HttpResponse.json({ domains });
    }),
    http.post('/v1/sso/domains/:domain/verify', ({ params }) => {
      domains = domains.map((d) => (d.domain === params.domain ? { ...d, status: 'verified' } : d));
      return HttpResponse.json({ domains });
    }),
    http.put('/v1/sso/provider', async ({ request }) => {
      const body = (await request.json()) as SsoProviderInput;
      saves.push(body);
      current = {
        ...provider,
        ...current,
        ...body,
        tokenAuth: body.protocol === 'saml' ? 'basic' : (body.tokenAuth ?? 'basic'),
        tokenAuthOverride: body.protocol === 'saml' ? null : (body.tokenAuth ?? null),
      };
      // The first enable disconnects two agents; later ones find none left.
      const agentConnectionsEnded = body.requireSso && agentEnables++ === 0 ? 2 : 0;
      return HttpResponse.json({ provider: current, sessionsEnded: 3, agentConnectionsEnded });
    }),
    http.get('/v1/settings', () => HttpResponse.json({ ssoDefaultRole: role })),
    http.patch('/v1/settings', async ({ request }) => {
      role = ((await request.json()) as { ssoDefaultRole: string }).ssoDefaultRole;
      return HttpResponse.json({ ssoDefaultRole: role });
    }),
    http.post('/v1/sso/provider/test', () =>
      HttpResponse.json({
        issuerMatch: true,
        authorizationEndpoint: 'https://acme.okta.com/authorize',
        tokenEndpoint: 'https://acme.okta.com/token',
        jwksUri: 'https://acme.okta.com/jwks',
        signInUrl: 'https://ocmgr.test/auth/sso/start?providerId=sso-1',
      }),
    ),
  );
  return { saves };
}

describe('Security settings', () => {
  it('puts Security after Access and shows the empty state', async () => {
    mockSecurity();
    mountAt('/settings?section=security');
    expect(settingsSections[settingsSections.findIndex((s) => s.id === 'access') + 1]?.id).toBe(
      'security',
    );
    expect(
      await screen.findByText('No domains yet. Add one, then a DNS record proves you own it.'),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Security' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Set up SSO' })).toBeDisabled();
    expect(screen.getByText('Two-factor')).toBeVisible();
    expect(screen.getByText('No identity provider yet')).toHaveClass('font-semibold');
    expect(screen.getByText(/Okta, Auth0, Microsoft Entra ID/)).toHaveTextContent(
      'Okta, Auth0, Microsoft Entra ID, Google Workspace, any OIDC or SAML provider. Verify a domain first.',
    );
    const add = screen.getByRole('button', { name: 'Add domain' });
    expect(add).toHaveClass('border', 'border-rule');
    expect(add).not.toHaveClass('bg-accent');
    expect(add.parentElement).toContainElement(screen.getByRole('heading', { name: 'Domains' }));
    expect(screen.queryByText(/Require SSO/)).toBeNull();
  });
  it.each(['member', 'viewer'] as const)(
    'does not request owner settings as a %s',
    async (role) => {
      setAuth({ role });
      mountAt('/settings?section=security');
      expect(
        await screen.findByText('Only a workspace owner can manage sign-in security.'),
      ).toBeVisible();
      expect(recorded.some((r) => r.path.startsWith('/v1/sso'))).toBe(false);
    },
  );
  it('shows pending and verified domains and disables removal of the SSO domain', async () => {
    mockSecurity([{ ...domain(), usedForSso: true }, domain('other.test', false)], provider);
    const { user } = mountAt('/settings?section=security');
    expect(await screen.findByText('Waiting for DNS')).toBeVisible();
    expect(screen.getByText('Verified')).toBeVisible();
    expect(screen.getByText('Used for SSO')).toBeVisible();
    expect(screen.getByText('Hidden from sign-in page')).toBeVisible();
    const remove = screen.getByRole('button', { name: 'Remove acme.test' });
    expect(remove).toBeDisabled();
    const explanation = remove.closest<HTMLElement>('[tabindex="0"]');
    if (!explanation) throw new Error('Missing keyboard target for the disabled domain action.');
    expect(explanation.parentElement).toHaveClass(
      'opacity-0',
      'group-hover:opacity-100',
      'focus-within:opacity-100',
    );
    keyboardFocus(explanation);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Remove the SSO provider first.');
    expect(explanation).toHaveAccessibleDescription('Remove the SSO provider first.');
    await user.keyboard('{Escape}');
    expect(recorded.filter((r) => r.method === 'DELETE')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Actions for acme.test' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove other.test' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add domain' })).toHaveClass('border', 'border-rule');
    expect(screen.getByRole('button', { name: 'Add domain' })).not.toHaveClass('bg-accent');
    await user.click(screen.getByRole('button', { name: /View record/ }));
    expect(await screen.findByLabelText('Name')).toHaveValue('_datum-verify.other.test');
  });
  it('checks a pending domain beside its status, then confirms its removal', async () => {
    let domains = [domain('lattice.test', false)];
    const removed: string[] = [];
    mockSecurity(domains);
    const checking = deferredResponse();
    let started = false;
    server.use(
      http.get('/v1/sso/domains', () => HttpResponse.json({ domains })),
      http.post('/v1/sso/domains/:domain/verify', async () => {
        started = true;
        await checking.promise;
        domains = [domain('lattice.test')];
        return HttpResponse.json({ domains });
      }),
      http.delete('/v1/sso/domains/:domain', ({ params }) => {
        removed.push(String(params.domain));
        domains = [];
        return HttpResponse.json({ removed: true });
      }),
    );
    const { user } = mountAt('/settings?section=security');
    const check = await screen.findByRole('button', { name: /Check now/ });
    expect(check.parentElement).toHaveTextContent(/Waiting for DNS\s*· View record\s*· Check now/);
    await user.click(check);
    await waitFor(() => expect(started).toBe(true));
    expect(check).toBeDisabled();
    checking.resolve();
    expect(await screen.findByText('Verified')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Check now/ })).toBeNull();
    const remove = screen.getByRole('button', { name: 'Remove lattice.test' });
    expect(remove.parentElement).not.toHaveClass('opacity-0');
    await user.click(remove);
    const dialog = () => screen.getByRole('dialog', { name: 'Remove lattice.test?' });
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(removed).toEqual([]);
    await user.click(remove);
    await user.click(within(dialog()).getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText('No domains yet. Add one, then a DNS record proves you own it.'),
    ).toBeVisible();
    expect(removed).toEqual(['lattice.test']);
  });
  it('adds a domain, displays exact API records, then verifies it', async () => {
    mockSecurity();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Add domain' }));
    const sheet = within(screen.getByRole('dialog', { name: 'Add domain' }));
    await user.type(sheet.getByLabelText('Domain'), 'acme.test');
    await user.click(sheet.getByRole('button', { name: 'Continue' }));
    expect(await sheet.findByLabelText('Name')).toHaveValue('_datum-verify.acme.test');
    expect(sheet.getByLabelText('Value')).toHaveValue(`datum-verify=${'a'.repeat(32)}`);
    await user.click(sheet.getByRole('button', { name: 'Copy value' }));
    expect(await navigator.clipboard.readText()).toBe(`datum-verify=${'a'.repeat(32)}`);
    await user.click(sheet.getByRole('button', { name: 'Check now' }));
    expect(await sheet.findByText(/You can now use acme.test/)).toBeVisible();
    await user.click(sheet.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Set up SSO' })).toBeEnabled();
  });
  it('shows domain errors inline and keeps the entered domain', async () => {
    mockSecurity();
    server.use(
      http.post('/v1/sso/domains', () =>
        HttpResponse.json(
          { error: { code: 'CONFIG', message: 'Freemail domains cannot be used for SSO.' } },
          { status: 400 },
        ),
      ),
    );
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Add domain' }));
    await user.type(screen.getByLabelText('Domain'), 'gmail.com');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Freemail');
    expect(screen.getByLabelText('Domain')).toHaveValue('gmail.com');
  });
  it('changes the default role through workspace settings', async () => {
    mockSecurity([domain()]);
    const { user } = mountAt('/settings?section=security');
    const role = await screen.findByRole('combobox', { name: 'Default SSO role' });
    await waitFor(() => expect(role).toBeEnabled());
    await user.selectOptions(role, 'viewer');
    await waitFor(() => expect(role).toHaveValue('viewer'));
  });
  it('chooses an IdP and domain, saves disabled, tests discovery, and turns on without resending the secret', async () => {
    const { saves } = mockSecurity([domain(), domain('other.test')]);
    const popup = { opener: window, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Set up SSO' }));
    const sheet = within(screen.getByRole('dialog', { name: 'Set up single sign-on' }));
    expect(sheet.getByRole('radio', { name: /SAML/ })).toBeEnabled();
    await user.click(sheet.getByRole('radio', { name: /Microsoft Entra ID/ }));
    await user.selectOptions(sheet.getByLabelText('Verified domain'), 'other.test');
    await user.click(sheet.getByRole('button', { name: 'Continue' }));
    expect(sheet.getByText(/In your app registration/)).toBeVisible();
    fireEvent.change(sheet.getByLabelText(/^Issuer URL/), {
      target: { value: 'https://login.microsoftonline.com/tenant/v2.0' },
    });
    await user.type(sheet.getByLabelText('Client ID'), 'client');
    await user.type(sheet.getByLabelText('Client secret'), 'private-secret');
    await user.click(sheet.getByRole('button', { name: 'Save connection' }));
    expect(await sheet.findByLabelText('Sign-in redirect URI')).toHaveValue(provider.redirectUri);
    expect(saves[0]).toMatchObject({
      preset: 'entra',
      domain: 'other.test',
      clientSecret: 'private-secret',
      enabled: false,
    });
    await user.click(sheet.getByRole('button', { name: 'Test sign-in' }));
    expect(await sheet.findByRole('status')).toHaveTextContent('Discovery checked');
    expect(popup.location.href).toContain('/auth/sso/start?providerId=sso-1');
    expect(popup.opener).toBeNull();
    expect(sheet.queryByText(/Signed in as/)).toBeNull();
    await user.click(sheet.getByRole('button', { name: 'Show on sign-in page' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(saves.at(-1)).toMatchObject({ enabled: true });
    expect(saves.at(-1)).not.toHaveProperty('clientSecret');
    expect(await screen.findByText('Shown on sign-in page')).toBeVisible();
  });
  it('offers Auth0 and saves its trailing-slash issuer with the advanced Post override', async () => {
    const { saves } = mockSecurity([domain()]);
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Set up SSO' }));
    await user.click(screen.getByRole('radio', { name: /Auth0/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText(/Regular Web Application/)).toBeVisible();
    fireEvent.change(screen.getByLabelText(/^Issuer URL/), {
      target: { value: 'https://acme.eu.auth0.com/' },
    });
    await user.type(screen.getByLabelText('Client ID'), 'auth0-client');
    await user.type(screen.getByLabelText('Client secret'), 'secret');
    await user.click(screen.getByText('Advanced'));
    await user.selectOptions(screen.getByLabelText(/^Token authentication/), 'post');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await waitFor(() =>
      expect(saves[0]).toMatchObject({
        preset: 'auth0',
        issuer: 'https://acme.eu.auth0.com/',
        tokenAuth: 'post',
      }),
    );
  });
  it('edits a generic provider name without resending its secret', async () => {
    const { saves } = mockSecurity([domain()], { ...provider, preset: 'oidc', enabled: true });
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const input = screen.getByLabelText(/^Display name/);
    expect(input).toHaveAttribute('maxlength', '40');
    await user.type(input, 'Acme Login');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Acme Login')).toBeVisible();
    expect(saves[0]).toMatchObject({ displayName: 'Acme Login', tokenAuth: null });
    expect(saves[0]).not.toHaveProperty('clientSecret');
  });
  it.each([
    ['okta', 'Initiate login URI', 'Either Okta or App'],
    ['auth0', 'Application Login URI', 'Application Login URI'],
    ['entra', 'Home page URL', 'Branding & properties'],
    ['google', 'no tile setting', 'SAML tile'],
    ['oidc', 'Initiate login URI', 'If your provider offers'],
  ] as const)(
    'shows a copyable tile URL and instructions for %s',
    async (preset, field, detail) => {
      mockSecurity([domain()], { ...provider, preset });
      const { user } = mountAt('/settings?section=security');
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      expect(screen.getByLabelText('Sign-in start URL')).toHaveValue(
        'https://ocmgr.test/auth/sso/start?providerId=sso-1',
      );
      expect(screen.getByText(new RegExp(detail))).toBeVisible();
      expect(screen.getAllByText(new RegExp(field)).length).toBeGreaterThan(0);
      await user.click(screen.getByRole('button', { name: 'Copy sign-in start url' }));
      expect(await navigator.clipboard.readText()).toBe(
        'https://ocmgr.test/auth/sso/start?providerId=sso-1',
      );
    },
  );
  it('edits a stored provider without exposing its secret and can turn it off', async () => {
    const { saves } = mockSecurity([domain()], { ...provider, enabled: true });
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Client secret')).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/^Issuer URL/)).toHaveAttribute('readonly');
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    await user.type(screen.getByLabelText('Client secret'), 'unsaved');
    await user.click(screen.getByRole('button', { name: 'Hide from sign-in page' }));
    expect(await screen.findByText('Hidden from sign-in page')).toBeVisible();
    expect(saves[0]).toEqual({
      issuer: provider.issuer,
      clientId: provider.clientId,
      domain: provider.domain,
      enabled: false,
    });
  });
  it('replaces the secret explicitly', async () => {
    const { saves } = mockSecurity([domain()], { ...provider, enabled: true });
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    expect(screen.getByLabelText('Client secret')).toHaveValue('');
    await user.type(screen.getByLabelText('Client secret'), 'replacement');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saves[0]).toMatchObject({ clientSecret: 'replacement' }));
  });
  it('reports discovery mismatch without claiming a successful sign-in', async () => {
    mockSecurity([domain()], provider);
    server.use(http.post('/v1/sso/provider/test', () => HttpResponse.json({ issuerMatch: false })));
    const popup = { opener: window, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Test sign-in' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('discovery issuer does not match');
    expect(popup.close).toHaveBeenCalled();
  });
});

describe('email-first SSO sign-in', () => {
  it('preserves an invitation return path', () => {
    const url = new URL(ssoSignInUrl('id', '/invitations/invite-1'));
    expect(url.pathname).toBe('/auth/sso/start');
    expect(url.searchParams.get('callbackURL')).toBe('/invitations/invite-1');
  });
  it.each([
    ['okta', 'Okta'],
    ['auth0', 'Auth0'],
    ['entra', 'Microsoft Entra ID'],
    ['google', 'Google Workspace'],
    ['oidc', 'OIDC'],
    ['saml', 'SSO'],
  ])('offers the %s IdP without sending an email link', async (preset, label) => {
    setAuth({ signedIn: false });
    server.use(
      http.get('/auth/sso/lookup', ({ request }) => {
        expect([...new URL(request.url).searchParams]).toEqual([['domain', 'acme.test']]);
        return HttpResponse.json({ sso: true, providerId: 'id/with spaces', preset });
      }),
    );
    const { user } = mountAt('/');
    await user.type(await screen.findByLabelText('Work email'), 'unknown@acme.test');
    await user.click(await screen.findByRole('button', { name: `Continue with ${label}` }));
    const link = await screen.findByRole('link', { name: `Continue with ${label} →` });
    expect(link).toHaveAttribute(
      'href',
      'http://ocmgr.test/auth/sso/start?providerId=id%2Fwith%20spaces',
    );
    expect(screen.getByLabelText('Work email')).toHaveAttribute('readonly');
    expect(screen.getByText(`acme.test signs in with ${label}`)).toBeVisible();
    expect(recorded.some((r) => r.path === '/auth/sign-in/magic-link')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Email me a link instead' }));
    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toBeVisible();
  });
  it('starts unknown, debounces domain-only lookup, and never sends mail while typing', async () => {
    setAuth({ signedIn: false });
    const { user } = mountAt('/');
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeDisabled();
    const input = screen.getByLabelText('Work email');
    fireEvent.change(input, { target: { value: 'a@acme.test' } });
    fireEvent.change(input, { target: { value: 'another@other.test' } });
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(await screen.findByRole('button', { name: 'Email me a link' })).toBeEnabled();
    const lookups = recorded.filter((r) => r.path === '/auth/sso/lookup');
    expect(lookups).toHaveLength(1);
    expect([...(lookups[0]?.search ?? [])]).toEqual([['domain', 'other.test']]);
    expect(recorded.some((r) => r.path === '/auth/sign-in/magic-link')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Email me a link' }));
    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toBeVisible();
  });
  it('looks up on blur, ignores a stale domain response, and prefers an explicit provider name', async () => {
    setAuth({ signedIn: false });
    const slow = deferredResponse();
    let started = false;
    server.use(
      http.get('/auth/sso/lookup', async ({ request }) => {
        if (new URL(request.url).searchParams.get('domain') === 'old.test') {
          started = true;
          await slow.promise;
          return HttpResponse.json({ sso: true, providerId: 'old', preset: 'okta' });
        }
        return HttpResponse.json({
          sso: true,
          providerId: 'new',
          preset: 'oidc',
          displayName: 'Acme Login',
        });
      }),
    );
    const { user } = mountAt('/');
    const input = await screen.findByLabelText('Work email');
    fireEvent.change(input, { target: { value: 'ada@old.test' } });
    fireEvent.blur(input);
    await waitFor(() => expect(started).toBe(true));
    fireEvent.change(input, { target: { value: 'ada@new.test' } });
    expect(screen.getByRole('button', { name: 'Continue' })).toBeVisible();
    fireEvent.blur(input);
    await screen.findByRole('button', { name: 'Continue with Acme Login' });
    slow.resolve();
    await user.click(screen.getByRole('button', { name: 'Continue with Acme Login' }));
    expect(await screen.findByRole('link', { name: 'Continue with Acme Login →' })).toHaveAttribute(
      'href',
      'http://ocmgr.test/auth/sso/start?providerId=new',
    );
    expect(screen.queryByText(/Continue with Okta/)).toBeNull();
    expect(recorded.some((r) => r.path === '/auth/sign-in/magic-link')).toBe(false);
  });
  it('lets the person change their address and retains the non-SSO flow', async () => {
    setAuth({ signedIn: false });
    server.use(
      http.get('/auth/sso/lookup', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('domain') === 'acme.test'
            ? { sso: true, providerId: 'id', preset: 'okta' }
            : { sso: false },
        ),
      ),
    );
    const { user } = mountAt('/');
    await user.type(await screen.findByLabelText('Work email'), 'ada@acme.test');
    await user.click(await screen.findByRole('button', { name: 'Continue with Okta' }));
    await user.click(await screen.findByRole('button', { name: 'Change' }));
    await user.clear(screen.getByLabelText('Work email'));
    await user.type(screen.getByLabelText('Work email'), 'ada@other.test');
    await user.click(await screen.findByRole('button', { name: 'Email me a link' }));
    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toBeVisible();
    expect(recorded.find((r) => r.path === '/auth/sign-in/magic-link')?.body).toMatchObject({
      email: 'ada@other.test',
    });
  });
  it('surfaces a lookup failure without revealing accounts or silently sending mail', async () => {
    setAuth({ signedIn: false });
    server.use(
      http.get('/auth/sso/lookup', () =>
        HttpResponse.json({ message: 'Try again later.' }, { status: 429 }),
      ),
    );
    const { user } = mountAt('/');
    await user.type(await screen.findByLabelText('Work email'), 'ada@acme.test');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again later.');
    expect(recorded.some((r) => r.path === '/auth/sign-in/magic-link')).toBe(false);
  });
});

const samlProvider: SsoProvider = {
  ...provider,
  protocol: 'saml',
  preset: 'saml',
  displayName: 'Acme Login',
  saml: {
    acsUrl: 'https://ocmgr.test/auth/sso/saml2/sp/acs/sso-1',
    entityId: 'https://ocmgr.test/auth/sso/saml2/sp/metadata?providerId=sso-1',
    metadataUrl: 'https://ocmgr.test/auth/sso/saml2/sp/metadata?providerId=sso-1',
    nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    idpEntityId: 'https://idp.acme.test/entity',
    entryPoint: 'https://idp.acme.test/sso',
    certificates: [
      { fingerprint: 'AB:CD:EF', expiresAt: '2030-01-01T00:00:00.000Z', expiresSoon: true },
    ],
    idpMetadataUrl: 'https://idp.acme.test/metadata',
    lastRefreshedAt: '2026-11-26T00:00:00.000Z',
    emailAttribute: 'email',
    attributes: ['email', 'givenName', 'surname', 'displayName'],
  },
};
describe('SAML setup sheet', () => {
  it('saves disabled, copies SP values, warns about expiry, refreshes and tests before turning on', async () => {
    mockSecurity([domain()]);
    const saves: SsoProviderInput[] = [];
    server.use(
      http.put('/v1/sso/provider', async ({ request }) => {
        const input = (await request.json()) as SsoProviderInput;
        saves.push(input);
        return HttpResponse.json({
          provider: { ...samlProvider, enabled: input.enabled ?? false },
        });
      }),
    );
    const popup = { opener: window, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Set up SSO' }));
    await user.click(screen.getByRole('radio', { name: /SAML/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('button', { name: 'Turn on SSO' })).toBeDisabled();
    await user.type(screen.getByLabelText('IdP metadata URL'), 'https://idp.acme.test/metadata');
    await user.type(screen.getByLabelText(/Display name/), 'Acme Login');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    expect(await screen.findByLabelText('ACS URL')).toHaveValue(samlProvider.saml?.acsUrl);
    expect(screen.getByLabelText('Sign-in start URL')).toHaveValue(
      'https://ocmgr.test/auth/sso/start?providerId=sso-1',
    );
    expect(screen.getByText(/App tiles, including Google Workspace/)).toBeVisible();
    expect(saves[0]).toMatchObject({
      protocol: 'saml',
      enabled: false,
      metadataUrl: 'https://idp.acme.test/metadata',
      displayName: 'Acme Login',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('fewer than 30 days');
    await user.click(screen.getByRole('button', { name: 'Copy entity id' }));
    expect(await navigator.clipboard.readText()).toBe(samlProvider.saml?.entityId);
    await user.click(screen.getByRole('button', { name: 'Refresh metadata' }));
    await waitFor(() => expect(saves.at(-1)).toMatchObject({ refreshMetadata: true }));
    await user.click(screen.getByRole('button', { name: 'Test sign-in' }));
    await waitFor(() => expect(popup.location.href).toContain('/auth/sso/start?providerId=sso-1'));
    expect(screen.getByRole('status')).toHaveTextContent('Complete sign-in');
    await user.click(screen.getByRole('button', { name: 'Turn on SSO' }));
    await waitFor(() => expect(saves.at(-1)).toMatchObject({ protocol: 'saml', enabled: true }));
  });
  it('offers pasted XML and manual entry and keeps validation errors visible', async () => {
    mockSecurity([domain()]);
    server.use(
      http.put('/v1/sso/provider', () =>
        HttpResponse.json(
          { error: { code: 'CONFIG', message: 'The IdP signing certificate is expired.' } },
          { status: 400 },
        ),
      ),
    );
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Set up SSO' }));
    await user.click(screen.getByRole('radio', { name: /SAML/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Paste XML instead' }));
    await user.type(screen.getByLabelText('IdP metadata XML'), '<EntityDescriptor/>');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('expired');
    expect(screen.getByLabelText('IdP metadata XML')).toHaveValue('<EntityDescriptor/>');
    await user.click(screen.getByRole('button', { name: 'Enter manually' }));
    expect(screen.getByLabelText('SSO URL')).toBeVisible();
    expect(screen.getByLabelText('IdP entity ID')).toBeVisible();
    expect(screen.getByLabelText('Signing certificate PEM')).toBeVisible();
  });
  it('labels the Security card with display name and SAML', async () => {
    mockSecurity([domain()], samlProvider);
    mountAt('/settings?section=security');
    expect(await screen.findByText('Acme Login · SAML')).toBeVisible();
  });
  it('uses the generic SSO label for an unnamed SAML provider throughout settings', async () => {
    mockSecurity([domain()], { ...samlProvider, displayName: null });
    mountAt('/settings?section=security');
    expect(await screen.findByText('SSO · SAML')).toBeVisible();
    expect(screen.getByText(/^SSO adds and removes members/)).toBeVisible();
  });
  it('uses the SAML display name on sign-in without changing the sign-in flow', async () => {
    setAuth({ signedIn: false });
    server.use(
      http.get('/auth/sso/lookup', () =>
        HttpResponse.json({
          sso: true,
          providerId: 'sso-1',
          preset: 'saml',
          displayName: 'Acme Login',
        }),
      ),
    );
    const { user } = mountAt('/');
    await user.type(await screen.findByLabelText('Work email'), 'person@acme.test');
    expect(await screen.findByRole('button', { name: 'Continue with Acme Login' })).toBeVisible();
  });
});

it('confirms Require SSO, sends the policy, and reports terminated sessions', async () => {
  const { saves } = mockSecurity([domain()], { ...provider, enabled: true });
  const { user } = mountAt('/settings?section=security');
  const toggle = await screen.findByRole('switch', { name: 'Require SSO for acme.test addresses' });
  await user.click(toggle);
  expect(saves).toHaveLength(0);
  const dialog = within(screen.getByRole('dialog', { name: 'Require SSO?' }));
  expect(
    dialog.getByText(/All non-owners on this domain will need to reconnect their agents/),
  ).toBeVisible();
  await user.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(saves).toHaveLength(0);
  await user.click(toggle);
  await user.click(
    within(screen.getByRole('dialog', { name: 'Require SSO?' })).getByRole('button', {
      name: 'Require SSO',
    }),
  );
  expect(
    await screen.findByText('3 sessions ended, 2 agent connections disconnected'),
  ).toBeVisible();
  expect(saves.at(-1)).toMatchObject({ requireSso: true });
  await user.click(toggle);
  await waitFor(() => expect(saves.at(-1)).toMatchObject({ requireSso: false }));
  // With no agents to disconnect, the toast names sessions only.
  await user.click(toggle);
  await user.click(
    within(screen.getByRole('dialog', { name: 'Require SSO?' })).getByRole('button', {
      name: 'Require SSO',
    }),
  );
  expect(await screen.findByText('3 sessions ended')).toBeVisible();
});
it.each([
  { enabled: false, status: 'verified' as const },
  { enabled: true, status: 'pending' as const },
])('disables Require SSO when unavailable: %j', async (state) => {
  mockSecurity([domain()], { ...provider, ...state });
  mountAt('/settings?section=security');
  expect(
    await screen.findByRole('switch', { name: 'Require SSO for acme.test addresses' }),
  ).toBeDisabled();
  expect(
    screen.getByText('Enable the provider and verify its domain before requiring SSO.'),
  ).toBeVisible();
});
it('keeps the owner email link on required-domain sign-in', async () => {
  setAuth({ signedIn: false });
  server.use(
    http.get('/auth/sso/lookup', () =>
      HttpResponse.json({ sso: true, providerId: 'sso-1', preset: 'okta', required: true }),
    ),
  );
  const { user } = mountAt('/');
  await user.type(await screen.findByRole('textbox', { name: 'Work email' }), 'someone@acme.test');
  await user.click(await screen.findByRole('button', { name: /Continue/ }));
  expect(await screen.findByText('Owners can still use an email link.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Email me a link' })).toBeVisible();
  expect(screen.getByRole('link', { name: /Continue with Okta/ })).toHaveAttribute(
    'href',
    expect.stringContaining('providerId=sso-1'),
  );
});
