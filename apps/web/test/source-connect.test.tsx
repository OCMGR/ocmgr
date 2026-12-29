import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';
import { CONNECTOR_FIXTURES, setupFixture } from './source-fixtures.js';

afterEach(() => vi.restoreAllMocks());

it('groups the picker from catalogue data and searches it', async () => {
  const { user } = mountAt('/sources/connect');
  for (const category of [
    'Community platforms',
    'Developer',
    'Data and files',
    'Enrichment',
    'CRM',
  ])
    expect(
      await screen.findByRole('button', { name: new RegExp('^' + category + ' ') }),
    ).toBeVisible();
  for (const connector of CONNECTOR_FIXTURES.filter((c) => c.direction !== 'sink'))
    expect(screen.getByRole('heading', { name: connector.name, level: 3 })).toBeVisible();
  await user.type(screen.getByRole('searchbox', { name: 'Search connectors' }), 'Discourse');
  expect(screen.queryByRole('heading', { name: 'Slack', level: 3 })).toBeNull();
  await user.click(screen.getByRole('link', { name: /Discourse/ }));
  expect(await screen.findByRole('heading', { name: 'Connect Discourse' })).toBeVisible();
});

/**
 * A write-only kind (Amplitude, Snowflake, Salesforce…) is only ever exported
 * to, so it is a destination: it is not on the source picker, it is not in the
 * `All N` count, and a legacy link to its source setup lands on Destinations.
 */
it('leaves write-only kinds off the source picker and sends them to Destinations', async () => {
  mountAt('/sources/connect');
  await screen.findByRole('button', { name: /^Community platforms / });
  expect(screen.queryByRole('heading', { name: 'Snowflake', level: 3 })).toBeNull();
  expect(screen.queryByText('writes only')).toBeNull();
  expect(screen.getByRole('button', { name: /^All / })).toHaveTextContent(
    `All ${CONNECTOR_FIXTURES.filter((c) => c.direction !== 'sink').length}`,
  );
});

it('connects a write-only kind under Destinations, from an old source link too', async () => {
  mountAt('/sources/connect/piece:snowflake');
  expect(await screen.findByRole('heading', { name: 'Connect Snowflake', level: 1 })).toBeVisible();
  expect(
    within(screen.getByRole('main')).getByRole('link', { name: 'Destinations' }),
  ).toHaveAttribute('href', '/destinations');
  expect(screen.queryByRole('link', { name: 'Back to the picker' })).toBeNull();
  expect(screen.queryByRole('searchbox', { name: 'Search connectors' })).toBeNull();
});

