import { ENRICHMENT_MOVED_MESSAGES } from '@ocmgr/core';
import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { recorded, server } from './server.js';
import { setupFixture } from './source-fixtures.js';

const input = (name: string, kind: string, label: string, options?: string[]) => ({
  name,
  kind,
  label,
  required: name === 'provider',
  ...(options ? { options } : {}),
});

function enrichment() {
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        ...setupFixture('enrichment'),
        inputs: [
          input('provider', 'string', 'Provider', ['pdl', 'apollo', 'mcp']),
          input('apiKey', 'secret', 'Provider API key or MCP bearer token'),
          input('clientId', 'secret', 'Customer OAuth client ID'),
          input('clientSecret', 'secret', 'Client secret (if confidential)'),
          input('url', 'url', 'MCP server URL'),
          input('tool', 'string', 'MCP tool name'),
          input('argument', 'string', 'Tool argument that takes the lookup value'),
          input('mapping', 'string', 'Reviewed mapping name'),
          input('keyKinds', 'json', 'Lookup keys the tool accepts'),
          input('costRank', 'json', 'Cost rank (the lowest runs first)'),
          input('auth', 'string', 'MCP authentication', ['secret', 'oauth2', 'cimd', 'none']),
        ],
      }),
    ),
  );
  return mountAt('/sources/connect/enrichment');
}
const created = () =>
  recorded.find((request) => request.method === 'POST' && request.path === '/v1/connections')?.body;

it('asks for MCP settings only when the provider is an MCP server', async () => {
  const { user } = enrichment();
  const provider = await screen.findByLabelText('Provider');
  await user.selectOptions(provider, 'People Data Labs');
  expect(screen.queryByLabelText('MCP server URL')).toBeNull();
  await user.selectOptions(provider, 'MCP server');
  expect(screen.getByLabelText('MCP server URL')).toBeRequired();
});

afterEach(() => vi.restoreAllMocks());

async function fillMcp() {
  const { user, queryClient } = enrichment();
  queryClient.setQueryDefaults(['connection-authorization'], { gcTime: 60000 });
  await user.selectOptions(await screen.findByLabelText('Provider'), 'MCP server');

  await user.type(screen.getByLabelText('MCP server URL'), 'https://enrich.example/mcp');
  await user.type(screen.getByLabelText('MCP tool name'), 'lookup');
  await user.type(screen.getByLabelText(/Tool argument/), 'email');
  await user.type(screen.getByLabelText('Reviewed mapping name'), 'mcp-example');
  await user.type(screen.getByLabelText(/Lookup keys/), 'email, domain');
  await user.type(screen.getByLabelText(/Cost rank/), '5');
  return user;
}

it('saves what somebody types into the MCP settings, without JSON quoting', async () => {
  const user = await fillMcp();
  await user.type(screen.getByLabelText(/Provider API key/), 'synthetic-key');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(created()).toMatchObject({
      config: {
        provider: 'mcp',
        url: 'https://enrich.example/mcp',
        tool: 'lookup',
        argument: 'email',
        mapping: 'mcp-example',
        keyKinds: ['email', 'domain'],
        costRank: 5,
      },
    }),
  );
});

it('names the setting it could not read', async () => {
  const { user } = enrichment();
  await user.selectOptions(await screen.findByLabelText('Provider'), 'MCP server');
  await user.type(screen.getByLabelText('MCP server URL'), 'https://enrich.example/mcp');
  for (const label of ['MCP tool name', /Tool argument/, 'Reviewed mapping name', /Lookup keys/])
    await user.type(screen.getByLabelText(label), 'email');
  await user.type(screen.getByLabelText(/Cost rank/), 'cheap');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByText(/Invalid JSON in “Cost rank/)).toBeVisible();
});

it.each(['oauth2', 'cimd'])(
  'waits for MCP authorization with %s before verifying',
  async (auth) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    server.use(
      http.post('/v1/connections/:id/connect', () =>
        HttpResponse.json({
          human_url: '/connect/enrichment/start?connection=created-source',
          what_to_say: 'Approve access.',
        }),
      ),
      http.get('/v1/connections/:id', () =>
        HttpResponse.json({ status: 'active', credentials: ['mcp_tokens'], config: {} }),
      ),
    );
    const user = await fillMcp();
    await user.selectOptions(screen.getByLabelText(/MCP authentication/), auth);
    if (auth === 'oauth2') await user.type(screen.getByLabelText(/Customer OAuth/), 'client');
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText('Authorization is on file. Verify to check access.');
    expect(created()).toMatchObject({ config: { provider: 'mcp', auth } });
    expect(open).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(recorded.some((r) => r.path.endsWith('/verify'))).toBe(true));
    await screen.findByText('142 users on the first page');
    await user.selectOptions(
      screen.getByLabelText(/MCP authentication/),
      auth === 'cimd' ? 'oauth2' : 'cimd',
    );
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
  },
);

