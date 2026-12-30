import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { Json200 } from '../src/api/client.js';
import type { GatewayClient, GatewayClientInput } from '../src/api/gateway-clients.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, server } from './server.js';

const secret = 'dcs_once_only_add';
const rotatedSecret = 'dcs_once_only_rotate';
const tokenEndpoint = 'https://tokens.datum.test/custom/token-endpoint';
const kong: GatewayClient = {
  id: 'registration-kong',
  workspaceId: 'ws-1',
  clientId: 'dcl_kong',
  name: 'Kong gateway',
  authMethod: 'client_secret_basic',
  jwksUri: null,
  allowedGrants: ['token_exchange'],
  enabled: true,
  createdBy: 'u-1',
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  disabledAt: null,
  secretRotatedAt: '2026-11-28T23:00:00Z',
};
const privateKey: GatewayClient = {
  ...kong,
  id: 'registration-key',
  clientId: 'dcl_key',
  name: 'agentgateway (staging)',
  authMethod: 'private_key_jwt',
  jwksUri: 'https://gateway.test/keys',
  allowedGrants: ['jwt_bearer', 'token_exchange'],
  enabled: false,
  disabledAt: kong.updatedAt,
  secretRotatedAt: null,
};
type Agent = Json200<'list_agent_connections'>['connections'][number];
const enterprise: NonNullable<Agent['enterprise']> = {
  issuerId: 'trust-okta',
  issuer: 'https://acme.okta.com',
  personName: 'Ada',
  disconnectedAt: null,
  revokedAt: null,
};
function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    grantId: id,
    clientId: kong.clientId,
    name: kong.name,
    uri: null,
    kind: 'registered',
    userId: 'u-1',
    email: 'ada@lattice.com',
    scopes: ['read'],
    authorisedAt: kong.createdAt,
    lastRenewedAt: null,
    workspace: true,
    gateways: [],
    mine: true,
    subscriptionCount: 0,
    enterprise: {
      issuerId: 'trust-okta',
      issuer: 'https://acme.okta.com',
      personName: 'Ada',
      disconnectedAt: null,
      revokedAt: null,
    },
    ...overrides,
  };
}
function fixture(rows: GatewayClient[] = [kong, privateKey]) {
  let current = rows;
  const posts: GatewayClientInput[] = [];
  const patches: { id: string; body: Record<string, unknown> }[] = [];
  const deletes: string[] = [];
  const rotations: string[] = [];
  server.use(
    http.get('/v1/idp/clients', () => HttpResponse.json({ clients: current })),
    http.get('/v1/sso/domains', () =>
      HttpResponse.json({
        domains: [
          {
            domain: 'acme.test',
            status: 'verified',
            usedForSso: false,
            txt: { name: 'record', value: 'value' },
          },
        ],
      }),
    ),
    http.get('/v1/agent-connections', () =>
      HttpResponse.json({
        connections: [
          agent('one'),
          agent('two', { workspace: false, gateways: ['sales'] }),
          agent('disconnected', {
            enterprise: { ...enterprise, disconnectedAt: kong.updatedAt },
          }),
          agent('revoked', {
            enterprise: { ...enterprise, revokedAt: kong.updatedAt },
          }),
          agent('different', { clientId: 'dcl_other' }),
          // Ordinary OAuth grants for the same client do not count.
          Object.fromEntries(
            Object.entries(agent('ordinary')).filter(([key]) => key !== 'enterprise'),
          ),
        ],
      }),
    ),
    http.get('/.well-known/oauth-authorization-server', () =>
      HttpResponse.json({ token_endpoint: tokenEndpoint }),
    ),
    http.post('/v1/idp/clients', async ({ request }) => {
      const body = (await request.json()) as GatewayClientInput;
      posts.push(body);
      const client: GatewayClient = {
        ...kong,
        ...body,
        jwksUri: body.jwksUri ?? null,
        secretRotatedAt: null,
      };
      if (!body.dry_run) current = [...current, client];
      return HttpResponse.json({
        client,
        ...(body.dry_run
          ? { dryRun: true }
          : body.authMethod !== 'private_key_jwt'
            ? { clientSecret: secret }
            : {}),
      });
    }),
    http.patch('/v1/idp/clients/:id', async ({ request, params }) => {
      const body = (await request.json()) as Record<string, unknown>;
      patches.push({ id: String(params.id), body });
      current = current.map((client) =>
        client.id === params.id ? { ...client, ...body } : client,
      );
      return HttpResponse.json({ client: current.find((client) => client.id === params.id) });
    }),
    http.delete('/v1/idp/clients/:id', ({ params }) => {
      deletes.push(String(params.id));
      const client = current.find((client) => client.id === params.id);
      current = current.filter((client) => client.id !== params.id);
      return HttpResponse.json({ client });
    }),
    http.post('/v1/idp/clients/:id/rotate-secret', ({ params }) => {
      rotations.push(String(params.id));
      current = current.map((client) =>
        client.id === params.id
          ? { ...client, secretRotatedAt: '2026-12-02T10:30:00.000Z' }
          : client,
      );
      return HttpResponse.json({
        client: current.find((client) => client.id === params.id),
        clientSecret: rotatedSecret,
      });
    }),
  );
  return { posts, patches, deletes, rotations };
}
async function openAdd(user: ReturnType<typeof mountAt>['user']) {
  await user.click(await screen.findByRole('button', { name: 'Add client' }));
  return within(screen.getByRole('dialog', { name: 'Add a gateway client' }));
}
async function menu(user: ReturnType<typeof mountAt>['user'], action: string, name = kong.name) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
  await user.click(screen.getByRole('menuitem', { name: action }));
  return within(screen.getByRole('dialog'));
}
function expectNoCachedSecret(queryClient: ReturnType<typeof mountAt>['queryClient']) {
  const caches = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.state),
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  ]);
  expect(caches).not.toContain(secret);
  expect(caches).not.toContain(rotatedSecret);
  expect(caches).not.toContain('clientSecret');
}

