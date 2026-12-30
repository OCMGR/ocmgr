import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import type { Json200 } from '../src/api/client.js';
import type { SsoProvider } from '../src/api/sso.js';
import type { TrustedIssuer, TrustedIssuerInput } from '../src/api/trusted-issuers.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, server, setAuth } from './server.js';

const okta: TrustedIssuer = {
  id: 'trust-okta',
  workspaceId: 'ws-1',
  issuer: 'https://acme.okta.com',
  jwksUri: 'https://acme.okta.com/oauth2/v1/keys',
  acceptedAudiences: ['https://datum.test'],
  allowedGrants: ['jwt_bearer', 'token_exchange'],
  enabled: true,
  createdBy: 'u-1',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const other: TrustedIssuer = {
  ...okta,
  id: 'trust-other',
  issuer: 'https://idp.example.org',
  enabled: false,
  allowedGrants: ['jwt_bearer'],
};
const sso: SsoProvider = {
  providerId: 'sso-1',
  protocol: 'oidc',
  saml: null,
  preset: 'okta',
  displayName: null,
  tokenAuth: 'basic',
  tokenAuthOverride: null,
  enabled: true,
  requireSso: false,
  issuer: okta.issuer,
  clientId: 'client',
  clientSecretSet: true,
  domain: 'acme.test',
  status: 'verified',
  redirectUri: 'https://datum.test/auth/sso/callback/sso-1',
  startUrl: 'https://datum.test/auth/sso/start?providerId=sso-1',
};
function agent(
  id: string,
  enterprise?: Partial<
    NonNullable<Json200<'list_agent_connections'>['connections'][number]['enterprise']>
  >,
) {
  return {
    grantId: id,
    clientId: 'https://agent.test/client.json',
    name: 'Claude',
    uri: null,
    kind: 'cimd' as const,
    userId: 'u-1',
    email: 'ada@lattice.com',
    scopes: ['read'],
    authorisedAt: okta.createdAt,
    lastRenewedAt: null,
    workspace: true,
    gateways: [],
    mine: true,
    subscriptionCount: 0,
    ...(enterprise
      ? {
          enterprise: {
            issuerId: okta.id,
            issuer: okta.issuer,
            personName: 'Ada',
            disconnectedAt: null,
            revokedAt: null,
            ...enterprise,
          },
        }
      : {}),
  };
}
function fixture(rows: TrustedIssuer[] = [okta, other], provider: SsoProvider | null = sso) {
  let current = rows;
  const posts: TrustedIssuerInput[] = [];
  const patches: { id: string; body: Record<string, unknown> }[] = [];
  const deletes: string[] = [];
  const ssoReads: string[] = [];
  server.use(
    http.get('/v1/sso/provider', () => {
      ssoReads.push('provider');
      return HttpResponse.json({ provider });
    }),
    http.get('/v1/sso/domains', () => {
      ssoReads.push('domains');
      return HttpResponse.json({
        domains: [
          {
            domain: 'acme.test',
            status: 'verified',
            usedForSso: true,
            txt: { name: 'record', value: 'value' },
          },
        ],
      });
    }),
    http.get('/v1/idp/trust', () => HttpResponse.json({ issuers: current })),
    http.get('/v1/agent-connections', () =>
      HttpResponse.json({
        connections: [
          agent('active-1', {}),
          agent('active-2', {}),
          agent('disconnected', { disconnectedAt: okta.createdAt }),
          agent('revoked', { revokedAt: okta.createdAt }),
          agent('different', { issuerId: 'unlisted' }),
          agent('ordinary'),
        ],
      }),
    ),
    http.post('/v1/idp/trust', async ({ request }) => {
      const body = (await request.json()) as TrustedIssuerInput;
      posts.push(body);
      const issuer = { ...okta, ...body, issuer: body.fromSso ? sso.issuer : body.issuer };
      if (!body.dry_run) current = [...current, issuer as TrustedIssuer];
      return HttpResponse.json({ issuer, ...(body.dry_run ? { dryRun: true } : {}) });
    }),
    http.patch('/v1/idp/trust/:id', async ({ request, params }) => {
      const body = (await request.json()) as Record<string, unknown>;
      patches.push({ id: String(params.id), body });
      current = current.map((row) => (row.id === params.id ? { ...row, ...body } : row));
      return HttpResponse.json({ issuer: current.find((row) => row.id === params.id) });
    }),
    http.delete('/v1/idp/trust/:id', ({ params }) => {
      deletes.push(String(params.id));
      const issuer = current.find((row) => row.id === params.id);
      current = current.filter((row) => row.id !== params.id);
      return HttpResponse.json({ issuer });
    }),
  );
  return { posts, patches, deletes, ssoReads };
}
async function openAdd(user: ReturnType<typeof mountAt>['user']) {
  await user.click(await screen.findByRole('button', { name: 'Add provider' }));
  return within(screen.getByRole('dialog', { name: 'Add a trusted provider' }));
}

describe('trusted identity providers', () => {
  it('renders labels, same-as-SSO metadata, grants, both statuses and only active enterprise grant counts', async () => {
    fixture();
    mountAt('/settings?section=security');
    const table = within(await screen.findByRole('table', { name: 'Trusted identity providers' }));
    const row = within(
      table.getByText(`${okta.issuer} · same as SSO`).closest('tr') as HTMLTableRowElement,
    );
    expect(row.getByText('Okta')).toBeVisible();
    expect(row.getByText('Agent sign-in')).toBeVisible();
    expect(row.getByText('Gateway exchange')).toBeVisible();
    expect(await row.findByText('2')).toBeVisible();
    expect(row.getByText('Enabled')).toBeVisible();
    const disabled = within(table.getByText(other.issuer).closest('tr') as HTMLTableRowElement);
    expect(disabled.getByText('idp.example.org')).toBeVisible();
    expect(disabled.getByText('Disabled')).toBeVisible();
    expect(disabled.getByText('0')).toHaveClass('text-muted');
    expect(disabled.queryByText('Gateway exchange')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add provider' })).not.toHaveClass('bg-accent');
    expect(screen.getByRole('button', { name: 'Add provider' })).toHaveClass(
      'border',
      'border-rule',
    );
  });

  it.each(['member', 'viewer'] as const)(
    'shows one read-only note to a %s without requesting owner settings or either list',
    async (role) => {
      const { ssoReads } = fixture();
      const listReads: string[] = [];
      server.use(
        ...['/v1/idp/trust', '/v1/idp/clients'].map((path) =>
          http.get(path, () => {
            listReads.push(path);
            return HttpResponse.json(
              { error: { code: 'FORBIDDEN', message: 'Owner only.' } },
              { status: 403 },
            );
          }),
        ),
      );
      setAuth({ role });
      mountAt('/settings?section=security');
      expect(
        await screen.findByText(
          'Only a workspace owner can manage trusted identity providers and gateway clients.',
        ),
      ).toBeVisible();
      expect(screen.queryByRole('table', { name: 'Trusted identity providers' })).toBeNull();
      expect(screen.queryByRole('table', { name: 'Gateway clients' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add provider' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add client' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(ssoReads).toEqual([]);
      expect(listReads).toEqual([]);
      expect(recorded.filter(({ path }) => path === '/v1/scim/status')).toEqual([]);
    },
  );

  it('does not show a fabricated zero when agent counts fail to load', async () => {
    fixture([okta]);
    server.use(
      http.get('/v1/agent-connections', () =>
        HttpResponse.json(
          {
            error: { code: 'CONFIG', message: 'Agent counts unavailable.' },
          },
          { status: 503 },
        ),
      ),
    );
    mountAt('/settings?section=security');
    const table = within(await screen.findByRole('table', { name: 'Trusted identity providers' }));
    expect(await table.findByTitle('Agent counts unavailable')).toHaveTextContent('…');
    expect(table.queryByText('0')).toBeNull();
  });

  it('keeps outline Add actions in their headings when lists are empty', async () => {
    fixture([], null);
    server.use(http.get('/v1/sso/domains', () => HttpResponse.json({ domains: [] })));
    mountAt('/settings?section=security');
    const empty = await screen.findByText('No trusted identity providers yet.');
    expect(empty).toHaveClass('text-base', 'text-muted');
    const add = screen.getByRole('button', { name: 'Add provider' });
    expect(add.closest('section')).toBe(
      screen.getByRole('heading', { name: 'Trusted identity providers' }).closest('section'),
    );
    expect(empty).not.toContainElement(add);
    expect(screen.getByRole('button', { name: 'Add provider' })).not.toHaveClass('bg-accent');
    expect(screen.getByRole('button', { name: 'Add provider' })).toHaveClass(
      'border',
      'border-rule',
    );
    expect(screen.getByRole('button', { name: 'Add domain' })).not.toHaveClass('bg-accent');
  });

  it('discovers from OIDC SSO before saving the selected grants, audience and enabled state', async () => {
    const { posts } = fixture([]);
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    expect(sheet.getByRole('radio', { name: /Same as your single sign-on/ })).toBeChecked();
    expect(await sheet.findByText('Public, reachable')).toBeVisible();
    expect(posts).toEqual([{ fromSso: true, allowedGrants: ['jwt_bearer'], dry_run: true }]);
    expect(sheet.getByText(okta.jwksUri).closest('dd')).toHaveTextContent('pinned');
    expect(sheet.queryByText('Keys')).toBeNull();
    expect(sheet.getByLabelText('Tokens must be addressed to')).toHaveValue('https://datum.test');
    expect(sheet.getByRole('switch', { name: 'Enable now' })).toBeChecked();
    await user.click(sheet.getByRole('checkbox', { name: /Gateway exchange/ }));
    await user.click(sheet.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts[1]).toEqual({
      fromSso: true,
      allowedGrants: ['jwt_bearer', 'token_exchange'],
      acceptedAudiences: ['https://datum.test'],
      enabled: true,
    });
  });

  it('adds another issuer with a custom audience and requires at least one grant', async () => {
    const { posts } = fixture([]);
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    await user.click(sheet.getByRole('radio', { name: 'Another issuer URL' }));
    fireEvent.change(sheet.getByLabelText('Issuer URL'), { target: { value: other.issuer } });
    expect(sheet.getByRole('button', { name: 'Add provider' })).toBeDisabled();
    await sheet.findByText('Public, reachable');
    await user.click(sheet.getByRole('checkbox', { name: /Agent sign-in/ }));
    expect(sheet.getByRole('button', { name: 'Add provider' })).toBeDisabled();
    await user.click(sheet.getByRole('checkbox', { name: /Gateway exchange/ }));
    fireEvent.change(sheet.getByLabelText('Tokens must be addressed to'), {
      target: { value: 'https://custom.test' },
    });
    await user.click(sheet.getByRole('switch', { name: 'Enable now' }));
    await user.click(sheet.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts).toContainEqual({
      issuer: other.issuer,
      allowedGrants: ['jwt_bearer'],
      dry_run: true,
    });
    expect(posts.at(-1)).toEqual({
      issuer: other.issuer,
      allowedGrants: ['token_exchange'],
      acceptedAudiences: ['https://custom.test'],
      enabled: false,
    });
  });

  it('explains why SAML cannot be copied and starts with another issuer', async () => {
    fixture([], { ...sso, protocol: 'saml', preset: 'saml' });
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    expect(sheet.queryByRole('radio', { name: /Same as/ })).toBeNull();
    expect(sheet.getByText(/SAML single sign-on cannot be copied/)).toBeVisible();
    expect(sheet.getByRole('radio', { name: 'Another issuer URL' })).toBeChecked();
    expect(sheet.getByLabelText('Issuer URL')).toHaveValue('');
  });

  it('shows discovery failure in the sheet, prevents saving, and lets the owner retry', async () => {
    fixture([]);
    let failed = true;
    server.use(
      http.post('/v1/idp/trust', () =>
        failed
          ? HttpResponse.json(
              { error: { code: 'CONFIG', message: 'Signing keys could not be reached.' } },
              { status: 400 },
            )
          : HttpResponse.json({ issuer: okta, dryRun: true }),
      ),
    );
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    expect(await sheet.findByRole('alert')).toHaveTextContent('Signing keys could not be reached.');
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(sheet.getByRole('button', { name: 'Add provider' })).toBeDisabled();
    failed = false;
    await user.click(sheet.getByRole('button', { name: 'Try again' }));
    expect(await sheet.findByText('Public, reachable')).toBeVisible();
  });

  it('keeps save failures and entered values in the sheet', async () => {
    fixture([]);
    server.use(
      http.post('/v1/idp/trust', async ({ request }) => {
        const body = (await request.json()) as TrustedIssuerInput;
        return body.dry_run
          ? HttpResponse.json({ issuer: okta, dryRun: true })
          : HttpResponse.json(
              { error: { code: 'CONFLICT', message: 'This issuer is already trusted.' } },
              { status: 409 },
            );
      }),
    );
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    await sheet.findByText('Public, reachable');
    await user.click(sheet.getByRole('button', { name: 'Add provider' }));
    expect(await sheet.findByRole('alert')).toHaveTextContent('This issuer is already trusted.');
    expect(sheet.getByLabelText('Tokens must be addressed to')).toHaveValue('https://datum.test');
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it.each(['Disable', 'Remove'] as const)(
    '%s confirms token loss, allows cancel, then calls the exact provider route',
    async (action) => {
      const { patches, deletes } = fixture();
      const { user } = mountAt('/settings?section=security');
      await user.click(await screen.findByRole('button', { name: 'Actions for Okta' }));
      await user.click(screen.getByRole('menuitem', { name: action }));
      let dialog = within(screen.getByRole('dialog', { name: `${action} Okta?` }));
      if (action === 'Disable') {
        expect(dialog.getByText('Trusted provider')).toBeVisible();
        expect(dialog.getByText(okta.issuer)).toBeVisible();
        expect(dialog.getByText(/lose access on their next request/)).toHaveTextContent(
          /won’t restore their tokens/,
        );
      } else {
        expect(dialog.getByText(/lose access on their next request/)).toHaveTextContent(
          /Adding it again won’t restore their tokens/,
        );
      }
      expect(patches).toHaveLength(0);
      expect(deletes).toHaveLength(0);
      await user.click(dialog.getByRole('button', { name: 'Cancel' }));
      await user.click(screen.getByRole('button', { name: 'Actions for Okta' }));
      await user.click(screen.getByRole('menuitem', { name: action }));
      dialog = within(screen.getByRole('dialog'));
      await user.click(dialog.getByRole('button', { name: `${action} provider` }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      if (action === 'Disable')
        expect(patches).toEqual([{ id: okta.id, body: { enabled: false } }]);
      else expect(deletes).toEqual([okta.id]);
    },
  );

  it('keeps the selected provider and allows a retry after a failed disable', async () => {
    const { patches } = fixture();
    server.use(
      http.patch(
        '/v1/idp/trust/:id',
        () =>
          HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Provider changed.' } },
            { status: 409 },
          ),
        { once: true },
      ),
    );
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Actions for Okta' }));
    await user.click(screen.getByRole('menuitem', { name: 'Disable' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Disable Okta?' }));
    const disable = dialog.getByRole('button', { name: 'Disable provider' });
    await user.click(disable);
    expect(await dialog.findByRole('alert')).toHaveTextContent('Provider changed.');
    expect(dialog.getByText(okta.issuer)).toBeVisible();
    await user.click(disable);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches).toEqual([{ id: okta.id, body: { enabled: false } }]);
  });

  it('enables a disabled provider', async () => {
    const { patches } = fixture();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Actions for idp.example.org' }));
    await user.click(screen.getByRole('menuitem', { name: 'Enable' }));
    await waitFor(() => expect(patches).toEqual([{ id: other.id, body: { enabled: true } }]));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('edits policy through PATCH without discovery or an editable issuer', async () => {
    const { posts, patches } = fixture();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: 'Actions for Okta' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const sheet = within(screen.getByRole('dialog', { name: 'Edit Okta' }));
    expect(sheet.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(sheet.getByLabelText('Issuer URL')).toHaveAttribute('readonly');
    expect(sheet.getByText(/Narrowing what agents may use/)).toBeVisible();
    await user.click(sheet.getByRole('checkbox', { name: /Gateway exchange/ }));
    fireEvent.change(sheet.getByLabelText('Tokens must be addressed to'), {
      target: { value: 'https://new.test, https://second.test' },
    });
    await user.click(sheet.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts).toHaveLength(0);
    expect(patches).toEqual([
      {
        id: okta.id,
        body: {
          allowedGrants: ['jwt_bearer'],
          acceptedAudiences: ['https://new.test', 'https://second.test'],
          expected: {
            acceptedAudiences: okta.acceptedAudiences,
            allowedGrants: okta.allowedGrants,
          },
        },
      },
    ]);
  });

  it('ignores stale discovery when another issuer is chosen', async () => {
    fixture([]);
    const slow = deferredResponse();
    let started = false;
    server.use(
      http.post('/v1/idp/trust', async ({ request }) => {
        const body = (await request.json()) as TrustedIssuerInput;
        if (body.fromSso) {
          started = true;
          await slow.promise;
        }
        return HttpResponse.json({
          issuer: body.fromSso ? okta : { ...other, jwksUri: `${other.issuer}/keys` },
          dryRun: true,
        });
      }),
    );
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    await waitFor(() => expect(started).toBe(true));
    await user.click(sheet.getByRole('radio', { name: 'Another issuer URL' }));
    fireEvent.change(sheet.getByLabelText('Issuer URL'), { target: { value: other.issuer } });
    await sheet.findByText('Public, reachable');
    slow.resolve();
    expect(sheet.getByText(`${other.issuer}/keys`)).toBeVisible();
    expect(sheet.queryByText(okta.jwksUri)).toBeNull();
  });
});
