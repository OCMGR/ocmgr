import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Connection } from '../src/api/client.js';
import { mountAt } from './render.js';
import { recorded, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

const at = '2026-10-22T09:00:00Z';
const slack = SOURCE_FIXTURES[0] as Connection;
let connection: Connection;
let accounts: number;
let statsReads: number;
let runReads: number;

beforeEach(() => {
  accounts = 20;
  statsReads = 0;
  runReads = 0;
  connection = {
    ...slack,
    identityCount: 20,
    health: { state: 'healthy' },
    lastVerify: {
      ok: true,
      message: 'Connected',
      checkedAt: at,
      details: {
        scopes: ['users:read', 'channels:read'],
        emailScope: true,
        chatWrite: true,
        imWrite: true,
        teamId: 'TNEW',
        configuredTeamId: 'TNEW',
        teamIdMatches: true,
      },
    },
  };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
    http.get('/v1/connections/:id/stats', () => {
      statsReads++;
      return HttpResponse.json({
        connectionId: 'c1',
        since: at,
        computedAt: at,
        accounts,
        linked: { accounts: accounts / 2, share: 0.5 },
        review: { open: 2, created: 3, workspaceOpen: 408 },
        contributions30d: accounts * 2,
      });
    }),
    http.get('/v1/connections/:id/runs', () => {
      runReads++;
      return HttpResponse.json({ runs: [] });
    }),
    http.post('/v1/connections/:id/backfill', () =>
      HttpResponse.json({ status: 'enqueued', job_id: 'queued-run' }, { status: 202 }),
    ),
  );
});
afterEach(() => vi.useRealTimers());

it('explicitly opens the whole review queue until source filtering is supported by that screen', async () => {
  mountAt('/sources/c1');
  expect(await screen.findByRole('link', { name: 'of 408 open, team excluded →' })).toHaveAttribute(
    'href',
    '/review',
  );
});

it.each([undefined, 'TOLD'])(
  'repairs a Slack export pin from %s and re-verifies',
  async (configured) => {
    const { teamId: _pin, ...unpinned } = connection;
    connection = {
      ...unpinned,
      kind: 'slack-export',
      connector: 'slack-export',
      ...(configured ? { teamId: configured } : {}),
      lastVerify: {
        ok: !configured,
        message: 'Export checked',
        checkedAt: at,
        details: {
          teamId: 'TNEW',
          configuredTeamId: configured ?? null,
          ...(configured ? { teamIdMatches: false } : {}),
        },
      },
    };
    const { user } = mountAt('/sources/c1');
    const label = configured ? 'Re-pin to TNEW' : 'Pin to workspace TNEW';
    await user.click(await screen.findByRole('button', { name: label }));
    if (configured) {
      expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(0);
      const dialog = screen.getByRole('dialog', {
        name: 'Change this connection from TOLD to TNEW?',
      });
      await user.click(within(dialog).getByRole('button', { name: label }));
    }
    await waitFor(() =>
      expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
        config: { teamId: 'TNEW' },
      }),
    );
    await waitFor(() =>
      expect(recorded.some((r) => r.path.endsWith('/verify') && r.method === 'POST')).toBe(true),
    );
  },
);

it('offers Update app for a stale manifest even when every scope is granted', async () => {
  if (!connection.lastVerify) throw new Error('missing verification fixture');
  connection.lastVerify = {
    ...connection.lastVerify,
    details: { ...connection.lastVerify.details, manifestStale: true },
  };
  const { user } = mountAt('/sources/c1');
  const button = await screen.findByRole('button', { name: 'Update app' });
  expect(button.closest('li')).toHaveAttribute('data-ok', 'false');
  await user.click(button);
  const dialog = screen.getByRole('dialog', { name: 'App configuration token' });
  await user.type(
    within(dialog).getByLabelText('App configuration token'),
    'test-configuration-token',
  );
  await user.click(within(dialog).getByRole('button', { name: 'Reconnect Slack' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      credentials: { configToken: 'test-configuration-token' },
    }),
  );
});

it.each(['owner', 'member'] as const)(
  'shows paused state without opening the menu for an %s',
  async (role) => {
    setAuth({ role });
    connection = { ...connection, status: 'paused', health: { state: 'paused' } };
    const { user } = mountAt('/sources/c1');
    expect(await screen.findByTestId('source-summary')).toHaveTextContent('Paused');
    if (role === 'owner') {
      await user.click(screen.getByRole('button', { name: 'Resume' }));
      await waitFor(() =>
        expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({ status: 'active' }),
      );
    } else expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  },
);

