import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import type { Connection } from '../src/api/client.js';
import { sourceHealth } from '../src/lib/source-health.js';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';
import { completedCsv as csv, SOURCE_FIXTURES } from './source-fixtures.js';

it('shows the last successful CSV import in the list, summary and settings', async () => {
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [csv] })));
  const { user } = mountAt('/sources');
  const row = await screen.findByTestId('source-c-csv');
  expect(row).toHaveTextContent('Last imported 3d ago');
  expect(row).not.toHaveTextContent('No recent data');
  expect(screen.getByRole('link', { name: 'Sources' }).querySelector('.bg-healthy')).not.toBeNull();
  await user.click(within(row).getByRole('link', { name: csv.name }));
  expect(await screen.findByTestId('source-summary')).toHaveTextContent('Last imported 3d ago');
  const sections = await screen.findByRole('navigation', { name: 'Source sections' });
  await user.click(within(sections).getByRole('link', { name: 'Settings' }));
  const settings = await screen.findByRole('region', { name: 'Connection' });
  expect(settings).toHaveTextContent('Last imported 3d ago');
  expect(screen.queryByText('No recent data')).toBeNull();
});

it('labels completed Slack history imports in the list and on the source page', async () => {
  const history = {
    ...csv,
    id: 'history',
    kind: 'slack-export',
    connector: 'slack-export',
    name: 'Slack history',
    browserUpload: false,
  };
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [history] })));
  const { user } = mountAt('/sources');
  const row = await screen.findByTestId('source-history');
  expect(row).toHaveTextContent('Last imported 3d ago');
  await user.click(within(row).getByRole('link', { name: history.name }));
  expect(await screen.findByTestId('source-summary')).toHaveTextContent('Last imported 3d ago');
  expect(screen.queryByText('No recent data')).toBeNull();
});

it('prefers the successful CSV run finish over a stale connection timestamp', () => {
  const lastRun = {
    kind: 'import',
    status: 'succeeded',
    startedAt: '2020-01-01T00:00:00Z',
    finishedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  };
  expect(sourceHealth({ ...csv, lastRun }).sentence).toBe('Last imported 2h ago');
  const { lastSuccessAt: _success, ...withoutSuccess } = csv;
  expect(sourceHealth({ ...withoutSuccess, lastRun }).sentence).toBe('Last imported 2h ago');
  expect(sourceHealth(withoutSuccess).sentence).toBe('Import complete');
});

it.each([
  ['never', 'Never run'],
  ['ingesting', 'Ingesting'],
  ['paused', 'Paused'],
  ['attention', 'Needs attention'],
  ['healthy', 'Healthy'],
] as const)('preserves the %s CSV status even with a prior success', (state, label) => {
  expect(sourceHealth({ ...csv, health: { state } }).sentence).toBe(label);
});

it('keeps server health and import progress accessible', async () => {
  mountAt('/sources');
  await screen.findByTestId('source-c1');
  for (const [id, state] of [
    ['c1', 'healthy'],
    ['c2', 'ingesting'],
    ['c-discourse', 'attention'],
    ['c-generic', 'never'],
  ]) {
    expect(screen.getByTestId(`source-${id}`)).toHaveAttribute('data-state', state);
  }
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '14');
});

/**
 * A write-only connection (Snowflake here; Amplitude, Salesforce and the rest
 * alike) holds the credential a destination writes with and is read from by
 * nothing, so it is not a source: it has no row under Sources, and its page is
 * filed under Destinations, where a legacy /sources link sends it.
 */
it('files a write-only connection under Destinations, not Sources', async () => {
  mountAt('/sources');
  await screen.findByTestId('source-c1');
  expect(screen.queryByTestId('source-c-sink')).toBeNull();
});

it('moves an old source link for a write-only connection to Destinations', async () => {
  mountAt('/sources/c-sink');
  expect(await screen.findByRole('heading', { name: 'Snowflake', level: 1 })).toBeVisible();
  expect(
    within(screen.getByRole('main')).getByRole('link', { name: 'Destinations' }),
  ).toHaveAttribute('href', '/destinations');
  expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'href',
    '/destinations/connections/c-sink',
  );
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
});

