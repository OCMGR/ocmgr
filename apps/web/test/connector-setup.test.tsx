import {
  accountLookupFailure,
  FLARUM_SETUP_MESSAGES as guidance,
  verificationFailure,
} from '@ocmgr/core';
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectorSetup } from '../src/api/sources.js';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';
import { SOURCE_FIXTURES, setupFixture } from './source-fixtures.js';

afterEach(() => vi.restoreAllMocks());
const input = (name: string, kind: 'string' | 'secret', required = false) => ({
  name,
  label: name,
  kind,
  required,
});
function setup(kind: string, inputs: ConnectorSetup['inputs'], rest: Partial<ConnectorSetup> = {}) {
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({ ...setupFixture(kind), inputs, ...rest }),
    ),
  );
}

it('keeps Discourse optional webhook and import controls in advanced settings', async () => {
  setup('discourse', [
    input('baseUrl', 'string', true),
    input('apiKey', 'secret', true),
    input('apiUsername', 'secret', true),
    input('enabled', 'string'),
    input('webhookSecret', 'secret'),
    input('categories', 'string'),
    input('idp', 'string'),
  ]);
  const { user } = mountAt('/sources/connect/discourse');
  expect(await screen.findByLabelText('baseUrl')).toBeVisible();
  expect(screen.getByLabelText(/^enabled/)).toBeVisible();
  expect(screen.queryByLabelText(/^webhookSecret/)).toBeNull();
  expect(screen.queryByLabelText(/^categories/)).toBeNull();
  expect(screen.getByRole('link', { name: /setup guide/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/sources/discourse#connect-discourse',
  );
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  expect(screen.getByLabelText(/^webhookSecret/)).toBeVisible();
  expect(screen.getByLabelText(/^categories/)).toBeVisible();
  expect(screen.getByLabelText(/^idp/)).toBeVisible();
});

it('starts Flarum with an account token and discovers the user and version', async () => {
  setup('flarum', [
    input('baseUrl', 'string', true),
    input('token', 'secret', true),
    input('version', 'string'),
    input('userId', 'string'),
    { ...input('authMode', 'string'), options: ['api-key', 'access-token'] },
    input('pageSize', 'string'),
  ]);
  const { user } = mountAt('/sources/connect/flarum');
  await user.type(await screen.findByLabelText('baseUrl'), 'https://forum.example');
  await user.type(screen.getByLabelText('token'), 'flarum-test-token');
  expect(screen.getByLabelText(/^authMode/)).toHaveValue('access-token');
  expect(screen.getByRole('option', { name: 'Operator-provisioned API key' })).toBeInTheDocument();
  expect(screen.queryByLabelText(/^version/)).toBeNull();
  expect(screen.queryByLabelText(/^userId/)).toBeNull();
  expect(screen.queryByLabelText(/^pageSize/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { baseUrl: 'https://forum.example', authMode: 'access-token' },
    credentials: { token: 'flarum-test-token' },
  });
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  expect(screen.getByLabelText(/^version/)).toBeVisible();
  expect(screen.getByLabelText(/^userId/)).toBeVisible();
});

it('opens and focuses the hidden version field, then clears the notice on retry', async () => {
  setup('flarum', [
    input('token', 'secret', true),
    { ...input('version', 'string'), options: ['1.8', '2.x'] },
  ]);
  server.use(
    http.post(
      '/v1/connections',
      () =>
        HttpResponse.json(
          { error: { code: 'USAGE', message: guidance.hidden, hint: 'private-token' } },
          { status: 400 },
        ),
      { once: true },
    ),
  );
  const { user } = mountAt('/sources/connect/flarum');
  await user.type(await screen.findByLabelText('token'), 'private-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  const alert = await screen.findByRole('alert');
  expect(within(alert).getByText('This forum hides its version')).toBeVisible();
  expect(screen.getByText('Connection not saved')).toBeVisible();
  expect(screen.queryByLabelText(/^version/)).toBeNull();
  await user.click(within(alert).getByRole('button', { name: 'Choose version' }));
  const version = screen.getByLabelText(/^version/);
  await waitFor(() => expect(version).toHaveFocus());
  await user.selectOptions(version, '2.x');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    recorded.filter((r) => r.method === 'POST' && r.path === '/v1/connections').at(-1)?.body,
  ).toMatchObject({ config: { version: '2.x' } });
  expect(document.body).not.toHaveTextContent('private-token');
});

it.each([
  [guidance.unsupported, 'unsupported Flarum version'],
  [guidance.hidden, 'hides its version'],
  [guidance.unauthorized, 'HTTP 401'],
  [`${guidance.unsupported} private-token`, 'Could not save the source'],
] as const)('shows only recognised Flarum setup guidance (%#)', async (message, expected) => {
  setup('flarum', [input('token', 'secret', true)]);
  server.use(
    http.post('/v1/connections', () =>
      HttpResponse.json(
        {
          error: {
            code: 'USAGE',
            message,
            hint: 'private-token',
            details: { value: 'private-token' },
          },
        },
        { status: 400 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/connect/flarum');
  await user.type(await screen.findByLabelText('token'), 'private-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(expected);
  expect(document.body).not.toHaveTextContent('private-token');
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

it.each([
  [200, guidance.users, 'permission to search users'],
  [200, 'provider echoed private-token', 'could not verify Flarum access'],
  [400, 'provider echoed private-token', 'could not verify Flarum access'],
] as const)(
  'keeps Flarum verification diagnostics out of the screen and cache (%#)',
  async (status, message, expected) => {
    setup('flarum', [input('token', 'secret', true)]);
    server.use(
      http.post('/v1/connections/:id/verify', () =>
        HttpResponse.json(
          status === 200
            ? { ok: false, message, details: { diagnostic: 'private-token' } }
            : { error: { code: 'USAGE', message, hint: 'private-token' } },
          { status },
        ),
      ),
    );
    const { user, queryClient } = mountAt('/sources/connect/flarum');
    await user.type(await screen.findByLabelText('token'), 'private-token');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(document.body).toHaveTextContent(expected));
    expect(document.body).not.toHaveTextContent('private-token');
    for (const { state } of queryClient.getMutationCache().getAll()) {
      expect(JSON.stringify(state)).not.toContain('private-token');
      expect(String(state.error)).not.toContain('private-token');
    }
  },
);

it('shows the Flarum failure once and clears it when a replacement token works', async () => {
  setup('flarum', [input('token', 'secret', true)]);
  const failed = { ok: false, message: guidance.users, details: {} };
  server.use(
    http.post('/v1/connections/:id/verify', () => HttpResponse.json(failed), { once: true }),
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'created-source',
            kind: 'flarum',
            auth: { configured: true },
            missing: [],
            lastVerify: { ok: false, result: failed },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/flarum');
  await user.type(await screen.findByLabelText('token'), 'private-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('Check failed');
  const notice = await screen.findByRole('alert');
  expect(within(notice).getByText('Flarum denied access to the user list')).toBeVisible();
  expect(within(notice).getByText('HTTP 403')).toBeVisible();
  expect(screen.getAllByText(/permission to search users/)).toHaveLength(1);
  expect(screen.getByText('Connection saved')).toBeVisible();
  await user.type(screen.getByLabelText('token'), 'replacement-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('distinguishes an unsuccessful edit from a saved connection without showing lookup details', async () => {
  setup('flarum', [input('token', 'secret', true)]);
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        { error: { code: 'USAGE', message: 'provider echoed private-token' } },
        { status: 400 },
      ),
    ),
  );
  const { user } = mountAt('/sources/connect/flarum');
  await user.type(await screen.findByLabelText('token'), 'private-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(screen.getByLabelText('token')).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the source');
  expect(screen.getByText('Changes not saved')).toBeVisible();
  expect(document.body).not.toHaveTextContent('private-token');
  expect(screen.queryByText('142 users on the first page')).toBeNull();
});

it('starts Circle with token and budget, retaining the community override in advanced settings', async () => {
  setup('circle', [
    input('token', 'secret', true),
    input('monthlyRequestBudget', 'string', true),
    input('communityId', 'string'),
    input('pageSize', 'string'),
  ]);
  const { user } = mountAt('/sources/connect/circle');
  await user.type(await screen.findByLabelText('token'), 'circle-private');
  await user.type(screen.getByLabelText('monthlyRequestBudget'), '1000');
  expect(screen.queryByLabelText('communityId')).toBeNull();
  expect(screen.queryByLabelText('pageSize')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  expect(screen.getByLabelText(/^communityId/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { monthlyRequestBudget: '1000' },
    credentials: { token: 'circle-private' },
  });
});

it('starts Calendly with only its token, retaining advanced values when collapsed', async () => {
  setup('piece:calendly', [
    input('apiKey', 'secret', true),
    input('user', 'string'),
    input('organization', 'string'),
    input('secret', 'secret'),
  ]);
  const { user } = mountAt('/sources/connect/piece:calendly');
  await user.type(await screen.findByLabelText('apiKey'), 'calendly-secret');
  expect(screen.queryByLabelText('user')).toBeNull();
  expect(screen.queryByLabelText('secret')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  await user.type(screen.getByLabelText(/^user/), 'https://api.calendly.com/users/chosen');
  await user.click(screen.getByRole('button', { name: 'Hide advanced settings' }));
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    recorded.find((request) => request.method === 'POST' && request.path === '/v1/connections')
      ?.body,
  ).toMatchObject({
    config: { user: 'https://api.calendly.com/users/chosen' },
    credentials: { apiKey: 'calendly-secret' },
  });
});

it('keeps manual Typeform URLs and identity references in advanced settings', async () => {
  setup('piece:typeform', [
    input('form_id', 'string', true),
    input('email_field_ref', 'string'),
    input('identity_field', 'string'),
    input('webhookSigningKey', 'secret'),
  ]);
  const { user } = mountAt('/sources/connect/piece:typeform');
  await user.click(await screen.findByRole('button', { name: 'Advanced settings' }));
  await user.type(
    await screen.findByLabelText('form_id'),
    'https://forms.example.com/to/Abcd1234?test=1',
  );
  await user.type(screen.getByLabelText(/^email_field_ref/), 'contact-email');
  expect(screen.getByLabelText(/^identity_field/)).toBeVisible();
  expect(screen.getByLabelText(/^webhookSigningKey/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    recorded.find((request) => request.method === 'POST' && request.path === '/v1/connections')
      ?.body,
  ).toMatchObject({ config: { form_id: 'Abcd1234', email_field_ref: 'contact-email' } });
});

it('keeps unknown required inputs visible when a connector descriptor changes', async () => {
  setup('piece:calendly', [
    input('apiKey', 'secret', true),
    input('newRequiredSetting', 'string', true),
  ]);
  mountAt('/sources/connect/piece:calendly');
  expect(await screen.findByLabelText('newRequiredSetting')).toBeVisible();
});

it('blocks unavailable Snowflake setup before asking for credentials', async () => {
  setup('piece:snowflake', [input('password', 'secret', true)], {
    availability: { available: false, message: 'This network transport is unavailable here.' },
  });
  mountAt('/settings/destinations/connect/piece:snowflake');
  expect(await screen.findByText('Unavailable on this instance')).toBeVisible();
  expect(screen.queryByLabelText('password')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  expect(recorded.some((request) => request.method === 'POST')).toBe(false);
});

it('shows a safe error after a credential-bearing source write fails', async () => {
  setup('piece:calendly', [input('apiKey', 'secret', true)]);
  server.use(
    http.post('/v1/connections', () =>
      HttpResponse.json(
        {
          error: { code: 'USAGE', message: 'synthetic-provider-detail' },
        },
        { status: 400 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/connect/piece:calendly');
  await user.type(await screen.findByLabelText('apiKey'), 'synthetic-provider-detail');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  const notice = await screen.findByRole('alert');
  expect(notice).toHaveTextContent('Could not save the source');
  expect(notice).toHaveTextContent('Check the settings and credentials and retry.');
  expect(screen.queryByText('synthetic-provider-detail')).toBeNull();
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

it('lets a failed credential be corrected without creating another connection or caching its value', async () => {
  setup('piece:calendly', [input('apiKey', 'secret', true)]);
  server.use(
    http.post(
      '/v1/connections/:id/verify',
      () =>
        HttpResponse.json({
          ok: false,
          message: verificationFailure('piece:calendly', { status: 401 }),
          details: {},
        }),
      { once: true },
    ),
  );
  const { user, queryClient } = mountAt('/sources/connect/piece:calendly');
  await user.type(await screen.findByLabelText('apiKey'), 'old-private-value');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  const notice = await screen.findByRole('alert');
  expect(within(notice).getByText('Authentication failed')).toBeVisible();
  expect(within(notice).getByText('HTTP 401')).toBeVisible();
  await user.type(screen.getByLabelText('apiKey'), 'replacement-private-value');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.filter((request) => request.path.endsWith('/verify'))).toHaveLength(1),
  );
  expect(
    recorded.filter((request) => request.method === 'POST' && request.path === '/v1/connections'),
  ).toHaveLength(1);
  expect(recorded.find((request) => request.method === 'PATCH')?.body).toMatchObject({
    credentials: { apiKey: 'replacement-private-value' },
  });
  expect(screen.getByLabelText('apiKey')).toHaveValue('');
  const cache = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.state),
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  ]);
  expect(cache).not.toContain('replacement-private-value');
});

it('does not mistake an active connection or a successful webhook for authorization or a successful import', async () => {
  server.use(
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'c-hubspot',
            status: 'active',
            auth: { kind: 'oauth2', configured: false },
            missing: ['authorization'],
            lastVerify: null,
            lastImport: { status: 'failed' },
            lastDelivery: { status: 'succeeded' },
          },
        ],
      }),
    ),
  );
  mountAt('/sources/c-hubspot');
  const progress = await screen.findByRole('region', { name: 'Setup progress' });
  expect(within(progress).getByText('Action needed')).toBeVisible();
  expect(within(progress).getByText('Not checked yet')).toBeVisible();
  expect(within(progress).getByText('Last run failed')).toBeVisible();
  expect(within(progress).queryByText('Configured')).toBeNull();
});

it('shows a poll warning beside a passing access check', async () => {
  server.use(
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'c-hubspot',
            status: 'active',
            auth: { kind: 'oauth2', configured: true },
            missing: [],
            lastVerify: { ok: true },
            lastImport: { status: 'succeeded' },
            lastDelivery: null,
            warnings: ['Past webinar occurrences could not be read (HTTP 403).'],
          },
        ],
      }),
    ),
  );
  mountAt('/sources/c-hubspot');
  const progress = await screen.findByRole('region', { name: 'Connection checks' });
  expect(within(progress).getByText('Check passed')).toBeVisible();
  expect(
    within(progress).getByText('Past webinar occurrences could not be read (HTTP 403).'),
  ).toBeVisible();
});

it.each(['reconnect', 'replace_token', 'verify'] as const)(
  'offers the server-derived Typeform %s repair beside failed API access',
  async (action) => {
    const detail = {
      ok: false,
      message:
        action === 'verify'
          ? verificationFailure('piece:typeform', { status: 403 })
          : 'Typeform rejected the access token. Reconnect Typeform or replace the token, then verify again.',
      details: { status: action === 'verify' ? 403 : 401 },
    };
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...SOURCE_FIXTURES[0],
              id: 'c-typeform',
              kind: 'generic',
              connector: 'piece:typeform',
              name: 'Typeform',
              status: 'active',
              authKind: 'oauth2',
              health: {
                state: 'attention',
                reason: action === 'verify' ? 'verify_failed' : 'reconnect_required',
                fix: { action },
              },
              lastVerify: { ...detail, checkedAt: '2026-11-03T12:00:00Z' },
            },
          ],
        }),
      ),
      http.get('/v1/setup', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c-typeform',
              kind: 'piece:typeform',
              status: 'active',
              auth: { kind: 'oauth2', configured: true },
              missing: [],
              lastVerify: { ok: false, result: detail },
            },
          ],
        }),
      ),
    );
    mountAt('/sources/c-typeform?tab=settings');
    const progress = await screen.findByRole('region', { name: 'Setup progress' });
    expect(within(progress).getByText(detail.message)).toBeVisible();
    if (action === 'verify') {
      expect(within(progress).getByRole('button', { name: 'Check API access' })).toBeVisible();
      expect(within(progress).queryByRole('link', { name: 'Reconnect' })).toBeNull();
    } else {
      expect(
        within(progress).getByRole('link', {
          name: action === 'reconnect' ? 'Reconnect' : 'Replace token',
        }),
      ).toHaveAttribute(
        'href',
        action === 'reconnect'
          ? '/connect/piece%3Atypeform/start?connection=c-typeform&expected_workspace=ws-1&expected_user=user-1'
          : '/sources/c-typeform?tab=settings',
      );
      expect(within(progress).queryByRole('button', { name: 'Check API access' })).toBeNull();
    }
  },
);