it.each(['needs_reauth', 'disconnected'] as const)(
  'shows %s independently of successful historical checks',
  async (status) => {
    connection = {
      ...connection,
      status,
      health: { state: 'attention', reason: 'reconnect_required', fix: { action: 'reconnect' } },
    };
    mountAt('/sources/c1');
    expect(await screen.findByTestId('source-summary')).toHaveTextContent('Disconnected');
    expect(screen.getByRole('link', { name: 'Reconnect' })).toHaveAttribute(
      'href',
      '/connect/slack/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
    );
    expect(screen.getByText('22 Oct 2026 · 09:00 UTC').closest('time')).toHaveAttribute(
      'dateTime',
      at,
    );
    expect(screen.getByText('Slack accepted the token at the time of this check.')).toBeVisible();
    expect(screen.getByText('Available at last check')).toBeVisible();
    expect(screen.getByText('Can post to Slack').closest('li')).toHaveAttribute('data-ok', 'true');
  },
);

it.each([
  ['ends with the failed page', '2026-10-20T18:35:00Z'],
  // A deferred retry that is closed without reading anything ends the group later.
  ['ends after the failed page', '2026-10-20T18:50:00Z'],
])('distinguishes a successful sync from an earlier failed import that %s', async (_, groupEnd) => {
  const sync = { kind: 'poll', startedAt: at, finishedAt: at, status: 'succeeded' };
  const startedAt = '2026-10-20T18:34:00Z';
  const failed = {
    kind: 'backfill',
    startedAt,
    finishedAt: '2026-10-20T18:35:00Z',
    status: 'failed',
  };
  connection = {
    ...connection,
    status: 'error',
    health: { state: 'attention', reason: 'verify_failed' },
  };
  server.use(
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: connection.id,
            kind: connection.kind,
            auth: { configured: true },
            missing: [],
            lastVerify: { ok: true, at, result: null },
            lastImport: failed,
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id/runs', ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.has('cursor')
          ? // The run list groups pages under the first start time. Setup reports the last page.
            {
              runs: [
                {
                  ...failed,
                  startedAt: '2026-10-20T18:30:00Z',
                  finishedAt: groupEnd,
                  id: 'historical',
                  pages: 2,
                  counts: {},
                },
              ],
            }
          : { runs: [{ ...sync, id: 'sync', pages: 1, counts: {} }], nextCursor: 'older' },
      ),
    ),
  );
  const { user } = mountAt('/sources/c1');
  const summary = within(await screen.findByRole('region', { name: 'Latest sync' }));
  expect(summary.getByText('Completed')).toBeVisible();
  await user.click(await screen.findByRole('button', { name: 'Review failed import' }));
  const runs = within(await screen.findByRole('region', { name: 'Runs' }));
  expect(await runs.findByText(/Backfill failed/)).toHaveTextContent('20 Oct 2026 · 18:34 UTC');
  expect(runs.getByText('No failures in loaded runs')).toBeVisible();
  await user.click(runs.getByRole('button', { name: 'Load more' }));
  expect(await runs.findByText(/Backfill · failed/)).toBeVisible();
  expect(runs.queryByText(/Backfill failed/)).toBeNull();
  expect(runs.getByText('1 failed')).toBeVisible();
});