it('offers a reconnect beside an attention reason', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: SOURCE_FIXTURES.map((c) =>
          c.id === 'c-discourse' ? { ...c, authKind: 'oauth2' } : c,
        ),
      }),
    ),
  );
  mountAt('/sources');
  const row = await screen.findByTestId('source-c-discourse');
  expect(within(row).getByRole('link', { name: 'Reconnect' })).toHaveAttribute(
    'href',
    '/connect/discourse/start?connection=c-discourse&expected_workspace=ws-1&expected_user=user-1',
  );
  expect(within(row).getByRole('button', { name: 'Actions for Discourse' })).toBeVisible();
});

it('opens the intake log for an unresolved delivery failure', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: SOURCE_FIXTURES.map((c) =>
          c.id === 'c-generic'
            ? {
                ...c,
                health: {
                  state: 'attention',
                  reason: 'delivery_failed',
                  fix: { action: 'open_log' },
                },
              }
            : c,
        ),
      }),
    ),
  );
  mountAt('/sources');
  const row = await screen.findByTestId('source-c-generic');
  expect(within(row).getByRole('link', { name: 'Open intake log' })).toHaveAttribute(
    'href',
    '/sources/c-generic?tab=intake',
  );
});

it('filters intake errors, inspects metadata and payload, and replays with a new receipt', async () => {
  // The legacy drawer address redirects to the page; the log is its second tab.
  const { user } = mountAt('/sources?open=c-generic');
  await user.click(
    within(await screen.findByRole('navigation', { name: 'Source sections' })).getByRole('link', {
      name: 'Intake log',
    }),
  );
  const log = await screen.findByRole('region', { name: 'Intake log' });
  await within(log).findByText('user.created');
  await user.click(within(log).getByRole('button', { name: 'Failed' }));
  await waitFor(() => expect(within(log).queryByText('user.created')).toBeNull());
  await user.click(await within(log).findByRole('button', { name: 'Inspect event inbound-error' }));
  const metadata = await screen.findByRole('region', { name: 'Delivery metadata' });
  expect(within(metadata).getByText('Not recorded')).toBeVisible();
  expect(within(metadata).getByText(/4900/)).toBeVisible();
  await user.click(within(metadata).getByRole('button', { name: 'Replay' }));
  expect(await within(metadata).findByRole('status')).toHaveTextContent('inbound-replay');
  expect(
    recorded.some((r) => r.method === 'POST' && r.path === '/v1/inbound/inbound-error/replay'),
  ).toBe(true);
});

it('re-reads the open delivery when a replay is refused because it was erased', async () => {
  const { user } = mountAt('/sources/c-generic?tab=intake');
  const log = await screen.findByRole('region', { name: 'Intake log' });
  await user.click(await within(log).findByRole('button', { name: 'Inspect event inbound-error' }));
  const metadata = await screen.findByRole('region', { name: 'Delivery metadata' });
  expect(within(metadata).getByText(/4900/)).toBeVisible();
  // Erased between opening it and pressing Replay.
  server.use(
    http.get('/v1/inbound/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        connectionId: 'c-generic',
        providerEventId: 'p-1',
        receivedAt: new Date().toISOString(),
        verified: true,
        status: 'failed',
        redacted: true,
        payloadVisible: false,
        contentType: 'application/json',
      }),
    ),
    http.post('/v1/inbound/:id/replay', () =>
      HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'This delivery was erased.' } },
        { status: 409 },
      ),
    ),
  );
  await user.click(within(metadata).getByRole('button', { name: 'Replay' }));
  expect(
    await within(metadata).findByText('This payload was erased. Replay is unavailable.'),
  ).toBeVisible();
  expect(within(metadata).getByRole('button', { name: 'Replay' })).toBeDisabled();
});

