import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';

beforeEach(reset);
function fixture(mine = true, fail = false, revoked = false) {
  let disconnected = !revoked;
  const bodies: unknown[] = [];
  server.use(
    http.get('/auth/oauth/connectors', () =>
      HttpResponse.json({
        mcpUrl: 'https://datum.test/mcp/ws-1',
        oauth: true,
        connectors: [
          {
            clientId: 'https://gateway.example.com/client.json',
            name: 'Gateway',
            uri: 'https://gateway.example.com',
            kind: 'cimd',
            userId: mine ? 'u-1' : 'u-2',
            email: mine ? 'ada@lattice.com' : 'other@lattice.com',
            scopes: ['read', 'write', 'admin'],
            authorisedAt: '2026-12-01T12:00:00Z',
            grantId: 'enterprise-grant',
            lastRenewedAt: null,
            workspace: true,
            gateways: [],
            mine,
            enterprise: {
              issuerId: 'trust',
              issuer: 'https://idp.example.com',
              personName: mine ? 'Ada' : 'Other',
              disconnectedAt: disconnected ? '2026-12-01T12:00:00Z' : null,
              revokedAt: revoked ? '2026-12-01T12:00:00Z' : null,
            },
          },
        ],
      }),
    ),
    http.post('/v1/agent-connections/reconnect', async ({ request }) => {
      bodies.push(await request.json());
      if (fail)
        return HttpResponse.json(
          { error: { code: 'FORBIDDEN', message: 'Only the person may reconnect.' } },
          { status: 403 },
        );
      disconnected = false;
      return HttpResponse.json({ reconnected: 1 });
    }),
  );
  return bodies;
}
it('reconnects your disconnected grant and refreshes the row', async () => {
  const bodies = fixture();
  const { user } = mountAt('/settings?section=access');
  const button = await screen.findByRole('button', { name: 'Reconnect' });
  expect(button).toBeEnabled();
  await user.click(button);
  await waitFor(() =>
    expect(bodies).toEqual([
      { client_id: 'https://gateway.example.com/client.json', grant_id: 'enterprise-grant' },
    ]),
  );
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument(),
  );
  expect(
    await screen.findByText('Agent reconnected. A new identity assertion can mint access.'),
  ).toBeVisible();
});
it('identifies who can reconnect the enterprise grant and dismisses without revoking', async () => {
  fixture();
  const { user } = mountAt('/settings?section=access');
  await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
  const disconnect = await screen.findByRole('button', { name: 'Disconnect' });
  await user.click(disconnect);
  const dialog = await screen.findByRole('dialog', { name: 'Disconnect Gateway?' });
  expect(dialog).toHaveAccessibleDescription(
    /ada@lattice.com.*Datum MCP.*Only Ada can reconnect Gateway/,
  );
  expect(within(dialog).getByRole('heading', { name: 'Disconnect Gateway?' })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(disconnect).toHaveFocus();
  expect(recorded.some((r) => r.path === '/auth/oauth/connectors/revoke')).toBe(false);
});

it('never offers an owner a reconnect button for someone else', async () => {
  fixture(false);
  mountAt('/settings?section=access');
  expect(await screen.findByText('Disconnected')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
});
it('offers a member Reconnect on their own disconnected grant', async () => {
  setAuth({ role: 'member' });
  fixture();
  mountAt('/settings?section=access');
  expect(await screen.findByText('Disconnected')).toBeVisible();
  expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeEnabled();
});
it('keeps the grant disconnected and shows a server refusal', async () => {
  fixture(true, true);
  const { user } = mountAt('/settings?section=access');
  await user.click(await screen.findByRole('button', { name: 'Reconnect' }));
  expect(await screen.findByText('Only the person may reconnect.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled();
});

it('labels the identity provider by its everyday name', async () => {
  const { idpLabel } = await import('../src/screens/settings/idp-label.js');
  expect(idpLabel('https://commonground.okta.com')).toBe('Okta');
  expect(idpLabel('https://login.microsoftonline.com/tenant/v2.0')).toBe('Entra ID');
  expect(idpLabel('https://idp.example.org/realms/acme')).toBe('idp.example.org');
  expect(idpLabel('not a url')).toBe('not a url');
});

it('can disconnect future mints after an issuer policy change revoked existing tokens', async () => {
  fixture(true, false, true);
  const { user } = mountAt('/settings?section=access');
  expect(await screen.findByText('Revoked')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Disconnect' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('This blocks new access to Datum MCP.');
});

it('links enterprise agents to trusted providers in Security', async () => {
  fixture();
  mountAt('/settings?section=access');
  expect(
    await screen.findByRole('link', {
      name: 'Manage it in Security → Trusted identity providers.',
    }),
  ).toHaveAttribute('href', '/settings?section=security');
  expect(
    screen.getByText(/Agents marked “Via …” sign in through your identity provider/),
  ).not.toHaveClass('truncate');
});

it('omits the provider link when no enterprise agents are connected', async () => {
  mountAt('/settings?section=access');
  await screen.findByText('verified · calls itself Claude');
  expect(screen.queryByRole('link', { name: /Manage it in Security/ })).toBeNull();
});