it('drops even defaulted MCP settings when switching to Apollo', async () => {
  const user = await fillMcp();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  const config = {
    ...(created() as { config: object }).config,
    auth: 'secret',
    connector: 'enrichment',
  };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ config })));
  await user.selectOptions(screen.getByLabelText('Provider'), 'Apollo');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      config: { provider: 'apollo' },
      expectedConfig: config,
      replace: true,
    }),
  );
});

it('says which credential to enter again when the server address changes', async () => {
  const user = await fillMcp();
  await user.type(screen.getByLabelText(/Provider API key/), 'synthetic-key');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  server.use(
    http.get('/v1/connections/:id', () => HttpResponse.json({ config: {} })),
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        { error: { code: 'USAGE', message: ENRICHMENT_MOVED_MESSAGES.apiKey } },
        { status: 400 },
      ),
    ),
  );
  await user.type(screen.getByLabelText('MCP server URL'), '/new');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByText(/The stored API key or token was given for/)).toBeVisible();
  expect(screen.getByText('Enter the one for the new address.')).toBeVisible();
});

it.each(['mode', 'provider', 'URL', 'client'])(
  'does not reuse MCP approval after editing the %s',
  async (edit) => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    let starts = 0;
    let polling = false;
    const poll = deferredResponse();
    server.use(
      http.post('/v1/connections/:id/connect', () => {
        starts++;
        return HttpResponse.json({
          human_url: '/connect/enrichment/start?connection=created-source',
          what_to_say: 'Approve access.',
        });
      }),
      http.get('/v1/connections/:id', async () => {
        if (starts > 1) {
          polling = true;
          await poll.promise;
          return HttpResponse.json({ status: 'active', credentials: [], config: {} });
        }
        return HttpResponse.json({ status: 'active', credentials: ['mcp_tokens'], config: {} });
      }),
    );
    const user = await fillMcp();
    await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'oauth2');
    await user.type(screen.getByLabelText(/Customer OAuth/), 'client');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText('Authorization is on file. Verify to check access.');
    if (edit === 'URL') await user.type(screen.getByLabelText('MCP server URL'), '/new');
    if (edit === 'client') await user.type(screen.getByLabelText(/Customer OAuth/), 'replacement');
    if (edit === 'mode')
      await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'cimd');
    if (edit === 'provider') {
      await user.selectOptions(screen.getByLabelText('Provider'), 'Apollo');
      await user.selectOptions(screen.getByLabelText('Provider'), 'MCP server');
    }
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    try {
      await waitFor(() => expect(polling).toBe(true));
      expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
    } finally {
      poll.resolve();
    }
  },
);

it('only marks secrets the server still has as stored', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  const user = await fillMcp();
  const key = screen.getByLabelText(/Provider API key/);
  const secret = screen.getByLabelText(/Client secret/);
  await user.type(key, 'synthetic-key');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(key).toHaveAttribute('placeholder', 'Stored in the vault');
  expect(secret).not.toHaveAttribute('placeholder', 'Stored in the vault');
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ config: {}, credentials: ['apiKey'] }),
    ),
    http.patch('/v1/connections/:id', () => HttpResponse.json({ credentials: [] })),
  );
  await user.type(screen.getByLabelText('MCP server URL'), '/new');
  await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'cimd');
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(key).not.toHaveAttribute('placeholder', 'Stored in the vault'));
});

it('retries a refused address change with the newly entered OAuth client ID and secret', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  const patches: unknown[] = [];
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ config: {}, credentials: ['clientId', 'clientSecret'] }),
    ),
    http.patch('/v1/connections/:id', async ({ request }) => {
      patches.push(await request.json());
      return patches.length === 1
        ? HttpResponse.json(
            { error: { code: 'USAGE', message: ENRICHMENT_MOVED_MESSAGES.clientSecret } },
            { status: 400 },
          )
        : HttpResponse.json({ credentials: ['clientId', 'clientSecret'] });
    }),
  );
  const user = await fillMcp();
  await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'oauth2');
  const client = screen.getByLabelText(/Customer OAuth/);
  const secret = screen.getByLabelText(/Client secret/);
  await user.type(client, 'first-client');
  await user.type(secret, 'first-secret');
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText(/Waiting for authorization/);
  await user.type(screen.getByLabelText('MCP server URL'), '/new');
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  expect(await screen.findByText(/The stored OAuth client secret was given for/)).toBeVisible();
  await user.type(client, 'second-client');
  await user.type(secret, 'second-secret');
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText(/Waiting for authorization/);
  expect(patches[0]).not.toHaveProperty('credentials');
  expect(patches[1]).toMatchObject({
    config: { url: 'https://enrich.example/mcp/new' },
    credentials: { clientId: 'second-client', clientSecret: 'second-secret' },
  });
});

it('requires a customer client ID before starting OAuth, including after saving another mode', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  const user = await fillMcp();
  await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'cimd');
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText(/Waiting for authorization/);
  await user.selectOptions(screen.getByLabelText(/MCP authentication/), 'oauth2');
  expect(screen.getByLabelText(/Customer OAuth/)).toBeRequired();
  expect(screen.getByLabelText(/Client secret/)).not.toBeRequired();
});