it('authorizes Typeform first, discovers labels, and saves the chosen form and email question', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  setup('piece:typeform', [input('form_id', 'string', true), input('email_field_ref', 'string')], {
    auth: {
      kind: 'oauth2',
      authorizeUrl: 'https://api.typeform.com/oauth/authorize',
      tokenUrl: 'https://api.typeform.com/oauth/token',
      scopes: ['forms:read'],
      pkce: 'none',
      tokenAuth: 'body',
      refresh: 'standard',
    },
  });
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        kind: 'piece:typeform',
        config: {},
        credentials: ['accessToken'],
        status: 'active',
        name: 'Typeform',
      }),
    ),
    http.get('/v1/connections/:id/discover', ({ request }) => {
      const form = new URL(request.url).searchParams.get('resource_id');
      if (form === 'Deleted1')
        return HttpResponse.json(
          { error: { message: 'Form is no longer available', code: 'CONNECTOR' } },
          { status: 400 },
        );
      return HttpResponse.json({
        targets: [],
        details: {
          forms: [
            { id: 'Abcd1234', name: 'Community survey' },
            { id: 'Deleted1', name: 'Deleted form' },
          ],
          page: 1,
          hasMore: false,
          ...(form
            ? {
                form: {
                  id: form,
                  name: 'Community survey',
                  emailQuestions: [{ ref: 'work_email', name: 'Your work email' }],
                },
              }
            : {}),
        },
      });
    }),
  );
  const { user } = mountAt('/sources/connect/piece:typeform');
  expect(await screen.findByRole('button', { name: 'Verify' })).toBeDisabled();
  expect(screen.queryByLabelText('form_id')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByRole('option', { name: 'Community survey' });
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({ config: {} });
  await user.selectOptions(screen.getByLabelText('Form'), 'Deleted1');
  await screen.findByText('Form is no longer available');
  expect(screen.getByLabelText('Form')).toBeEnabled();
  await user.selectOptions(screen.getByLabelText('Form'), 'Abcd1234');
  await screen.findByRole('option', { name: 'Your work email' });
  await user.selectOptions(screen.getByLabelText('Email question'), 'work_email');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: { form_id: 'Abcd1234', email_field_ref: 'work_email' },
    replace: true,
  });
});

