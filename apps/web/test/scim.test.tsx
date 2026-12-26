import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { ScimConnection } from '../src/api/scim.js';
import type { SsoProvider } from '../src/api/sso.js';
import { deferredResponse, mountAt, watchMutations } from './render.js';
import { recorded, server, setAuth } from './server.js';

const provider: SsoProvider = {
  providerId: 'okta-1',
  protocol: 'oidc',
  saml: null,
  preset: 'okta',
  displayName: null,
  tokenAuth: 'basic',
  tokenAuthOverride: null,
  enabled: true,
  requireSso: false,
  issuer: 'https://acme.okta.test',
  clientId: 'client',
  clientSecretSet: true,
  domain: 'acme.test',
  status: 'verified',
  redirectUri: 'https://ocmgr.test/auth/sso/callback/okta-1',
  startUrl: 'https://ocmgr.test/auth/sso/start?providerId=okta-1',
};
const now = () => new Date().toISOString();
const expires = () => new Date(Date.now() + 28 * 86400000).toISOString();
const baseUrl = 'https://ocmgr.test/auth/scim/v2';
const plainToken = 'ba_scim_credential_new.once-only-secret';
function mockScim(connected = true, lastRequestAt: string | null = now()) {
  let state: ScimConnection = {
    state: connected ? 'connected' : 'disconnected',
    connectionId: connected ? 'connection-1' : null,
    baseUrl,
    activeUsers: connected ? 41 : 0,
    groups: 2,
    lastRequestAt,
    credentials: connected
      ? [
          {
            id: 'old-token',
            createdAt: now(),
            expiresAt: expires(),
            lastUsedAt: now(),
            status: 'active',
          },
        ]
      : [],
    events: connected
      ? [
          {
            id: 'event-1',
            type: 'scim.deprovision.refused',
            createdAt: now(),
            credentialId: null,
            email: 'r•••@acme.test',
          },
        ]
      : [],
  };
  const calls: string[] = [];
  server.use(
    http.get('/v1/sso/provider', () => HttpResponse.json({ provider })),
    http.get('/v1/settings', () => HttpResponse.json({ ssoDefaultRole: 'viewer' })),
    http.get('/v1/sso/scim', () => HttpResponse.json(state)),
    http.post('/v1/sso/scim', () => {
      calls.push('create');
      state = {
        ...state,
        state: 'connected',
        connectionId: 'connection-1',
        lastRequestAt: null,
        credentials: [
          {
            id: 'new-token',
            createdAt: now(),
            expiresAt: expires(),
            lastUsedAt: null,
            status: 'active',
          },
        ],
      };
      return HttpResponse.json({
        token: plainToken,
        credentialId: 'new-token',
        baseUrl,
        expiresAt: expires(),
      });
    }),
    http.post('/v1/sso/scim/rotate', () => {
      calls.push('rotate');
      state = {
        ...state,
        credentials: [
          ...state.credentials,
          {
            id: 'new-token',
            createdAt: now(),
            expiresAt: expires(),
            lastUsedAt: null,
            status: 'active',
          },
        ],
      };
      return HttpResponse.json({
        token: plainToken,
        credentialId: 'new-token',
        baseUrl,
        expiresAt: expires(),
      });
    }),
    http.post('/v1/sso/scim/revoke', async ({ request }) => {
      const { credentialId } = (await request.json()) as { credentialId: string };
      calls.push(`revoke:${credentialId}`);
      state = {
        ...state,
        credentials: state.credentials.map((c) =>
          c.id === credentialId ? { ...c, status: 'revoked' } : c,
        ),
      };
      return HttpResponse.json({ revoked: true });
    }),
    http.delete('/v1/sso/scim', () => {
      calls.push('remove');
      state = { ...state, state: 'disconnected', credentials: [] };
      return HttpResponse.json({ removed: true });
    }),
  );
  return calls;
}

