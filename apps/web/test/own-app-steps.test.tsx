import { readFileSync } from 'node:fs';
import { renderSetup, ConnectorSetup as SetupSchema } from '@ocmgr/core';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';
import { setupFixture } from './source-fixtures.js';

function guide(kind: string, instanceApp = false) {
  const sheets = kind === 'piece:google-sheets';
  const mapping = parse(
    readFileSync(
      new URL(
        sheets
          ? '../../../packages/connectors/catalogue/sinks/google-sheets.yaml'
          : `../../../packages/connectors/catalogue/pieces/${kind.replace('piece:', '')}.yaml`,
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const setup = renderSetup(
    SetupSchema.parse(sheets ? mapping.sink.setup : mapping.piece.setup),
    'https://cell.test',
    kind,
    { instanceApp },
  );
  if (instanceApp && setup.ownApp?.customerApp) {
    expect(setup.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
      false,
    );
    expect(setup.ownApp.inputs?.map((input) => input.name)).toEqual(
      expect.arrayContaining(['clientId', 'clientSecret']),
    );
  }
  const result = { ...setupFixture(kind), ...setup };
  server.use(http.get('/v1/connectors/:kind', () => HttpResponse.json(result)));
}

it('places Google keys in step four, copies the encoded URI, and saves before connecting', async () => {
  guide('piece:google-sheets');
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user, queryClient } = mountAt('/settings/destinations/connect/piece:google-sheets');
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const step = await screen.findByRole('region', { name: '4. Paste the client keys and connect' });
  expect(within(step).getByLabelText('OAuth client ID')).toBeRequired();
  expect(within(step).getByLabelText('OAuth client secret')).toBeRequired();
  expect(screen.getByText(/7 days because Google expires/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Copy Authorized redirect URIs' }));
  expect(copy).toHaveBeenCalledWith('https://cell.test/connect/piece%3Agoogle-sheets/callback');
  const copyButton = screen.getByRole('button', { name: 'Copy Authorized redirect URIs' });
  expect(within(copyButton).getByText('✓')).toBeVisible();
  await waitFor(() => expect(within(copyButton).queryByText('✓')).toBeNull(), { timeout: 3000 });
  expect(screen.getByText('Leave empty')).toBeVisible();
  await user.type(within(step).getByLabelText('OAuth client ID'), 'own-client');
  await user.type(within(step).getByLabelText('OAuth client secret'), 'own-secret');
  await user.click(within(step).getByRole('button', { name: 'Save and connect with Google' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({ credentials: { clientId: 'own-client', clientSecret: 'own-secret' } });
  expect(within(step).getByLabelText('OAuth client secret')).toHaveValue('');
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ),
  ).not.toContain('own-secret');
  expect(screen.getByText('ocmgr connection setup piece:google-sheets --json')).toBeVisible();
});

it('leads with the hosted app and connects without client keys while its own-app guide is collapsed', async () => {
  guide('piece:google-sheets', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/settings/destinations/connect/piece:google-sheets');
  const button = await screen.findByRole('button', { name: 'Connect with Google' });
  expect(screen.queryByLabelText('OAuth client ID')).toBeNull();
  expect(screen.getByText('No Google Cloud project needed.')).toBeVisible();
  expect(screen.getByRole('button', { name: /Use your own Google app/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await user.click(button);
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({ credentials: {} });
});

it.each([
  [
    'piece:google-sheets',
    'Google',
    '/settings/destinations/connect/piece:google-sheets',
    'Authorized redirect URIs',
  ],
  ['piece:typeform', 'Typeform', '/sources/connect/piece:typeform', 'Redirect URI'],
  ['piece:hubspot', 'HubSpot', '/sources/connect/piece:hubspot', null],
])(
  'opens %s disclosure inputs with the cell callback and enforces both keys',
  async (kind, vendor, path, redirectLabel) => {
    guide(kind, true);
    vi.spyOn(window, 'open').mockReturnValue(null);
    const { user } = mountAt(path);
    await user.click(
      await screen.findByRole('button', { name: new RegExp(`Use your own ${vendor} app`) }),
    );
    if (redirectLabel)
      expect(screen.getByLabelText(redirectLabel)).toHaveValue(
        `https://cell.test/connect/${encodeURIComponent(kind)}/callback`,
      );
    await user.type(screen.getByLabelText('OAuth client ID'), 'own-client');
    expect(screen.getByLabelText('OAuth client secret')).toBeRequired();
    await user.click(screen.getByRole('button', { name: `Save and connect with ${vendor}` }));
    expect(recorded.some((row) => row.method === 'POST' && row.path === '/v1/connections')).toBe(
      false,
    );
    await user.type(screen.getByLabelText('OAuth client secret'), 'own-secret');
    await user.click(screen.getByRole('button', { name: `Save and connect with ${vendor}` }));
    await waitFor(() =>
      expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
        true,
      ),
    );
    expect(
      recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
    ).toMatchObject({
      config: { app: 'customer' },
      credentials: { clientId: 'own-client', clientSecret: 'own-secret' },
    });
    expect(screen.getByLabelText('OAuth client secret')).toHaveValue('');
  },
);

it('keeps HubSpot webhook preparation unavailable until authorization succeeds', async () => {
  guide('piece:hubspot');
  vi.spyOn(window, 'open').mockReturnValue(null);
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        config: {},
        credentials: ['accessToken'],
        status: 'active',
        name: 'HubSpot',
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/piece:hubspot');
  const webhook = await screen.findByRole('region', {
    name: '4. Add the webhook for live updates',
  });
  const webhookJson = JSON.parse(
    (within(webhook).getByLabelText('Webhook configuration') as HTMLTextAreaElement).value,
  );
  expect(webhookJson.config.subscriptions.legacyCrmObjects).toContainEqual({
    subscriptionType: 'contact.associationChange',
    active: true,
  });
  expect(within(webhook).getByLabelText('Target URL')).toBeDisabled();
  expect(within(webhook).queryByRole('button', { name: 'Copy Target URL' })).toBeNull();
  expect(within(webhook).getByText(/Shown after you connect/)).toBeVisible();
  expect(within(webhook).queryByRole('button', { name: 'Webhook URL' })).toBeNull();
  const authBox = screen.getByLabelText('Auth configuration') as HTMLTextAreaElement;
  expect(JSON.parse(authBox.value).auth).toMatchObject({
    redirectUrls: ['https://cell.test/connect/piece%3Ahubspot/callback'],
    requiredScopes: ['crm.objects.contacts.read', 'crm.objects.companies.read'],
    optionalScopes: [
      'crm.objects.contacts.write',
      'crm.schemas.contacts.write',
      'crm.objects.companies.write',
      'crm.schemas.companies.write',
    ],
  });
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  await user.click(screen.getByRole('button', { name: 'Copy Auth configuration' }));
  expect(copy).toHaveBeenCalledWith(authBox.value);
  expect(screen.getByRole('region', { name: '3. Upload, then copy the keys' })).toContainElement(
    screen.getByLabelText('OAuth client ID'),
  );
  await user.type(screen.getByLabelText('OAuth client ID'), 'own-client');
  await user.type(screen.getByLabelText('OAuth client secret'), 'own-secret');
  await user.click(screen.getByRole('button', { name: 'Save and connect with HubSpot' }));
  expect(await within(webhook).findByRole('button', { name: 'Webhook URL' })).toBeEnabled();
  expect(recorded.some((row) => row.path.endsWith('/webhook'))).toBe(false);
});

it('keeps the instance button independent of an unfinished own-app form', async () => {
  guide('piece:google-sheets', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        config: { app: 'instance' },
        credentials: ['instance_grant'],
        status: 'active',
        name: 'Google Sheets',
      }),
    ),
  );
  const { user } = mountAt('/settings/destinations/connect/piece:google-sheets');
  await user.click(await screen.findByRole('button', { name: /Use your own Google app/ }));
  await user.type(screen.getByLabelText('OAuth client ID'), 'unfinished-own-client');
  const connect = screen.getByRole('button', { name: 'Connect with Google' });
  expect(connect).toHaveAttribute('formnovalidate');
  // jsdom ignores a submit button's formNoValidate. Dispatch the browser's
  // submit event to exercise this path without validating the other app's keys.
  const form = connect.closest('form');
  if (!form) throw new Error('Expected setup form');
  fireEvent(
    form,
    new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: connect }),
  );
  await waitFor(() => expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled());
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({ credentials: {} });
  expect(screen.getByLabelText('OAuth client ID')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save and connect with Google' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(recorded.find((row) => row.method === 'PATCH')?.body).not.toHaveProperty('credentials');
});

it('shows Calendly instance facts without an own-app disclosure or token field', async () => {
  guide('piece:calendly', true);
  mountAt('/sources/connect/piece:calendly');
  expect(await screen.findByRole('button', { name: 'Connect with Calendly' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /Use your own/ })).toBeNull();
  expect(screen.queryByLabelText('Calendly personal access token')).toBeNull();
  expect(screen.getByText('A signed webhook subscription')).toBeVisible();
});

it('saves and verifies the Calendly token without starting OAuth', async () => {
  guide('piece:calendly');
  const { user } = mountAt('/sources/connect/piece:calendly');
  const token = await screen.findByLabelText('Calendly personal access token');
  await user.type(token, 'fixture-personal-token');
  await user.click(screen.getByRole('button', { name: 'Save and verify token' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/verify') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
    false,
  );
  expect(
    recorded.find((row) => row.path === '/v1/connections' && row.method === 'POST')?.body,
  ).toMatchObject({ credentials: { apiKey: 'fixture-personal-token' } });
});

it('keeps the organization input on the GitHub instance path and saves the selected app', async () => {
  const { setup } = await import('../../../packages/connectors/github/src/index.js');
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        ...setupFixture('github'),
        ...renderSetup(setup, 'https://cell.test', 'github', { instanceApp: true }),
      }),
    ),
  );
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/sources/connect/github');
  await user.type(await screen.findByLabelText(/^GitHub organisation/), 'fixture-org');
  await user.click(screen.getByRole('button', { name: 'Connect with GitHub' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(
    recorded.find((row) => row.path === '/v1/connections' && row.method === 'POST')?.body,
  ).toMatchObject({ config: { org: 'fixture-org', app: 'instance' }, credentials: {} });
});

it('supports a customer Discord bot beside an instance bot without opening OAuth', async () => {
  const { discordSetup } = await import('../../../packages/connectors/discord/src/index.js');
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        ...setupFixture('discord'),
        ...renderSetup(discordSetup, 'https://cell.test', 'discord', { instanceApp: true }),
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/discord');
  await screen.findByRole('button', { name: 'Connect with Discord' });
  expect(screen.queryByLabelText('Bot token')).toBeNull();
  expect(screen.queryByLabelText('Server ID')).toBeNull();
  await user.click(await screen.findByRole('button', { name: /Use your own Discord app/ }));
  const token = screen.getByLabelText('Bot token');
  expect(token).toBeRequired();
  await user.type(token, 'fixture-bot');
  await user.type(screen.getByLabelText('Server ID'), '123456789012345678');
  await user.click(screen.getByRole('button', { name: 'Save and verify bot' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/verify') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
    false,
  );
  expect(
    recorded.find((row) => row.path === '/v1/connections' && row.method === 'POST')?.body,
  ).toMatchObject({
    config: { app: 'customer', guildId: '123456789012345678' },
    credentials: { token: 'fixture-bot' },
  });
});

it('submits the selected customer app when pressing Enter inside its credentials', async () => {
  guide('piece:google-sheets', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/settings/destinations/connect/piece:google-sheets');
  await user.click(await screen.findByRole('button', { name: /Use your own Google app/ }));
  await user.type(screen.getByLabelText('OAuth client ID'), 'my-client');
  await user.type(screen.getByLabelText('OAuth client secret'), 'my-secret{Enter}');
  await waitFor(() => expect(recorded.some((row) => row.path.endsWith('/connect'))).toBe(true));
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { app: 'customer' },
    credentials: { clientId: 'my-client', clientSecret: 'my-secret' },
  });
});

it('keeps a GitHub personal token out of the instance connection and waits for the grant', async () => {
  const { setup } = await import('../../../packages/connectors/github/src/index.js');
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        ...setupFixture('github'),
        ...renderSetup(setup, 'https://cell.test', 'github', { instanceApp: true }),
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ config: { app: 'instance' }, credentials: [], status: 'active' }),
    ),
  );
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/sources/connect/github');
  await user.type(await screen.findByLabelText(/^GitHub organisation/), 'fixture-org');
  await user.click(screen.getByRole('button', { name: /Use your own GitHub app/ }));
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  await user.type(screen.getByLabelText(/^Personal access token/), 'private-pat');
  await user.click(screen.getByRole('button', { name: 'Connect with GitHub' }));
  await waitFor(() => expect(recorded.some((row) => row.path.endsWith('/connect'))).toBe(true));
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { app: 'instance', org: 'fixture-org' },
  });
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toHaveProperty('credentials', {});
  expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
});

it('allows hosted Typeform consent before choosing a form even with advanced settings open', async () => {
  guide('piece:typeform', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/sources/connect/piece:typeform');
  await user.click(await screen.findByRole('button', { name: 'Advanced settings' }));
  await user.click(screen.getByRole('button', { name: 'Connect with Typeform' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { app: 'instance' },
    credentials: {},
  });
});