it('creates immutable all-form Typeform setup and verifies without requiring a single form', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  setup(
    'piece:typeform',
    [
      { ...input('form_mode', 'string'), options: ['single', 'all'] },
      input('form_id', 'string'),
      input('email_field_ref', 'string'),
    ],
    {
      auth: {
        kind: 'oauth2',
        authorizeUrl: 'https://api.typeform.com/oauth/authorize',
        tokenUrl: 'https://api.typeform.com/oauth/token',
        scopes: ['forms:read'],
        pkce: 'none',
        tokenAuth: 'body',
        refresh: 'standard',
      },
    },
  );
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        kind: 'piece:typeform',
        config: { form_mode: 'all' },
        credentials: ['accessToken'],
        status: 'active',
        name: 'Typeform',
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/piece:typeform');
  await user.selectOptions(await screen.findByLabelText(/^Forms to import/), 'all');
  expect(screen.getByText(/can duplicate their activity/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled());
  expect(screen.getByLabelText(/^Forms to import/)).toBeDisabled();
  expect(screen.queryByLabelText('Form')).toBeNull();
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { form_mode: 'all' },
  });
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: { form_mode: 'all' },
  });
});

it('links a native Slack delivery failure to its retained intake log', async () => {
  server.use(
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'c1',
            status: 'active',
            auth: { kind: 'oauth2', configured: true },
            missing: [],
            lastVerify: { ok: true },
            lastImport: { status: 'succeeded' },
            lastDelivery: { status: 'failed' },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/c1');
  const progress = await screen.findByRole('region', { name: 'Connection checks' });
  await user.click(within(progress).getByRole('button', { name: 'Review failed delivery' }));
  expect(await screen.findByRole('region', { name: 'Intake log' })).toBeVisible();
});

it('lets a Slack token stand in for the OAuth client pair, which is asked for both or neither (F-sources-1)', async () => {
  const auth = setupFixture('slack').auth;
  if (auth?.kind !== 'oauth2') throw new Error('the Slack fixture authorizes with OAuth');
  setup(
    'slack',
    [
      input('configToken', 'secret'),
      input('token', 'secret'),
      { ...input('clientId', 'secret'), label: 'OAuth client ID' },
      { ...input('clientSecret', 'secret'), label: 'OAuth client secret' },
    ],
    { auth: { ...auth, tokenInputs: ['configToken', 'token'] } },
  );
  const { user } = mountAt('/sources/connect/slack');
  const clientId = await screen.findByLabelText(/^OAuth client ID/);
  const clientSecret = screen.getByLabelText(/^OAuth client secret/);
  // Nothing filled in: the pair is the way in, so it is asked for.
  expect(clientId).toBeRequired();
  expect(clientSecret).toBeRequired();
  // A configuration token replaces it.
  await user.type(screen.getByLabelText(/^configToken/), 'xoxe-test-config');
  expect(clientId).not.toBeRequired();
  expect(clientSecret).not.toBeRequired();
  expect(screen.getByText(/^OAuth client ID/).textContent).toContain('(optional)');
  // Half a pair asks for the other half, token or not.
  await user.type(clientId, 'test-client-id');
  expect(clientSecret).toBeRequired();
  expect(clientId).not.toBeRequired();
});

it('does not let a Typeform form ID in Advanced settings block Connect before authorization (F-sources-2)', async () => {
  setup('piece:typeform', [input('form_id', 'string', true), input('email_field_ref', 'string')]);
  const { user } = mountAt('/sources/connect/piece:typeform');
  await user.click(await screen.findByRole('button', { name: 'Advanced settings' }));
  expect(await screen.findByLabelText('form_id')).not.toBeRequired();
});

it('offers Discord instance consent without a server ID or bot token', async () => {
  setup('discord', [], {
    humanSteps: [
      {
        human_url: 'https://ocmgr.test/connect/discord/callback',
        what_to_say: 'Add the OCMGR bot to your server.',
      },
    ],
  });
  const { user } = mountAt('/sources/connect/discord');
  const connect = await screen.findByRole('button', { name: 'Connect' });
  expect(screen.queryByLabelText('token')).toBeNull();
  expect(screen.queryByLabelText('guildId')).toBeNull();
  await user.click(connect);
  await waitFor(() =>
    expect(
      recorded.some((request) => request.path.endsWith('/connect') && request.method === 'POST'),
    ).toBe(true),
  );
  expect(
    recorded.find((request) => request.path === '/v1/connections' && request.method === 'POST')
      ?.body,
  ).toMatchObject({ kind: 'discord', config: {} });
});

it('keeps the customer Discord bot form without a consent button', async () => {
  setup('discord', [input('guildId', 'string', true), input('token', 'secret', true)]);
  mountAt('/sources/connect/discord');
  expect(await screen.findByLabelText('token')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
});

it.each([
  ['circle', 'token', 401, 'Admin API v2 token'],
  ['piece:calendly', 'apiKey', 403, 'users:read'],
] as const)(
  'explains a failed %s lookup without showing the server hint',
  async (kind, field, status, expected) => {
    setup(kind, [input(field, 'secret', true)]);
    server.use(
      http.post('/v1/connections', () =>
        HttpResponse.json(
          {
            error: {
              code: 'USAGE',
              message: accountLookupFailure(kind, status),
              hint: 'private-token',
              details: { token: 'private-token' },
            },
          },
          { status: 400 },
        ),
      ),
    );
    const { user } = mountAt(`/sources/connect/${kind}`);
    await user.type(await screen.findByLabelText(field), 'private-token');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(expected);
    expect(alert).toHaveTextContent(String(status));
    expect(document.body).not.toHaveTextContent('private-token');
  },
);

it.each([200, 400])(
  'discards reflected diagnostics before caching a Calendly failure (HTTP %i)',
  async (status) => {
    setup('piece:calendly', [input('apiKey', 'secret', true)]);
    const message = `${verificationFailure('piece:calendly', { status: 403 })} private-token`;
    server.use(
      http.post('/v1/connections/:id/verify', () =>
        HttpResponse.json(
          status === 200
            ? { ok: false, message, details: { diagnostic: 'private-token' } }
            : { error: { code: 'USAGE', message, hint: 'private-token' } },
          { status },
        ),
      ),
    );
    const { user, queryClient } = mountAt('/sources/connect/piece:calendly');
    await user.type(await screen.findByLabelText('apiKey'), 'private-token');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('Verification failed');
    expect(notice).toHaveTextContent(
      'Check the Calendly token, user and organisation permissions.',
    );
    expect(document.body).not.toHaveTextContent('private-token');
    for (const { state } of queryClient.getMutationCache().getAll()) {
      expect(JSON.stringify(state)).not.toContain('private-token');
      expect(String(state.error)).not.toContain('private-token');
    }
  },
);

it('keeps malformed JSON out of the error text', async () => {
  setup('circle', [
    input('token', 'secret', true),
    { ...input('monthlyRequestBudget', 'string', true), kind: 'json' },
  ]);
  const { user } = mountAt('/sources/connect/circle');
  await user.type(await screen.findByLabelText('token'), 'test-token');
  await user.type(screen.getByLabelText('monthlyRequestBudget'), 'private-value');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  const notice = await screen.findByRole('alert');
  expect(notice).toHaveTextContent('Invalid JSON');
  expect(notice).not.toHaveTextContent('private-value');
  expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/connections')).toBe(false);
});

it('filters a reflected failure on Verify now and on both saved result reads', async () => {
  const detail = {
    ok: false,
    message: 'Authorization: private-value',
    details: { signedUrl: 'https://example.test/?key=private-value' },
  };
  const row = {
    ...SOURCE_FIXTURES[0],
    id: 'c1',
    kind: 'flarum',
    connector: 'flarum',
    name: 'Flarum',
    lastVerify: { ...detail, checkedAt: '2026-01-01T00:00:00Z' },
  };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [row] })),
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'c1',
            kind: 'flarum',
            auth: { configured: true },
            missing: [],
            lastVerify: { ok: false, result: detail },
          },
        ],
      }),
    ),
    http.post('/v1/connections/c1/verify', () => HttpResponse.json(detail)),
  );
  const { user, queryClient } = mountAt('/sources/c1');
  const checks = await screen.findByRole('list', { name: 'Checks' });
  await user.click(within(checks).getByRole('button', { name: 'Verify now' }));
  await waitFor(() =>
    expect(queryClient.getMutationCache().getAll().at(-1)?.state.data).toEqual({
      ok: false,
      message: guidance.unknown,
      details: {},
    }),
  );
  await user.click(
    within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
      name: 'Settings',
    }),
  );
  const progress = await screen.findByRole('region', { name: 'Setup progress' });
  expect(within(progress).getByText(guidance.unknown)).toBeVisible();
  for (const key of ['connections', 'setup-status']) {
    const saved = JSON.stringify(queryClient.getQueryData([key]));
    expect(saved).toContain(guidance.unknown);
    expect(saved).not.toContain('private-value');
  }
  expect(document.body).not.toHaveTextContent('private-value');
});