describe('gateway clients', () => {
  it('renders both methods, actual rotation dates, grants, statuses and active enterprise counts', async () => {
    fixture();
    mountAt('/settings?section=security');
    const table = within(await screen.findByRole('table', { name: 'Gateway clients' }));
    const row = within(table.getByText(kong.name).closest('tr') as HTMLTableRowElement);
    expect(await row.findByText(`${kong.clientId} · secret, rotated 28 Nov`)).toHaveClass(
      'font-mono',
    );
    expect(row.getByText('2')).toHaveClass('tabular-nums');
    expect(row.getByText('Enabled')).toBeVisible();
    expect(row.getByText('Gateway exchange')).toBeVisible();
    const keyRow = within(table.getByText(privateKey.name).closest('tr') as HTMLTableRowElement);
    expect(keyRow.getByText(`${privateKey.clientId} · private key, keys pinned`)).toBeVisible();
    expect(keyRow.getByText('0')).toHaveClass('text-muted');
    expect(keyRow.getByText('Disabled')).toBeVisible();
    expect(keyRow.getByText('Agent sign-in')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add client' })).not.toHaveClass('bg-accent');
    expect(screen.getByRole('button', { name: 'Add client' })).toHaveClass('border', 'border-rule');
    expect(screen.getByRole('button', { name: 'Add provider' })).not.toHaveClass('bg-accent');
    expect(
      screen.getByText(
        'The secret is shown once. Disabling a client ends every agent it signed in.',
      ),
    ).toBeVisible();
    expect(recorded.filter(({ path }) => path === '/v1/audit')).toEqual([]);
  });

  it('copies the full OAuth ID for the selected client after setup', async () => {
    fixture();
    const { user } = mountAt('/settings?section=security');
    for (const client of [kong, privateKey]) {
      await user.click(await screen.findByRole('button', { name: `Actions for ${client.name}` }));
      await user.click(screen.getByRole('menuitem', { name: 'Copy client ID' }));
      expect(await navigator.clipboard.readText()).toBe(client.clientId);
    }
  });

  it('selects only the full client ID for manual copying when the clipboard is unavailable', async () => {
    fixture();
    const { user } = mountAt('/settings?section=security');
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(
      new Error('Permission denied'),
    );
    await user.click(await screen.findByRole('button', { name: `Actions for ${privateKey.name}` }));
    await user.click(screen.getByRole('menuitem', { name: 'Copy client ID' }));
    const field = await screen.findByRole<HTMLInputElement>('textbox', {
      name: `Client ID for ${privateKey.name}`,
    });
    expect(field).toHaveValue(privateKey.clientId);
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('readonly');
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, privateKey.clientId.length]);
    await user.tab();
    expect(field).not.toBeInTheDocument();
  });

  it('keeps an outline Add client beside the heading when empty', async () => {
    fixture([]);
    mountAt('/settings?section=security');
    const empty = await screen.findByText('No gateway clients yet.');
    expect(empty).toHaveClass('text-base', 'text-muted');
    const add = screen.getByRole('button', { name: 'Add client' });
    expect(add).toHaveClass('border', 'border-rule');
    expect(add).not.toHaveClass('bg-accent');
    expect(add.closest('section')).toBe(
      screen.getByRole('heading', { name: 'Gateway clients' }).closest('section'),
    );
    expect(empty).not.toContainElement(add);
  });

  it('shows only the secret method for a client that has never rotated', async () => {
    fixture([{ ...kong, secretRotatedAt: null }]);
    mountAt('/settings?section=security');
    const table = within(await screen.findByRole('table', { name: 'Gateway clients' }));
    expect(table.getByText(`${kong.clientId} · secret`)).toHaveClass('font-mono');
    expect(table.queryByText(/rotated/)).toBeNull();
  });

  it('adds with a secret, copies real credentials, clears on Done and never caches the secret', async () => {
    const { posts } = fixture([]);
    const { user, queryClient, router } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    expect(screen.getByRole('button', { name: 'Add provider' })).not.toHaveClass('bg-accent');
    expect(sheet.getByRole('radio', { name: /A secret/ })).toBeChecked();
    expect(sheet.getByRole('switch', { name: 'Enable now' })).toBeChecked();
    expect(sheet.getByRole('checkbox', { name: /Gateway exchange/ })).toBeChecked();
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: kong.name },
    });
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    const done = within(await screen.findByRole('dialog', { name: `${kong.name} is added` }));
    expect(done.getByLabelText('Client ID')).toHaveValue(kong.clientId);
    expect(done.getByLabelText('Client secret')).toHaveValue(secret);
    expect(done.getByLabelText('Client secret')).toHaveAttribute('readonly');
    expect(await done.findByLabelText('Token endpoint')).toHaveValue(tokenEndpoint);
    expect(done.getByText(/signs in with HTTP Basic/)).toBeVisible();
    await user.click(done.getByRole('button', { name: 'Copy client secret' }));
    expect(await navigator.clipboard.readText()).toBe(secret);
    expect(posts).toEqual([
      {
        name: kong.name,
        authMethod: 'client_secret_basic',
        allowedGrants: ['token_exchange'],
        enabled: true,
      },
    ]);
    expectNoCachedSecret(queryClient);
    await user.click(done.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByDisplayValue(secret)).toBeNull();
    expect(await screen.findByText(`${kong.clientId} · secret`)).toBeVisible();
    expectNoCachedSecret(queryClient);
    expect(JSON.stringify(localStorage)).not.toContain(secret);
    expect(router.state.location.href).not.toContain(secret);
    const reopened = await openAdd(user);
    expect(reopened.queryByLabelText('Client secret')).toBeNull();
    expect(reopened.getByRole('textbox', { name: 'Name' })).toHaveValue('');
  });

  it('discovers a private key before adding and shows credentials without a secret row', async () => {
    const { posts } = fixture([]);
    const { user, queryClient } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: privateKey.name },
    });
    await user.click(sheet.getByRole('radio', { name: 'A private key' }));
    fireEvent.change(sheet.getByLabelText('Keys URL'), { target: { value: privateKey.jwksUri } });
    expect(sheet.getByRole('button', { name: 'Add client' })).toBeDisabled();
    expect(await sheet.findByText('Public, reachable')).toBeVisible();
    expect(sheet.getByText(privateKey.jwksUri as string).closest('dd')).toHaveTextContent('pinned');
    expect(posts).toEqual([
      {
        name: 'Key discovery',
        authMethod: 'private_key_jwt',
        jwksUri: privateKey.jwksUri,
        allowedGrants: ['token_exchange'],
        enabled: false,
        dry_run: true,
      },
    ]);
    await user.click(sheet.getByRole('checkbox', { name: /Agent sign-in/ }));
    await user.click(sheet.getByRole('switch', { name: 'Enable now' }));
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    const done = within(await screen.findByRole('dialog', { name: `${privateKey.name} is added` }));
    expect(done.getByLabelText('Client ID')).toHaveValue(kong.clientId);
    expect(await done.findByLabelText('Token endpoint')).toHaveValue(tokenEndpoint);
    expect(done.queryByLabelText('Client secret')).toBeNull();
    expect(done.queryByText(/Copy it now/)).toBeNull();
    expect(posts.at(-1)).toEqual({
      name: privateKey.name,
      authMethod: 'private_key_jwt',
      jwksUri: privateKey.jwksUri,
      allowedGrants: ['token_exchange', 'jwt_bearer'],
      enabled: false,
    });
    await user.click(done.getByRole('button', { name: 'Done' }));
    expectNoCachedSecret(queryClient);
  });

  it.each(['Disable', 'Remove'] as const)(
    '%s confirms consequences, cancels safely, then calls the registration route',
    async (action) => {
      const { patches, deletes } = fixture();
      const { user } = mountAt('/settings?section=security');
      let dialog = await menu(user, action);
      if (action === 'Disable') {
        expect(dialog.getByText('Gateway client')).toBeVisible();
        expect(dialog.getByText(kong.clientId)).toBeVisible();
        expect(dialog.getByText(/lose access on their next request/)).toHaveTextContent(
          /won’t restore their tokens/,
        );
      } else {
        expect(dialog.getByText(/lose access on their next request/)).toHaveTextContent(
          /Adding it again won’t restore their tokens/,
        );
      }
      expect(patches).toEqual([]);
      expect(deletes).toEqual([]);
      await user.click(dialog.getByRole('button', { name: 'Cancel' }));
      dialog = await menu(user, action);
      await user.click(dialog.getByRole('button', { name: `${action} client` }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      if (action === 'Disable')
        expect(patches).toEqual([{ id: kong.id, body: { enabled: false } }]);
      else expect(deletes).toEqual([kong.id]);
    },
  );

  it('rotates only after confirmation, shows the new secret once and drops it on close', async () => {
    const { rotations } = fixture();
    const { user, queryClient, router } = mountAt('/settings?section=security');
    let dialog = await menu(user, 'Rotate secret');
    expect(dialog.getByText(/old secret stops working now/)).toHaveTextContent(
      'Tokens already issued last until they expire, at most an hour.',
    );
    expect(rotations).toEqual([]);
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(rotations).toEqual([]);
    dialog = await menu(user, 'Rotate secret');
    await user.click(dialog.getByRole('button', { name: 'Rotate secret' }));
    const done = within(
      await screen.findByRole('dialog', { name: `${kong.name} has a new secret` }),
    );
    expect(done.getByLabelText('Client secret')).toHaveValue(rotatedSecret);
    expect(await done.findByLabelText('Token endpoint')).toHaveValue(tokenEndpoint);
    expect(rotations).toEqual([kong.id]);
    expectNoCachedSecret(queryClient);
    void router.navigate({ to: '/settings', search: { section: 'members' } });
    await user.click(await screen.findByRole('button', { name: 'Stay here' }));
    expect(done.getByLabelText('Client secret')).toHaveValue(rotatedSecret);
    await user.click(done.getByRole('button', { name: 'Done' }));
    expect(screen.queryByDisplayValue(rotatedSecret)).toBeNull();
    expect(await screen.findByText(`${kong.clientId} · secret, rotated 2 Dec`)).toBeVisible();
    expectNoCachedSecret(queryClient);
    await menu(user, 'Rotate secret');
    expect(screen.queryByLabelText('Client secret')).toBeNull();
  });

  it('enables private-key clients and never offers secret rotation for them', async () => {
    const { patches } = fixture();
    const { user } = mountAt('/settings?section=security');
    await user.click(await screen.findByRole('button', { name: `Actions for ${privateKey.name}` }));
    expect(screen.queryByRole('menuitem', { name: 'Rotate secret' })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: 'Enable' }));
    await waitFor(() => expect(patches).toEqual([{ id: privateKey.id, body: { enabled: true } }]));
  });

  it.each([kong, privateKey])(
    'edits $name with immutable auth method and PATCH',
    async (client) => {
      const { patches, posts } = fixture();
      const { user } = mountAt('/settings?section=security');
      const sheet = await menu(user, 'Edit', client.name);
      expect(sheet.getByRole('button', { name: 'Save changes' })).toBeDisabled();
      for (const radio of sheet.getAllByRole('radio')) expect(radio).toBeDisabled();
      expect(sheet.getByText(/Changing what this client may use or its keys/)).toBeVisible();
      fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
        target: { value: 'Renamed gateway' },
      });
      if (client.authMethod === 'private_key_jwt') {
        fireEvent.change(sheet.getByLabelText('Keys URL'), {
          target: { value: 'https://gateway.test/new-keys' },
        });
        expect(sheet.getByRole('button', { name: 'Save changes' })).toBeDisabled();
        await sheet.findByText('Public, reachable');
      }
      await user.click(sheet.getByRole('checkbox', { name: /Agent sign-in/ }));
      await user.click(sheet.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(patches).toEqual([
        {
          id: client.id,
          body: {
            name: 'Renamed gateway',
            expected: {
              name: client.name,
              allowedGrants: client.allowedGrants,
              ...(client.authMethod === 'private_key_jwt' ? { jwksUri: client.jwksUri } : {}),
            },
            allowedGrants:
              client.authMethod === 'private_key_jwt'
                ? ['token_exchange']
                : ['token_exchange', 'jwt_bearer'],
            ...(client.authMethod === 'private_key_jwt'
              ? { jwksUri: 'https://gateway.test/new-keys' }
              : {}),
          },
        },
      ]);
      expect(posts.every((post) => post.dry_run)).toBe(true);
    },
  );

  it('rejects empty grants and retries discovery without accepting a stale keys URL', async () => {
    fixture([]);
    const slow = deferredResponse();
    let slowStarted = false;
    let fail = true;
    server.use(
      http.post('/v1/idp/clients', async ({ request }) => {
        const body = (await request.json()) as GatewayClientInput;
        if (body.jwksUri === 'https://slow.test/keys') {
          slowStarted = true;
          await slow.promise;
        } else if (fail)
          return HttpResponse.json(
            { error: { code: 'CONFIG', message: 'Keys are unreachable.' } },
            { status: 400 },
          );
        return HttpResponse.json({
          client: { ...privateKey, jwksUri: body.jwksUri },
          dryRun: true,
        });
      }),
    );
    const { user } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Gateway' },
    });
    await user.click(sheet.getByRole('checkbox', { name: /Gateway exchange/ }));
    expect(sheet.getByRole('button', { name: 'Add client' })).toBeDisabled();
    await user.click(sheet.getByRole('checkbox', { name: /Gateway exchange/ }));
    await user.click(sheet.getByRole('radio', { name: 'A private key' }));
    fireEvent.change(sheet.getByLabelText('Keys URL'), {
      target: { value: 'https://slow.test/keys' },
    });
    await waitFor(() => expect(slowStarted).toBe(true));
    fireEvent.change(sheet.getByLabelText('Keys URL'), { target: { value: privateKey.jwksUri } });
    expect(await sheet.findByRole('alert')).toHaveTextContent('Keys are unreachable.');
    expect(sheet.getByRole('button', { name: 'Add client' })).toBeDisabled();
    fail = false;
    await user.click(sheet.getByRole('button', { name: 'Try again' }));
    await sheet.findByText('Public, reachable');
    slow.resolve();
    expect(sheet.getByText(privateKey.jwksUri as string)).toBeVisible();
    expect(sheet.queryByText('https://slow.test/keys')).toBeNull();
  });

  it('retains a once-issued secret while token metadata is retried, without reissuing it', async () => {
    const { posts } = fixture([]);
    let failed = true;
    server.use(
      http.get('/.well-known/oauth-authorization-server', () =>
        failed
          ? HttpResponse.json({}, { status: 503 })
          : HttpResponse.json({ token_endpoint: tokenEndpoint }),
      ),
    );
    const { user, queryClient } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: kong.name },
    });
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    const done = within(await screen.findByRole('dialog', { name: `${kong.name} is added` }));
    expect(await done.findByRole('alert')).toHaveTextContent('Could not load the token endpoint.');
    expect(done.getByLabelText('Client secret')).toHaveValue(secret);
    failed = false;
    await user.click(done.getByRole('button', { name: 'Try again' }));
    expect(await done.findByLabelText('Token endpoint')).toHaveValue(tokenEndpoint);
    expect(posts).toHaveLength(1);
    // Escape, the backdrop and the close button all ask before the secret goes.
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Stay here' }));
    expect(done.getByLabelText('Client secret')).toHaveValue(secret);
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Leave without keeping it' }));
    expect(screen.queryByDisplayValue(secret)).toBeNull();
    expectNoCachedSecret(queryClient);
  });

  it('keeps failed issuance in the form and lets the owner retry without losing input', async () => {
    fixture([]);
    let failed = true;
    server.use(
      http.post('/v1/idp/clients', () =>
        failed
          ? HttpResponse.json(
              { error: { code: 'CONFIG', message: 'Client registration is unavailable.' } },
              { status: 503 },
            )
          : HttpResponse.json({ client: kong, clientSecret: secret }),
      ),
    );
    const { user, queryClient } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: kong.name },
    });
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    expect(await sheet.findByRole('alert')).toHaveTextContent(
      'Client registration is unavailable.',
    );
    expect(sheet.getByRole('textbox', { name: 'Name' })).toHaveValue(kong.name);
    expectNoCachedSecret(queryClient);
    failed = false;
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    const done = within(await screen.findByRole('dialog', { name: `${kong.name} is added` }));
    await user.click(done.getByRole('button', { name: 'Close dialog' }));
    await user.click(await screen.findByRole('button', { name: 'Leave without keeping it' }));
    expect(screen.queryByDisplayValue(secret)).toBeNull();
    expectNoCachedSecret(queryClient);
  });

  it('stays open until the client is issued, so its secret is never lost', async () => {
    fixture([]);
    const slow = deferredResponse();
    let started = false;
    server.use(
      http.post('/v1/idp/clients', async () => {
        started = true;
        await slow.promise;
        return HttpResponse.json({ client: kong, clientSecret: secret });
      }),
    );
    const { user, queryClient } = mountAt('/settings?section=security');
    const sheet = await openAdd(user);
    fireEvent.change(sheet.getByRole('textbox', { name: 'Name' }), {
      target: { value: kong.name },
    });
    await user.click(sheet.getByRole('button', { name: 'Add client' }));
    await waitFor(() => expect(started).toBe(true));
    expect(sheet.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.click(sheet.getByRole('button', { name: 'Close dialog' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Add a gateway client' })).toBeVisible();
    slow.resolve();
    const done = within(await screen.findByRole('dialog', { name: `${kong.name} is added` }));
    expect(done.getByLabelText('Client secret')).toHaveValue(secret);
    await user.click(done.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expectNoCachedSecret(queryClient);
  });

  it('shows unavailable counts instead of inventing zero after a read failure', async () => {
    fixture([kong]);
    server.use(
      http.get('/v1/agent-connections', () =>
        HttpResponse.json(
          { error: { code: 'CONFIG', message: 'Read unavailable.' } },
          { status: 503 },
        ),
      ),
    );
    mountAt('/settings?section=security');
    const table = within(await screen.findByRole('table', { name: 'Gateway clients' }));
    expect(await table.findByTitle('Agent counts unavailable')).toHaveTextContent('…');
    expect(table.queryByText('0')).toBeNull();
    expect(table.getByText(`${kong.clientId} · secret, rotated 28 Nov`)).toBeVisible();
  });

  it('shows accurate authentication instructions when rotating a CLI-created secret-post client', async () => {
    fixture([{ ...kong, authMethod: 'client_secret_post' }]);
    const { user } = mountAt('/settings?section=security');
    const confirm = await menu(user, 'Rotate secret');
    await user.click(confirm.getByRole('button', { name: 'Rotate secret' }));
    const done = within(
      await screen.findByRole('dialog', { name: `${kong.name} has a new secret` }),
    );
    expect(done.getByText(/client ID and secret in the request body/)).toBeVisible();
    expect(done.queryByText(/HTTP Basic/)).toBeNull();
    expect(done.getByLabelText('Client secret')).toHaveValue(rotatedSecret);
  });
});