it('uses readable categories and narrows the grid without losing other connectors', async () => {
  const { user } = mountAt('/sources/connect');
  const crm = await screen.findByRole('button', { name: /^CRM / });
  const tile = () => screen.getByRole('heading', { name: 'HubSpot' }).closest('a')?.className;
  const size = tile();
  expect(screen.queryByText(/crm-warehouse/i)).toBeNull();
  await user.click(crm);
  expect(tile()).toBe(size);
  expect(crm).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('heading', { name: 'HubSpot' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Slack' })).toBeNull();
  await user.click(screen.getByRole('button', { name: /^All / }));
  expect(screen.getByRole('heading', { name: 'Slack' })).toBeVisible();
});

/**
 * Derive the groups and the `All N` chip from the same registry rows. A fixed
 * category list would count a kind in an unfamiliar category without showing
 * its card.
 */
it('shows a kind whose category this screen has never heard of', async () => {
  const { server, http, HttpResponse } = await import('./failing.js');
  server.use(
    http.get('/v1/connectors', () =>
      HttpResponse.json({
        connectors: [
          ...CONNECTOR_FIXTURES,
          {
            kind: 'telemetry-thing',
            name: 'Telemetry Thing',
            category: 'telemetry',
            direction: 'source',
            authKind: 'secret',
            description: 'A category added to the registry after this screen was written.',
            credential: 'token',
          },
        ],
      }),
    ),
  );
  mountAt('/sources/connect');

  await screen.findByRole('button', { name: 'telemetry 1' });
  expect(screen.getByRole('button', { name: /^All / })).toHaveTextContent(
    `All ${CONNECTOR_FIXTURES.filter((c) => c.direction !== 'sink').length + 1}`,
  );
  expect(screen.getByRole('heading', { name: 'Telemetry Thing', level: 3 })).toBeVisible();
  // The known five keep their order, and the newcomer goes last.
  const headings = screen
    .getAllByRole('button', { pressed: false })
    .map((r) => r.textContent?.replace(/ \d+$/, ''));
  expect(headings).toEqual([
    'Community platforms',
    'Developer',
    'Data and files',
    'Enrichment',
    'CRM',
    'telemetry',
  ]);
});

it('renders concise setup with advanced inputs, posts a secret once, then retries only verification', async () => {
  const { user, queryClient } = mountAt('/sources/connect/discourse');
  await screen.findByRole('heading', { name: 'Connection details' });
  for (const step of setupFixture('discourse').humanSteps)
    expect(screen.queryByText(step.what_to_say)).toBeNull();
  expect(screen.getByRole('link', { name: 'Discourse setup guide ↗' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/sources/discourse#connect-discourse',
  );
  const secret = screen.getByLabelText('API key');
  expect(secret).toHaveAttribute('type', 'password');
  await user.type(screen.getByLabelText(/Base URL/), 'https://forum.example');
  await user.type(secret, 'secret-only-once');
  await user.type(screen.getByLabelText('API username'), 'system');
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  await user.selectOptions(
    screen.getByRole('combobox', { name: /Read linked login accounts/ }),
    'true',
  );
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByText('142 users on the first page')).toBeVisible();
  expect(secret).toHaveValue('');
  expect(screen.getByText('adminKey')).toBeVisible();
  await user.clear(screen.getByLabelText(/Base URL/));
  await user.type(screen.getByLabelText(/Base URL/), 'https://corrected.example');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.filter((r) => r.path === '/v1/connections/created-source/verify')).toHaveLength(
      2,
    ),
  );
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source')?.body,
  ).toEqual({
    // The stored config (empty in this fixture) with the form's values put in
    // whole, sent as a replacement; see the mapping test below for why.
    config: { baseUrl: 'https://corrected.example', apiUsername: 'system', linkedAccounts: true },
    expectedConfig: {},
    replace: true,
  });
  await user.clear(screen.getByLabelText('API username'));
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(
      recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source'),
    ).toHaveLength(2),
  );
  expect(
    recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source')[1]
      ?.body,
  ).toEqual({
    // An input left empty after the form stored it is taken out.
    config: { baseUrl: 'https://corrected.example', linkedAccounts: true },
    expectedConfig: {},
    replace: true,
  });
  const posts = recorded.filter((r) => r.path === '/v1/connections' && r.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toEqual({
    kind: 'discourse',
    name: 'Discourse',
    config: { baseUrl: 'https://forum.example', apiUsername: 'system', linkedAccounts: true },
    credentials: { apiKey: 'secret-only-once' },
  });
  for (const request of recorded.filter((r) => r.method === 'GET'))
    expect(JSON.stringify(request)).not.toContain('secret-only-once');

  /*
   * A GET has no body, so the loop above only proves the secret is not in a
   * path or a query string. The stronger claim — that it is posted once and
   * then exists nowhere the browser keeps state — is about the caches: a
   * `useMutation` would hold it in `mutation.state.variables` for the life of
   * the client, and a query key containing it would hold it for as long as the
   * entry lived. Neither may carry it, so read both caches and look.
   */
  const cached = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((entry) => ({ key: entry.queryKey, state: entry.state })),
    queryClient
      .getMutationCache()
      .getAll()
      .map((entry) => entry.state),
  ]);
  expect(cached).not.toContain('secret-only-once');
  // The credential *name* is in there, from `get_connection`'s names-only
  // summary, and that is the point: a screen that can say "apiKey is stored"
  // without being able to say what it is.
  expect(cached).toContain('apiKey');
});

it('opens the tool-provided OAuth URL and polls the credential-name summary', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const { user } = mountAt('/sources/connect/slack');
  await user.click(await screen.findByRole('button', { name: 'Connect' }));
  expect(
    await screen.findByText('Authorization is on file. Verify to check access.'),
  ).toBeVisible();
  expect(open).toHaveBeenCalledWith(
    'http://ocmgr.test/connect/slack/start?connection=created-source&expected_workspace=ws-1&expected_user=user-1',
    '_blank',
    'noopener,noreferrer',
  );
  expect(
    recorded.some((r) => r.path === '/v1/connections/created-source' && r.method === 'GET'),
  ).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  expect(await screen.findByText('OK')).toBeVisible();
});

/*
 * Slack's `teamId` is a form input *and* what the install writes into config.
 * Sending `teamId: null` for an untouched box would delete the install's pin.
 * Only an input the form itself stored is cleared by leaving it empty.
 */
