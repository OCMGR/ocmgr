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
          : '../../../packages/connectors/catalogue/pieces/hubspot.yaml',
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
  await user.click(screen.getByRole('button', { name: 'Copy Redirect URI' }));
  expect(copy).toHaveBeenCalledWith('https://cell.test/connect/piece%3Agoogle-sheets/callback');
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

it('opens the hosted own-app guide with the cell callback and enforces both keys', async () => {
  guide('piece:google-sheets', true);
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/settings/destinations/connect/piece:google-sheets');
  await user.click(await screen.findByRole('button', { name: /Use your own Google app/ }));
  expect(screen.getByLabelText('Redirect URI')).toHaveValue(
    'https://cell.test/connect/piece%3Agoogle-sheets/callback',
  );
  await user.type(screen.getByLabelText('OAuth client ID'), 'own-client');
  expect(screen.getByLabelText('OAuth client secret')).toBeRequired();
  await user.click(screen.getByRole('button', { name: 'Save and connect with Google' }));
  expect(recorded.some((row) => row.method === 'POST' && row.path === '/v1/connections')).toBe(
    false,
  );
  await user.type(screen.getByLabelText('OAuth client secret'), 'own-secret');
  await user.click(screen.getByRole('button', { name: 'Save and connect with Google' }));
  await waitFor(() =>
    expect(recorded.some((row) => row.path.endsWith('/connect') && row.method === 'POST')).toBe(
      true,
    ),
  );
  expect(
    recorded.find((row) => row.method === 'POST' && row.path === '/v1/connections')?.body,
  ).toMatchObject({ credentials: { clientId: 'own-client', clientSecret: 'own-secret' } });
});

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
    name: '5. Add the webhook for live updates',
  });
  expect(within(webhook).getByText('contact.associationChange')).toBeVisible();
  expect(within(webhook).getByText(/Shown after you connect/)).toBeVisible();
  expect(within(webhook).queryByRole('button', { name: 'Webhook URL' })).toBeNull();
  expect(screen.getByLabelText('Required')).toHaveValue(
    'crm.objects.contacts.read crm.objects.companies.read',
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