it.each(['succeeded', 'failed'])(
  'counts a push that %s as an import and still offers webhook setup',
  async (status) => {
    server.use(
      http.get('/v1/setup', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c-generic',
              kind: 'generic',
              auth: { configured: true },
              missing: [],
              lastVerify: { ok: true },
              lastImport: { kind: 'push', status },
              lastDelivery: null,
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/sources/c-generic');
    const checks = within(await screen.findByRole('region', { name: 'Connection checks' }));
    expect(checks.getByText('Import').parentElement).toHaveTextContent(`Last run ${status}`);
    expect(checks.getByText('Webhook processing').parentElement).toHaveTextContent(
      'Not tested yet',
    );
    expect(checks.getByRole('button', { name: 'Configure live delivery' })).toBeVisible();
    expect(checks.queryByRole('button', { name: /^(Retry|Start) import$/ })).toBeNull();
    if (status === 'failed') {
      expect(checks.queryByRole('button', { name: 'Review failed import' })).toBeNull();
      await user.click(checks.getByRole('button', { name: 'Review failed delivery' }));
      expect(await screen.findByRole('region', { name: 'Intake log' })).toBeVisible();
    }
  },
);

it('shows Common Room push settings without requesting an installable connector', async () => {
  const kind = 'commonroom-compat';
  const source = { ...SOURCE_FIXTURES.find((c) => c.id === 'c-generic'), connector: kind };
  const lookup = vi.fn(() => HttpResponse.json({}, { status: 400 }));
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [source] })),
    http.get('/v1/connectors/:kind', lookup),
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [{ id: source.id, kind, auth: { configured: true }, missing: [] }],
      }),
    ),
  );
  mountAt('/sources/c-generic?tab=settings');
  const checks = within(await screen.findByRole('region', { name: 'Setup progress' }));
  expect(lookup).not.toHaveBeenCalled();
  expect(checks.getByRole('button', { name: 'Check push settings' })).toBeVisible();
  expect(screen.queryByText(/no stored credential/i)).toBeNull();
  expect(checks.queryByRole('button', { name: 'Configure live delivery' })).toBeNull();
  expect(screen.getByRole('link', { name: /Common Room API setup guide/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/agents/common-room-api',
  );
});

it.each(['generic', 'commonroom-compat'])(
  'opens the intake log for a failed %s push',
  async (kind) => {
    const source = { ...SOURCE_FIXTURES.find((c) => c.id === 'c-generic'), connector: kind };
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [source] })),
      http.get('/v1/setup', () =>
        HttpResponse.json({
          connections: [
            {
              id: source.id,
              kind,
              auth: { configured: true },
              missing: [],
              lastVerify: { ok: true },
              lastImport: { kind: 'push', status: 'failed' },
              lastDelivery: kind === 'generic' ? { kind: 'webhook', status: 'succeeded' } : null,
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/sources/c-generic');
    const checks = within(await screen.findByRole('region', { name: 'Connection checks' }));
    if (kind === 'generic') {
      expect(checks.getByText('Webhook processing').parentElement).toHaveTextContent(
        'Last run succeeded',
      );
      expect(checks.queryByRole('button', { name: 'Configure live delivery' })).toBeNull();
    }
    expect(checks.queryByRole('button', { name: /^(Retry|Start) import$/ })).toBeNull();
    await user.click(checks.getByRole('button', { name: 'Review failed delivery' }));
    expect(await screen.findByRole('region', { name: 'Intake log' })).toBeVisible();
  },
);