it('does not clear a config key authorization wrote when its optional input was never filled', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  server.use(
    http.get('/v1/connectors/slack', () =>
      HttpResponse.json({
        ...setupFixture('slack'),
        inputs: [
          { name: 'history', label: 'Read message history', kind: 'boolean', required: false },
          { name: 'teamId', label: 'Workspace id', kind: 'string', required: false },
        ],
      }),
    ),
  );
  let stored: Record<string, unknown> = {};
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        kind: 'slack',
        name: 'Slack',
        // What the install wrote, beside the engine's own selector.
        config: { ...stored, teamId: 'T0123', connector: 'slack' },
        status: stored._reauthPriorStatus ? 'needs_reauth' : 'active',
        credentials: ['accessToken'],
        auth: {
          kind: 'oauth2',
          scope: 'users:read',
          expiresAt: null,
          status: stored._reauthPriorStatus ? 'needs_reauth' : 'active',
        },
        inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/slack');
  await user.selectOptions(
    await screen.findByRole('combobox', { name: /Read message history/ }),
    'true',
  );
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  expect(
    await screen.findByText('Authorization is on file. Verify to check access.'),
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(
      recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source'),
    ).toBe(true),
  );
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source')?.body,
  ).toEqual({
    config: { history: true, teamId: 'T0123' },
    expectedConfig: { teamId: 'T0123', connector: 'slack' },
    replace: true,
  });
  // The grant was revoked before the retry. Its recovery marker belongs to the
  // expected snapshot, while the form can still clear an input it stored.
  stored = { history: true, _reauthPriorStatus: 'paused' };
  await user.selectOptions(screen.getByRole('combobox', { name: /Read message history/ }), '');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(
      recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source'),
    ).toHaveLength(2),
  );
  expect(
    recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source')[1]
      ?.body,
  ).toEqual({
    config: { teamId: 'T0123' },
    expectedConfig: { ...stored, teamId: 'T0123', connector: 'slack' },
    replace: true,
  });
  expect(await screen.findByText('Waiting for authorization in the other tab…')).toBeVisible();
});

/*
 * The engine merges plain objects recursively, which would retain keys
 * deleted from a JSON setting. On a trusted generic source a stale
 * `identity.email` pointer keeps producing verified emails, and verified
 * emails merge people automatically. The form sends the stored config with
 * its own values put in whole, as a replacement.
 */