it.each(['legacy', 'current'])(
  'shows the %s capability checklist with per-row fixes',
  async (response) => {
    if (response === 'current') {
      server.use(
        http.get('/v1/connections', () =>
          HttpResponse.json({
            connections: SOURCE_FIXTURES.map((c) =>
              c.id === 'c1'
                ? {
                    ...c,
                    health: {
                      state: 'attention',
                      reason: 'email_scope_missing',
                      fix: { action: 'grant_scope' },
                    },
                  }
                : c,
            ),
          }),
        ),
      );
    }
    mountAt('/sources/c1');
    expect(await screen.findByRole('button', { name: 'Grant email scope' })).toBeVisible();
    expect(screen.queryByTestId('source-attention')).toBeNull();
    const checks = within(screen.getByRole('region', { name: 'What this connection can do' }));
    expect(checks.getByText('Email addresses').closest('li')).toHaveAttribute('data-ok', 'false');
    expect(checks.getByText('Can post to Slack').closest('li')).toHaveAttribute('data-ok', 'true');
    expect(checks.getByText(/paired with the Slack export/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Slack setup guide ↗' })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/sources/slack#connect-the-slack-app',
    );
  },
);

it('runs a source now through the existing backfill route', async () => {
  const runs: string[] = [];
  server.use(
    http.post('/v1/connections/:id/backfill', ({ params }) => {
      runs.push(String(params.id));
      return HttpResponse.json(
        { status: 'enqueued', job_id: crypto.randomUUID() },
        { status: 202 },
      );
    }),
  );
  const { user } = mountAt('/sources/c-hubspot');
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  expect(await screen.findByText('Run queued.')).toBeVisible();
  expect(runs).toEqual(['c-hubspot']);
});

it('offers pause through the existing connection update route', async () => {
  const { user } = mountAt('/sources');
  await user.click(await screen.findByRole('button', { name: 'Actions for Slack' }));
  await user.click(screen.getByRole('menuitem', { name: 'Pause' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.path === '/v1/connections/c1' && r.method === 'PATCH')?.body,
    ).toEqual({ status: 'paused' }),
  );
});

it('shows never for Last event when a failed import has produced no events', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'failed-run',
            kind: 'github',
            connector: 'github',
            direction: 'source',
            name: 'Failed import',
            status: 'active',
            hasCredentials: false,
            createdAt: new Date().toISOString(),
            identityCount: 0,
            lastRun: {
              kind: 'backfill',
              status: 'failed',
              startedAt: new Date().toISOString(),
              error: 'Import failed',
            },
          },
        ],
      }),
    ),
  );
  mountAt('/sources');
  const row = await screen.findByTestId('source-failed-run');
  expect(row).toHaveAttribute('data-state', 'attention');
  expect(row).toHaveTextContent('never');
});

/**
 * `sourceHealth` must handle all five `CONNECTION_STATUSES` from
 * packages/db/src/schema/enums.ts. A source that has stopped must never read
 * as healthy: `SourcesHealth` uses the same `attention` state for the sidebar.
 */
it.each([
  ['active', 'healthy'],
  ['paused', 'paused'],
  ['error', 'attention'],
  ['disconnected', 'attention'],
  ['needs_reauth', 'attention'],
])('answers the %s connection status with the %s state', (status, state) => {
  expect(
    sourceHealth({
      id: 'x',
      kind: 'github',
      connector: 'github',
      name: 'Source',
      direction: 'source',
      hasCredentials: true,
      createdAt: '2026-09-17T09:00:00.000Z',
      identityCount: 1,
      lastSuccessAt: '2026-09-17T09:00:00.000Z',
      status,
    } as Connection).state,
  ).toBe(state);
});

it('does not print a stale successful verify as the reason a source stopped', () => {
  const stopped = {
    id: 'x',
    kind: 'github',
    connector: 'github',
    name: 'Source',
    direction: 'source',
    hasCredentials: true,
    createdAt: '2026-09-17T09:00:00.000Z',
    identityCount: 1,
    status: 'needs_reauth',
    lastVerify: {
      ok: true,
      message: 'Token accepted; 142 users on the first page.',
      details: {},
      checkedAt: '2026-09-17T09:00:00.000Z',
    },
  } as Connection;
  expect(sourceHealth(stopped).sentence).toBe('Reconnect required');
  expect(sourceHealth({ ...stopped, status: 'disconnected' } as Connection).sentence).toBe(
    'Disconnected',
  );
});