it('finds a failed import on a direct Runs visit for an active source and clears it on recovery', async () => {
  const failed = {
    kind: 'backfill',
    status: 'failed',
    startedAt: '2026-10-21T10:00:00Z',
    finishedAt: '2026-10-21T10:01:00Z',
  };
  const sync = { kind: 'poll', startedAt: at, finishedAt: at, status: 'succeeded' };
  connection = { ...connection, status: 'active', lastRun: sync };
  let recovered = false;
  server.use(
    http.get('/v1/setup', () =>
      HttpResponse.json({
        connections: [
          {
            id: connection.id,
            kind: connection.kind,
            auth: { configured: true },
            missing: [],
            lastImport: recovered
              ? { kind: 'backfill', status: 'succeeded', startedAt: at, finishedAt: at }
              : failed,
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [{ ...sync, id: 'sync', pages: 1, counts: {} }],
        nextCursor: 'older',
      }),
    ),
  );
  const { queryClient } = mountAt('/sources/c1?tab=runs');
  expect(await screen.findByText(/Backfill failed/)).toHaveTextContent('21 Oct 2026 · 10:00 UTC');
  recovered = true;
  await act(() => queryClient.invalidateQueries({ queryKey: ['setup-status'] }));
  await waitFor(() => expect(screen.queryByText(/Backfill failed/)).toBeNull());
});

it.each([true, false])(
  'only labels a failed verification when the recorded check failed (ok=%s)',
  async (ok) => {
    connection = {
      ...connection,
      status: 'error',
      health: { state: 'attention', reason: 'verify_failed' },
      lastVerify: { ok, checkedAt: at, message: '', details: {} },
    };
    mountAt('/sources');
    expect(await screen.findByText(ok ? 'Check required' : 'Last check failed')).toBeVisible();
  },
);

it('keeps a failed import visible when a newer webhook succeeded', async () => {
  const delivery = { kind: 'webhook', status: 'succeeded', startedAt: at, finishedAt: at };
  const startedAt = '2026-10-20T18:34:00Z';
  connection = { ...connection, lastRun: delivery };
  server.use(
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [
          { ...delivery, id: 'delivery', pages: 1, counts: { activities: 99 } },
          {
            id: 'import',
            kind: 'backfill',
            startedAt,
            finishedAt: startedAt,
            status: 'failed',
            pages: 1,
            counts: { identitiesRead: 7 },
          },
        ],
      }),
    ),
  );
  mountAt('/sources/c1');
  const summary = within(await screen.findByRole('region', { name: 'Latest import' }));
  expect(await summary.findByText('Failed')).toBeVisible();
  expect(summary.getByText('20 Oct 2026 · 18:34 UTC')).toHaveAttribute('dateTime', startedAt);
  expect(summary.getByText('7 accounts read')).toBeVisible();
  expect(summary.queryByText('99 activities')).toBeNull();
});

it.each(['Run now', 'Import newer export'])(
  'refreshes statistics and both histories after %s finishes between polls',
  async (action) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    if (action === 'Import newer export')
      connection = { ...connection, kind: 'csv', connector: 'csv' };
    const { user, queryClient, router } = mountAt('/sources/c1');
    const fed = await screen.findByRole('region', { name: 'What it fed' });
    await within(fed).findByText('20');
    // Keep both history variants cached, as when returning from the Runs tab.
    queryClient.setQueryDefaults(['connection-runs'], { gcTime: Infinity });
    queryClient.setQueryData(['connection-runs', 'c1', false], {
      pages: [{ runs: [] }],
      pageParams: [undefined],
    });
    if (action === 'Import newer export') {
      await act(() =>
        router.navigate({ to: '/sources/$id', params: { id: 'c1' }, search: { tab: 'settings' } }),
      );
      await user.type(await screen.findByLabelText('Import path'), '/imports/new.csv');
    }
    await user.click(await screen.findByRole('button', { name: action }));
    await screen.findByText(/Run queued\.|Import queued/);
    const beforeRuns = runReads;
    connection = {
      ...connection,
      identityCount: 30,
      lastRun: {
        kind: 'backfill',
        status: 'succeeded',
        startedAt: at,
        finishedAt: '2026-10-22T09:01:00Z',
      },
    };
    accounts = 30;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await waitFor(() =>
      expect(queryClient.getQueryState(['connection-runs', 'c1', false])?.isInvalidated).toBe(true),
    );
    if (action === 'Import newer export')
      await act(() => router.navigate({ to: '/sources/$id', params: { id: 'c1' } }));
    const more = await screen.findByText('Source details and activity');
    if (!more.closest('details')?.open) await user.click(more);
    expect(
      await within(screen.getByRole('region', { name: 'What it fed' })).findByText('30'),
    ).toBeVisible();
    expect(statsReads).toBeGreaterThan(1);
    expect(runReads).toBeGreaterThan(beforeRuns);
  },
);