describe('Provisioning (SCIM)', () => {
  it('does not tell owners to set up SSO while the provider is loading or unavailable', async () => {
    const loading = deferredResponse();
    server.use(
      http.get('/v1/sso/provider', async () => {
        await loading.promise;
        return HttpResponse.json(
          { error: { code: 'DATABASE', message: 'Unavailable' } },
          { status: 503 },
        );
      }),
    );
    mountAt('/settings?section=security');
    try {
      await screen.findByText('Loading single sign-on…');
      expect(screen.queryByText('Set up single sign-on first.')).toBeNull();
    } finally {
      loading.resolve();
    }
    await screen.findByText(/Couldn’t load single sign-on/);
    expect(screen.queryByText('Set up single sign-on first.')).toBeNull();
    expect(recorded.some((r) => r.path === '/v1/sso/scim')).toBe(false);
  });
  it('requires verified SSO before requesting SCIM settings', async () => {
    mountAt('/settings?section=security');
    expect(await screen.findByText('Set up single sign-on first.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Connect SCIM' })).toBeNull();
    expect(recorded.some((r) => r.path === '/v1/sso/scim')).toBe(false);
  });
  it.each(['member', 'viewer'] as const)(
    'withholds the card and its requests from a %s',
    async (role) => {
      setAuth({ role });
      mountAt('/settings?section=security');
      expect(
        await screen.findByText('Only a workspace owner can manage sign-in security.'),
      ).toBeVisible();
      expect(screen.queryByText('Provisioning (SCIM)')).toBeNull();
      expect(recorded.some((r) => r.path.startsWith('/v1/sso'))).toBe(false);
    },
  );
  it('shows connected counts, masked tokens, expiry warnings and masked refusals', async () => {
    mockScim();
    mountAt('/settings?section=security');
    expect(await screen.findByText('SCIM 2.0 · 41 people provisioned')).toBeVisible();
    expect(screen.getByText('Connected', { exact: true })).toBeVisible();
    const masked = screen.getByText('scim_••••••••');
    expect(masked).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'SCIM base URL' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy SCIM base URL' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Revoke token oken' })).not.toHaveClass('underline');
    expect(screen.getByText(/^Expires /).querySelector('.bg-ink')).not.toBeNull();
    expect(
      screen
        .getByText("Kept r•••@acme.test. They're the last owner, so add another owner first.")
        .closest('li')
        ?.querySelector('.bg-ink'),
    ).not.toBeNull();
    expect(screen.queryByText(plainToken)).toBeNull();
  });
  it('shows a waiting status until the provider makes its first request', async () => {
    mockScim(true, null);
    mountAt('/settings?section=security');
    expect(await screen.findByText('Waiting for Okta')).toBeVisible();
    expect(screen.getByText('No requests yet')).toBeVisible();
  });
  it('shows a newly issued token once, copies it, and uses the actual role and domain', async () => {
    const calls = mockScim(false, null);
    const view = mountAt('/settings?section=security');
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await view.user.click(await screen.findByRole('button', { name: 'Connect SCIM' }));
    expect(await screen.findByText(plainToken)).toBeVisible();
    expect(screen.getByText('Copy the token now. You won’t see it again.')).toBeVisible();
    expect(
      screen.getByText('People Okta adds join as Viewers. Only acme.test addresses are accepted.'),
    ).toBeVisible();
    await view.user.click(screen.getByRole('button', { name: 'Copy token' }));
    expect(copy).toHaveBeenCalledWith(plainToken);
    expect(
      JSON.stringify(
        view.queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(plainToken);
    await view.user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    expect(screen.queryByText(plainToken)).toBeNull();
    view.unmount();
    mountAt('/settings?section=security');
    expect(await screen.findByText('Waiting for Okta')).toBeVisible();
    expect(screen.queryByText(plainToken)).toBeNull();
    expect(calls).toEqual(['create']);
  });
  it('asks before the owner leaves a new token behind', async () => {
    mockScim();
    const { user, router, queryClient } = mountAt('/settings?section=security');
    const seen = watchMutations(queryClient);
    await user.click(await screen.findByRole('button', { name: 'Rotate token' }));
    expect(await screen.findByText(plainToken)).toBeVisible();
    expect(seen()).not.toContain(plainToken);
    void router.navigate({ to: '/settings', search: { section: 'members' } });
    await user.click(await screen.findByRole('button', { name: 'Stay here' }));
    expect(screen.getByText(plainToken)).toBeVisible();
    void router.navigate({ to: '/settings', search: { section: 'members' } });
    await user.click(await screen.findByRole('button', { name: 'Leave without keeping it' }));
    expect(await screen.findByLabelText('Invite by email')).toBeVisible();
    expect(screen.queryByText(plainToken)).toBeNull();
  });
  it('rotates once and leaves the overlapping token visible and revocable', async () => {
    const calls = mockScim();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Rotate token' }));
    expect(await screen.findByText(plainToken)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Rotate token' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Revoke token oken' })).toBeVisible();
    expect(calls).toEqual(['rotate']);
  });
  it('confirms disconnect and explains that provisioned people stay members', async () => {
    const calls = mockScim();
    const { user } = mountAt('/settings?section=security');
    const disconnect = await screen.findByRole('button', { name: 'Disconnect' });
    expect(disconnect).toHaveClass('border', 'border-rule');
    expect(screen.queryByRole('button', { name: 'Provisioning actions' })).toBeNull();
    await user.click(disconnect);
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect provisioning?' });
    expect(dialog).toHaveAccessibleDescription(
      /Okta.*SCIM 2.0.*stops adding and removing members.*Current members keep their access/,
    );
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('button', { name: 'Connect SCIM' })).toBeVisible();
    expect(calls).toEqual(['remove']);
  });
  it('revokes a token after confirmation and reports when no tokens remain', async () => {
    const calls = mockScim();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Revoke token oken' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke this token?' });
    await user.click(within(dialog).getByRole('button', { name: 'Revoke token' }));
    expect(
      await screen.findByText('No active tokens. Rotate a token to resume provisioning.'),
    ).toBeVisible();
    expect(calls).toEqual(['revoke:old-token']);
  });
  it('keeps the connected card when a rotation is refused', async () => {
    mockScim();
    server.use(
      http.post('/v1/sso/scim/rotate', () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Revoke an existing token first.' } },
          { status: 409 },
        ),
      ),
    );
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Rotate token' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Revoke an existing token first.');
    expect(screen.getByText('SCIM 2.0 · 41 people provisioned')).toBeVisible();
    expect(screen.queryByText(plainToken)).toBeNull();
  });
  it('labels only actively provisioned members', async () => {
    server.use(
      http.get('/v1/workspace-users', () =>
        HttpResponse.json({
          callerId: 'user-1',
          invitations: [],
          users: [
            {
              userId: 'user-1',
              provisioned: false,
              twoFactorEnabled: false,
              lastSignInMethod: 'sso',
            },
            {
              userId: 'user-2',
              provisioned: true,
              twoFactorEnabled: false,
              lastSignInMethod: 'sso',
            },
          ],
        }),
      ),
    );
    mountAt('/settings?section=members');
    const label = await screen.findByText(/^Provisioned · /);
    expect(label.closest('tr')).toHaveTextContent('Grace Hopper');
    expect(screen.getAllByText(/^Provisioned · /)).toHaveLength(1);
  });
});

it('uses theme tokens and no internal rules in the SCIM card', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/screens/settings/scim-section.tsx'),
    'utf8',
  );
  expect(source).not.toMatch(/#(?:EFEFEF|FFF6FA|B4237A)/i);
  expect(source).not.toContain('border-t');
});