/**
 * A sink's connection is refused the way a source's is — an OAuth grant that
 * fails marks it `needs_reauth`, and every sink write through it is held until
 * a reconnect. Status must take precedence over `sink` so failures appear in
 * the attention count, the filter and the sidebar dot.
 */
it.each([
  ['active', 'sink'],
  ['needs_reauth', 'attention'],
  ['disconnected', 'attention'],
])('answers a sink connection that is %s with the %s state', (status, state) => {
  expect(
    sourceHealth({
      id: 'x',
      kind: 'piece:salesforce',
      connector: 'piece:salesforce',
      name: 'Salesforce',
      direction: 'sink',
      hasCredentials: true,
      createdAt: '2026-09-17T09:00:00.000Z',
      identityCount: 0,
      status,
    } as Connection).state,
  ).toBe(state);
});

// The server health state is authoritative even when raw fields disagree.
it.each([
  'healthy',
  'no_recent_data',
  'attention',
  'ingesting',
  'paused',
  'never',
  'sink',
] as const)('reads the server %s state without reinterpreting raw connection fields', (state) => {
  const connection = {
    status: 'error',
    lastVerify: { ok: false, message: 'private diagnostic' },
    health: { state },
  } as Connection;
  expect(sourceHealth(connection).state).toBe(state);
  expect(sourceHealth(connection).sentence).not.toContain('private diagnostic');
});

it('shows unfinished sources but counts only the source needing repair', async () => {
  const connections = [
    { id: 'new', health: { state: 'never', reason: 'setup_incomplete' } },
    { id: 'offline', status: 'disconnected', health: { state: 'never', reason: 'disconnected' } },
    { id: 'broken', health: { state: 'attention', reason: 'run_failed' } },
  ].map((row) => ({ ...SOURCE_FIXTURES.find((c) => c.id === 'c-generic'), ...row }));
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections })));
  const { user } = mountAt('/sources');
  expect(await screen.findByTestId('source-new')).toHaveTextContent('Setup not finished');
  expect(screen.getByTestId('source-offline')).toHaveTextContent('Not connected');
  await user.click(screen.getByRole('button', { name: 'Needs attention 1' }));
  expect(screen.queryByTestId('source-new')).toBeNull();
  expect(screen.queryByTestId('source-offline')).toBeNull();
  expect(screen.getByTestId('source-broken')).toBeVisible();
});

it('uses server attention in the Sources row and sidebar', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            health: {
              state: 'attention',
              reason: 'email_scope_missing',
              fix: { action: 'grant_scope', scopes: ['users:read.email'] },
            },
          },
        ],
      }),
    ),
  );
  mountAt('/sources');
  expect(await screen.findByTestId('source-c1')).toHaveAttribute('data-state', 'attention');
  expect(within(screen.getByTestId('source-c1')).getByText('Needs attention')).toBeVisible();
  await waitFor(() =>
    expect(
      screen.getByRole('link', { name: 'Sources' }).querySelector('.bg-danger'),
    ).not.toBeNull(),
  );
});

it.each(['email_scope_missing', 'reconnect_required', 'disconnected'] as const)(
  'takes a pasted-token %s repair to Settings instead of OAuth',
  async (reason) => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...SOURCE_FIXTURES[0],
              status:
                reason === 'reconnect_required'
                  ? 'needs_reauth'
                  : reason === 'disconnected'
                    ? 'disconnected'
                    : 'active',
              health: { state: 'attention', reason, fix: { action: 'replace_token' } },
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/sources/c1');
    expect(await screen.findByRole('button', { name: 'Replace token' })).toBeVisible();
    expect(screen.queryByTestId('source-attention')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Grant email scope' })).toBeNull();
    if (reason !== 'email_scope_missing') {
      await user.click(screen.getByRole('button', { name: 'Replace token' }));
      expect(await screen.findByLabelText('New bot token')).toBeVisible();
    }
  },
);
