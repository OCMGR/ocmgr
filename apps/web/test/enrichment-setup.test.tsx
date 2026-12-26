import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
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

it('saves what somebody types into the MCP settings, without JSON quoting', async () => {
  const { user } = enrichment();
  await user.selectOptions(await screen.findByLabelText('Provider'), 'MCP server');
  await user.type(screen.getByLabelText(/Provider API key/), 'synthetic-key');
  await user.type(screen.getByLabelText('MCP server URL'), 'https://enrich.example/mcp');
  await user.type(screen.getByLabelText('MCP tool name'), 'lookup');
  await user.type(screen.getByLabelText(/Tool argument/), 'email');
  await user.type(screen.getByLabelText('Reviewed mapping name'), 'example');
  await user.type(screen.getByLabelText(/Lookup keys/), 'email, domain');
  await user.type(screen.getByLabelText(/Cost rank/), '5');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(created()).toMatchObject({
      config: {
        provider: 'mcp',
        url: 'https://enrich.example/mcp',
        tool: 'lookup',
        argument: 'email',
        mapping: 'example',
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