it('keeps export explanations in documented tooltips and provides connect and pin controls', async () => {
  const warning =
    'Standard Slack exports carry no email addresses. Add the Slack connector and consult deploy/slack-manifest.yaml.';
  connection = {
    ...connection,
    kind: 'slack-export',
    connector: 'slack-export',
    lastVerify: {
      ok: false,
      message: 'Workspace mismatch. Fix the pin — run ocmgr connection update c1',
      checkedAt: at,
      details: {
        warning,
        teamId: 'TNEW',
        configuredTeamId: 'TOLD',
        teamIdMatches: false,
        emails: false,
      },
    },
  };
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Last recorded check' });
  expect(document.body).not.toHaveTextContent(warning);
  expect(document.body).not.toHaveTextContent('Fix the pin');
  const status = screen.getByText('Workspace pin mismatch');
  await user.hover(status);
  const tip = await screen.findByRole('dialog', { name: 'Workspace pin mismatch' });
  expect(within(tip).getByRole('link', { name: /Learn more/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/sources/slack#add-an-export-for-history',
  );
  expect(tip).toHaveTextContent('reported workspace');
  expect(document.body).not.toHaveTextContent('ocmgr connection');
  expect(screen.getByRole('button', { name: 'Re-pin to TNEW' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Connect Slack' })).toHaveAttribute(
    'href',
    '/sources/connect/slack',
  );
});

/** theme.css puts a direct `h3` in the left lane, and everything else in the right one. */
it.each([
  ['/sources/c1', ['Last recorded check', 'Latest import']],
  ['/sources/c1?tab=settings', ['Connection', 'Last recorded check']],
])('keeps the section headings of %s beside their content', async (path, titles) => {
  mountAt(path);
  for (const title of titles) {
    const heading = await screen.findByRole('heading', { name: title, level: 3 });
    expect(heading.parentElement).toBe(screen.getByRole('region', { name: title }));
  }
});

it('lets an owner repair Slack webhook authentication without replacing its OAuth token', async () => {
  let patch: unknown;
  server.use(
    http.patch('/v1/connections/:id', async ({ request }) => {
      patch = await request.json();
      return HttpResponse.json({ id: 'c1' });
    }),
  );
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const field = await screen.findByLabelText('Slack signing secret');
  const save = screen.getByRole('button', { name: 'Save signing secret' });
  expect(save).toBeDisabled();
  await user.type(field, 'synthetic-signing-secret');
  await user.click(save);
  await screen.findByText('Signing secret saved. Prepare the webhook URL next.');
  expect(patch).toEqual({ credentials: { signingSecret: 'synthetic-signing-secret' } });
  expect(field).toHaveValue('');
  expect(save).toBeDisabled();
  expect(
    JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain('synthetic-signing-secret');
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('synthetic-signing-secret');
});

it('keeps a failed signing-secret save retryable and never reports it as saved', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        { error: { code: 'UNAVAILABLE', message: 'Vault unavailable' } },
        { status: 503 },
      ),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const field = await screen.findByLabelText('Slack signing secret');
  await user.type(field, 'synthetic-signing-secret');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  await screen.findByText('Could not save the signing secret. Check connection access and retry.');
  expect(field).toHaveValue('synthetic-signing-secret');
  expect(screen.queryByText('Signing secret saved. Prepare the webhook URL next.')).toBeNull();
});

it('saves the signing secret without the whitespace it validated without', async () => {
  let patch: unknown;
  server.use(
    http.patch('/v1/connections/:id', async ({ request }) => {
      patch = await request.json();
      return HttpResponse.json({ id: 'c1' });
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByLabelText('Slack signing secret'), ' abc ');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  await screen.findByText('Signing secret saved. Prepare the webhook URL next.');
  expect(patch).toEqual({ credentials: { signingSecret: 'abc' } });
});

it('does not cache or display a failed response that echoes the signing secret', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        {
          error: {
            code: 'UNAVAILABLE',
            message: 'Rejected synthetic-signing-secret',
            hint: 'Retry synthetic-signing-secret',
          },
        },
        { status: 503 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByLabelText('Slack signing secret'), 'synthetic-signing-secret');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  await screen.findByText('Could not save the signing secret. Check connection access and retry.');
  expect(screen.getByRole('alert')).not.toHaveTextContent('synthetic-signing-secret');
  for (const mutation of queryClient.getMutationCache().getAll()) {
    expect(mutation.state.error?.message).not.toContain('synthetic-signing-secret');
    expect(JSON.stringify(mutation.state)).not.toContain('synthetic-signing-secret');
  }
});

it('does not offer signing-secret changes to a member', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Connection' });
  expect(screen.queryByLabelText('Slack signing secret')).toBeNull();
});

it('opens an archived Judgment bookmark with its historical check and Matching settings', async () => {
  connection = { ...connection, kind: 'enrichment', connector: 'judgment', status: 'disconnected' };
  mountAt('/sources/c1?tab=settings');
  expect(await screen.findByRole('heading', { name: 'Judgment has been archived' })).toBeVisible();
  expect(screen.getByText(/Last recorded check/)).toBeVisible();
  expect(screen.getByRole('link', { name: /Matching settings/ })).toHaveAttribute(
    'href',
    '/settings?section=matching',
  );
  expect(screen.queryByText('Replace token')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Verify now' })).toBeNull();
});

it('edits a Calendly personal token without offering the OAuth redirect', async () => {
  connection = {
    ...connection,
    kind: 'generic',
    connector: 'piece:calendly',
    authKind: 'secret',
    status: 'needs_reauth',
  };
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        kind: 'piece:calendly',
        inputs: [{ name: 'apiKey', label: 'Calendly personal access token', kind: 'secret' }],
        auth: { kind: 'secret' },
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Calendly personal access token');
  expect(input).toHaveAttribute('type', 'password');
  expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
  await user.type(input, 'fixture-only');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Token verified');
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/c1')?.body,
  ).toEqual({ credentials: { apiKey: 'fixture-only' } });
  expect(input).toHaveValue('');
});

it('adds only the Public API token to a Segment destination and verifies the connection', async () => {
  connection = {
    ...connection,
    kind: 'generic',
    connector: 'segment',
    direction: 'sink',
    authKind: 'secret',
  };
  server.use(
    http.get('/v1/connectors/segment', () =>
      HttpResponse.json({
        kind: 'segment',
        inputs: [
          { name: 'writeKey', label: 'Source write key', kind: 'secret', required: true },
          {
            name: 'publicApiToken',
            label: 'Public API token (needed to delete people)',
            kind: 'secret',
            required: false,
          },
        ],
        auth: { kind: 'secret' },
      }),
    ),
  );
  const { user } = mountAt('/destinations/connections/c1?tab=settings');
  const section = within(await screen.findByRole('region', { name: 'Credential' }));
  const input = section.getByLabelText(/Public API token/);
  expect(input).toHaveAttribute('type', 'password');
  expect(section.getByText(/verify the sink again/)).toBeVisible();
  await user.type(input, 'fixture-only');
  await user.click(section.getByRole('button', { name: 'Save and verify' }));
  await section.findByText('Token verified');
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/c1')?.body,
  ).toEqual({
    credentials: { publicApiToken: 'fixture-only' },
  });
  expect(recorded).toContainEqual(
    expect.objectContaining({ method: 'POST', path: '/v1/connections/c1/verify' }),
  );
  expect(input).toHaveValue('');
});

it.each(['oauth2', 'cimd', 'secret', 'none', 'apollo'])(
  'offers the saved enrichment repair for %s',
  async (auth) => {
    const oauth = auth === 'oauth2' || auth === 'cimd';
    const provider = auth === 'apollo' ? 'apollo' : 'mcp';
    connection = {
      ...connection,
      kind: 'enrichment',
      connector: 'enrichment',
      provider,
      status: 'needs_reauth',
      authKind: oauth ? 'oauth2' : 'secret',
      health: {
        state: 'attention',
        reason: 'reconnect_required',
        fix: { action: oauth ? 'reconnect' : auth === 'none' ? 'verify' : 'replace_token' },
      },
    };
    server.use(
      http.get('/v1/connections/:id', () =>
        HttpResponse.json({
          config: provider === 'mcp' ? { provider, auth } : { provider },
          credentials: [],
        }),
      ),
      http.get('/v1/connectors/:kind', () =>
        HttpResponse.json({
          kind: 'enrichment',
          inputs: [{ name: 'apiKey', label: 'Provider API key', kind: 'secret' }],
          auth: { kind: 'secret' },
        }),
      ),
    );
    const { user } = mountAt('/sources/c1?tab=settings');
    if (oauth) {
      for (const link of await screen.findAllByRole('link', { name: 'Reconnect' }))
        expect(link).toHaveAttribute(
          'href',
          '/connect/enrichment/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
        );
      expect(screen.queryByLabelText('Provider API key')).toBeNull();
    } else {
      if (auth === 'none') {
        await user.click(await screen.findByRole('button', { name: 'Verify now' }));
        expect(screen.queryByLabelText('Provider API key')).toBeNull();
      } else {
        await user.type(await screen.findByLabelText('Provider API key'), 'fixture-key');
        await user.click(screen.getByRole('button', { name: 'Save and verify' }));
        expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
          credentials: { apiKey: 'fixture-key' },
        });
      }
      await waitFor(() =>
        expect(recorded.some((r) => r.path === '/v1/connections/c1/verify')).toBe(true),
      );
      expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
    }
  },
);