it('removes a key deleted from a JSON setting instead of merging it back', async () => {
  const original = { identity: { email: '/user/email', handle: '/user/login' } };
  const edited = { identity: { handle: '/user/login' } };
  let stored: Record<string, unknown> = {};
  server.use(
    http.get('/v1/connectors/slack', () =>
      HttpResponse.json({
        ...setupFixture('slack'),
        inputs: [
          { name: 'mapping', label: 'Mapping', kind: 'json', required: false },
          {
            name: 'tightknit.enabled',
            label: 'Read Tightknit site posts',
            kind: 'boolean',
            required: false,
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        kind: 'slack',
        name: 'Slack',
        config: { ...stored, teamId: 'T1', connector: 'slack' },
        status: 'active',
        credentials: ['accessToken'],
        auth: { kind: 'oauth2', scope: 'users:read', expiresAt: null, status: 'active' },
        inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/slack');
  const mapping = await screen.findByLabelText(/Mapping/);
  await user.click(mapping);
  await user.paste(JSON.stringify(original));
  await user.selectOptions(screen.getByRole('combobox', { name: /Read Tightknit/ }), 'true');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/connections')).toBe(true),
  );
  stored = { mapping: original, tightknit: { enabled: true, site: 'kept' } };
  await user.clear(mapping);
  await user.click(mapping);
  await user.paste(JSON.stringify(edited));
  await user.selectOptions(screen.getByRole('combobox', { name: /Read Tightknit/ }), '');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(
      recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source'),
    ).toBe(true),
  );
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/created-source')?.body,
  ).toEqual({
    // The deleted email pointer is gone; authorization's teamId stays; the
    // nested switch set back to the default is taken out, its sibling kept;
    // the engine's selector is not sent.
    config: { mapping: edited, teamId: 'T1', tightknit: { site: 'kept' } },
    expectedConfig: { ...stored, teamId: 'T1', connector: 'slack' },
    replace: true,
  });
});

// GitHub's Connect is the app-manifest flow, which stores app_id and pem.
// Waiting for a token would leave the form polling for ever.
it('counts a GitHub app as authorization received', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        kind: 'github',
        name: 'GitHub',
        config: { slug: 'ocmgr-lattice' },
        status: 'active',
        credentials: ['app_id', 'client_id', 'client_secret', 'pem', 'webhook_secret'],
        auth: null,
        inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/github');
  await user.click(await screen.findByRole('button', { name: 'Connect' }));
  expect(
    await screen.findByText('Authorization is on file. Verify to check access.'),
  ).toBeVisible();
});

/*
 * A string input with a closed set of values is a menu: the enrichment
 * provider accepts one of three tokens, so free text could submit an invalid
 * value such as "PDL".
 */
it('renders a closed-set string input as a menu and posts the chosen value', async () => {
  const { user } = mountAt('/sources/connect/enrichment');
  await screen.findByRole('heading', { name: 'Connection details' });
  const provider = screen.getByRole('combobox', { name: 'Provider' });
  expect(
    within(provider)
      .getAllByRole('option')
      .map((o) => o.textContent),
  ).toEqual(['Choose…', 'People Data Labs', 'Apollo', 'MCP server']);
  await user.selectOptions(provider, 'pdl');
  await user.type(screen.getByLabelText(/Provider API key/), 'pdl-key-once');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(
      recorded.filter((r) => r.path === '/v1/connections' && r.method === 'POST'),
    ).toHaveLength(1),
  );
  expect(recorded.find((r) => r.path === '/v1/connections' && r.method === 'POST')?.body).toEqual({
    kind: 'enrichment',
    name: 'Enrichment',
    config: { provider: 'pdl' },
    credentials: { apiKey: 'pdl-key-once' },
  });
});

it('renders the optional Tightknit switch and vault key without echoing the saved secret', async () => {
  const { server, http, HttpResponse } = await import('./failing.js');
  server.use(
    http.get('/v1/connectors/slack', () =>
      HttpResponse.json({
        ...setupFixture('slack'),
        inputs: [
          {
            name: 'tightknit.enabled',
            label: 'Read Tightknit site posts',
            kind: 'boolean',
            required: false,
          },
          { name: 'tightknitApiKey', label: 'Tightknit API key', kind: 'secret', required: false },
        ],
      }),
    ),
  );
  const { user, queryClient } = mountAt('/sources/connect/slack');
  const toggle = await screen.findByRole('combobox', { name: /Read Tightknit site posts/ });
  const secret = screen.getByLabelText(/Tightknit API key/);
  expect(secret).toHaveAttribute('type', 'password');
  await user.selectOptions(toggle, 'true');
  await user.type(secret, 'fake-companion-key');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/connections')).toBe(true),
  );
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { tightknit: { enabled: true } },
    credentials: { tightknitApiKey: 'fake-companion-key' },
  });
  await waitFor(() => expect(secret).toHaveValue(''));
  expect(document.body.textContent).not.toContain('fake-companion-key');
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('fake-companion-key');
});

it.each(['generic-users-activities', '"generic-users-activities"', '{"version":1}'])(
  'reads generic mapping %s',
  async (value) => {
    server.use(
      http.get('/v1/connectors/:kind', () =>
        HttpResponse.json({
          ...setupFixture('generic'),
          inputs: [{ name: 'mapping', label: 'Mapping', kind: 'json', required: true }],
        }),
      ),
    );
    const { user } = mountAt('/sources/connect/generic');
    await user.click(await screen.findByLabelText(/Mapping/));
    await user.paste(value);
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() =>
      expect(
        recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
      ).toMatchObject({
        config: { mapping: value.startsWith('{') ? { version: 1 } : 'generic-users-activities' },
      }),
    );
  },
);

it.each([
  ['the source for activity added by hand', { manual: true }, false],
  ['a push source somebody named Manual', {}, true],
])('shows whether Push API is connected through %s', async (_, config, connected) => {
  server.use(
    http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'generic', config })),
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: ['generic', 'slack'].map((kind) => ({
          id: kind,
          kind,
          connector: kind,
          source: kind,
          name: kind === 'generic' ? 'Manual' : 'Slack',
          internal: false,
          direction: 'source',
          status: 'active',
        })),
      }),
    ),
  );
  mountAt('/sources/connect');
  await screen.findAllByText('Connected');
  const tile = () => screen.getByRole('heading', { name: 'Generic' }).parentElement;
  if (connected) await waitFor(() => expect(tile()).toHaveTextContent('Connected'));
  else expect(tile()).not.toHaveTextContent('Connected');
});
