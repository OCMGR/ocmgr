import { act, screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Connection, Json200 } from '../src/api/client.js';
import { reconnectHref } from '../src/lib/source-catalogue.js';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

// Match the shared Tooltip tests: jsdom retains pointer modality across focus().
function keyboardFocus(node: HTMLElement) {
  const matches = node.matches.bind(node);
  vi.spyOn(node, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => node.focus());
}
const at = new Date().toISOString();
const { teamId: _team, ...slackBase } = SOURCE_FIXTURES[0] as Connection;
const slack: Connection = {
  ...slackBase,
  health: { state: 'attention', reason: 'email_scope_missing', fix: { action: 'grant_scope' } },
  runs7d: { total: 12, failed: 1 },
  identityCount: 1543,
  matching: { verifiedEmailAccounts: 0, share: 0, reason: 'no_email_scope' },
  lastEventAt: at,
  lastVerify: {
    ok: true,
    message: 'Connected',
    checkedAt: at,
    details: {
      scopes: ['users:read', 'channels:read'],
      emailScope: false,
      chatWrite: false,
      imWrite: false,
      teamId: 'T0123',
      configuredTeamId: null,
    },
  },
};
const stats: Json200<'get_connection_stats'> = {
  connectionId: slack.id,
  since: at,
  computedAt: at,
  accounts: 1500,
  linked: { accounts: 1000, share: 2 / 3 },
  review: { open: 212, created: 300, workspaceOpen: 408 },
  contributions30d: 0,
  historyEnabled: false,
};
const runs: Json200<'list_connection_runs'> = {
  runs: [
    {
      id: 'run-1',
      kind: 'poll',
      status: 'succeeded',
      startedAt: '2026-10-21T20:00:00Z',
      finishedAt: '2026-10-21T20:00:41Z',
      pages: 3,
      counts: { identitiesRead: 1543, identitiesCreated: 6 },
    },
  ],
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [slack] })),
    http.get('/v1/connections/:id/stats', () => HttpResponse.json(stats)),
    http.get('/v1/connections/:id/runs', () => HttpResponse.json(runs)),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: slack.id, config: { history: false } }),
    ),
  );
});

it.each([
  ['', 'Overview'],
  ['?tab=runs', 'Runs'],
  ['?tab=intake', 'Intake log'],
  ['?tab=settings&team=true', 'Settings'],
])('marks only the current source tab for /sources/c1%s', async (search, label) => {
  mountAt(`/sources/c1${search}`);
  const nav = await screen.findByRole('navigation', { name: 'Source sections' });
  expect(within(nav).getByRole('link', { current: 'page' })).toHaveAccessibleName(label);
});

it.each([
  ['circle', 'Presence snapshot'],
  ['piece:posthog', 'Presence push'],
])('labels %s presence runs by their collection method', async (kind, label) => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({ connections: [{ ...slack, kind, connector: kind }] }),
    ),
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [{ ...runs.runs[0], kind: 'presence', counts: { people: 1 } }],
      }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(await within(recent).findByText(`${label} · succeeded`)).toBeVisible();
  expect(within(recent).getByText('3 pages · 1 person seen')).toBeVisible();
});

it('says when a run left out activity from accounts it could not read', async () => {
  server.use(
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [
          {
            ...runs.runs[0],
            kind: 'webhook',
            pages: 1,
            counts: { unclassifiedActors: 2 },
            warnings: ['Slack: activity was left out.'],
          },
        ],
      }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(
    await within(recent).findByText('1 page · 2 unreadable accounts, activity left out'),
  ).toBeVisible();
});

it('says when a run left out optional collection', async () => {
  server.use(
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [
          {
            ...runs.runs[0],
            kind: 'poll',
            pages: 1,
            counts: { optionalSkips: 2 },
            warnings: ['This run left out some optional collection.'],
          },
        ],
      }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(await within(recent).findByText('1 page · 2 optional reads left out')).toBeVisible();
});

it('reports CSV labels skipped for lack of a matching profile in run history', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({ connections: [{ ...slack, kind: 'csv', connector: 'csv' }] }),
    ),
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [{ ...runs.runs[0], kind: 'backfill', pages: 2, counts: { skippedLabels: 3 } }],
      }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(
    await within(recent).findByText('2 pages · 3 labels skipped (no matching profile)'),
  ).toBeVisible();
});

it('explains skipped team tags in run history', async () => {
  server.use(
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({
        runs: [{ ...runs.runs[0], counts: { reservedTeamTags: 2 } }],
      }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(
    await within(recent).findByText(
      '2 reserved team tags skipped. A workspace admin can assign the team tag.',
    ),
  ).toBeVisible();
});

it('labels the Circle presence fallback when run history is unavailable', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...slack,
            kind: 'circle',
            connector: 'circle',
            lastRun: {
              id: 'presence-fallback',
              kind: 'presence',
              status: 'succeeded',
              startedAt: at,
              finishedAt: at,
            },
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({ error: { code: 'NOT_FOUND', message: 'Unavailable' } }, { status: 404 }),
    ),
  );
  mountAt('/sources/c1');
  const recent = await screen.findByRole('region', { name: 'Recent runs' });
  expect(await within(recent).findByText('Presence snapshot · succeeded')).toBeVisible();
});

it('groups attention first and reads runs, matching and last event from the server', async () => {
  const healthy = {
    ...slack,
    id: 'healthy',
    name: 'A healthy source',
    health: { state: 'healthy' },
    matching: { verifiedEmailAccounts: 100, share: 0.92 },
    runs7d: { total: 1, failed: 0 },
  };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [healthy, slack] })),
  );
  const { user } = mountAt('/sources');
  const row = await screen.findByTestId('source-c1');
  expect(screen.getAllByTestId(/^source-/).map((r) => r.getAttribute('data-testid'))).toEqual([
    'source-c1',
    'source-healthy',
  ]);
  expect(row).toHaveTextContent('12 runs · 1 failed');
  expect(within(row).queryByRole('img', { name: /Daily runs and failures/ })).toBeNull();
  expect(row).toHaveTextContent('0%');
  expect(row).toHaveTextContent('no email scope');
  expect(within(row).getByRole('link', { name: 'Grant email scope' })).toHaveAttribute(
    'href',
    '/connect/slack/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
  );
  await user.click(screen.getByRole('button', { name: /Needs attention/ }));
  expect(screen.queryByTestId('source-healthy')).toBeNull();
});

it('does not treat an in-progress import as a new event', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ ...slack, health: { state: 'ingesting' }, lastEventAt: null }],
      }),
    ),
  );
  mountAt('/sources');
  const row = await screen.findByTestId('source-c1');
  expect(row).toHaveTextContent('never');
  expect(screen.getByText('Latest event').parentElement).toHaveTextContent('—');
});

it('shows seven daily run bars, including quiet days, and gives keyboard users exact counts', async () => {
  const days = [2, 0, 1, 4, 0, 2, 3].map((total, i) => ({
    startedAt: new Date(Date.UTC(2026, 9, 13 + i, 12)).toISOString(),
    total,
    failed: i === 3 ? 1 : 0,
  }));
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ ...slack, runs7d: { ...slack.runs7d, days } }],
      }),
    ),
  );
  mountAt('/sources');
  const row = await screen.findByTestId('source-c1');
  const chart = within(row).getByRole('img', { name: /Daily runs and failures/ });
  expect(chart.children).toHaveLength(7);
  expect(row).toHaveTextContent('12 runs · 1 failed');
  keyboardFocus(chart);
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip).toHaveTextContent('12:00 UTC');
  expect(tooltip).toHaveTextContent('2026-10-14');
  expect(tooltip).toHaveTextContent('0 runs · 0 failed');
  expect(tooltip).toHaveTextContent('4 runs · 1 failed');
  expect(tooltip).toHaveTextContent('2026-10-19');
});

it('verifies every filtered source even if an earlier check fails', async () => {
  const ids: string[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          slack,
          { ...slack, id: 'c2', name: 'Second' },
          { ...slack, id: 'c3', kind: 'csv', connector: 'csv' },
        ],
      }),
    ),
    http.post('/v1/connections/:id/verify', ({ params }) => {
      ids.push(String(params.id));
      return params.id === 'c1'
        ? HttpResponse.json(
            { error: { code: 'CONNECTOR', message: 'First failed' } },
            { status: 502 },
          )
        : HttpResponse.json({ ok: true, details: {}, message: 'OK' });
    }),
  );
  const { user } = mountAt('/sources');
  await screen.findByTestId('source-c1');
  const filter = screen.getByRole('combobox', { name: 'Filter' });
  await user.click(screen.getByText('Filter'));
  expect(filter).toHaveFocus();
  await user.selectOptions(filter, 'slack');
  await user.click(screen.getByRole('button', { name: 'Verify all' }));
  await waitFor(() => expect(ids).toEqual(['c2', 'c1']));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Check the Slack bot token');
  expect(alert).not.toHaveTextContent('First failed');
});

it('has one connect action when empty and clears filters when filtered empty', async () => {
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
  const empty = mountAt('/sources');
  expect(await screen.findByText('Nothing is connected yet.')).toBeVisible();
  expect(screen.getAllByRole('link', { name: 'Connect a source' })).toHaveLength(1);
  expect(document.body).not.toHaveTextContent('ocmgr connection');
  empty.unmount();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({ connections: [{ ...slack, health: { state: 'healthy' } }] }),
    ),
  );
  const { user } = mountAt('/sources');
  await screen.findByTestId('source-c1');
  await user.click(screen.getByRole('button', { name: /Needs attention/ }));
  expect(screen.getByText('No sources match these filters.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.getByTestId('source-c1')).toBeVisible();
});

it.each(['/sources', '/sources/c1'])(
  'renders skeletons and a retryable database error on %s',
  async (path) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.get('/v1/connections', async () => {
        await pending;
        return HttpResponse.json(
          { error: { code: 'DATABASE', message: 'Database unavailable' } },
          { status: 503 },
        );
      }),
    );
    const { user } = mountAt(path);
    try {
      await screen.findAllByLabelText('Loading source');
    } finally {
      finish();
    }
    const alerts = await screen.findAllByRole('alert');
    expect(
      alerts.some((a) =>
        a.textContent?.includes(
          path === '/sources' ? "Couldn't load sources" : "Can't reach the database",
        ),
      ),
    ).toBe(true);
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [slack] })));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('link', {
        name: path === '/sources' ? 'Slack' : 'Slack setup guide ↗',
      }),
    ).toBeVisible();
  },
);

it('opens list tooltips on hover and focus and keeps row/menu keyboard navigation', async () => {
  const { user, router } = mountAt('/sources');
  await screen.findByTestId('source-c1');
  const matching = screen.getByText('Matching');
  await user.hover(matching);
  expect(
    await screen.findByText(/Share of this source's accounts with a verified email/),
  ).toBeVisible();
  await user.unhover(matching);
  keyboardFocus(matching);
  expect(await screen.findByRole('link', { name: /Learn more →/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/members/matching#proof-the-deterministic-tier',
  );
  await user.keyboard('{Escape}');
  const actions = screen.getByRole('button', { name: 'Actions for Slack' });
  actions.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('menuitem', { name: 'Verify' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(actions).toHaveFocus();
  screen.getByRole('link', { name: 'Slack' }).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c1'));
});

it('forwards an OAuth return and verifies exactly once', async () => {
  const { router } = mountAt('/sources?connected=c1');
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c1'));
  await waitFor(() =>
    expect(
      recorded.filter((r) => r.method === 'POST' && r.path === '/v1/connections/c1/verify'),
    ).toHaveLength(1),
  );
});

it('uses community-only figures and current run counts without rendering provider instructions', async () => {
  mountAt('/sources/c1');
  const fed = await screen.findByRole('region', { name: 'What it fed' });
  expect(await within(fed).findByText('1,500')).toBeVisible();
  expect(within(fed).getByText('67%')).toBeVisible();
  expect(within(fed).getByRole('link', { name: 'of 408 open, team excluded →' })).toHaveAttribute(
    'href',
    '/review',
  );
  expect(await screen.findByText('3 pages · 1,543 accounts read · 6 new')).toBeVisible();
  expect(screen.getByText('41s')).toBeVisible();
  expect(screen.getByText('3 capabilities missing')).toBeVisible();
  expect(screen.getByText('Channel joins · history off')).toBeVisible();
  for (const label of [
    'Grant email scope',
    'Grant chat:write',
    'Grant im:write',
    'Pin to workspace T0123',
  ])
    expect(screen.getByRole('button', { name: label })).toBeVisible();
  expect(reconnectHref(slack)).toBe(
    '/connect/slack/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
  );
});

it('pins through PATCH then verifies and requires confirmation before re-pinning', async () => {
  const page = mountAt('/sources/c1');
  await page.user.click(await screen.findByRole('button', { name: 'Pin to workspace T0123' }));
  await waitFor(() =>
    expect(
      recorded.some(
        (r) =>
          r.method === 'PATCH' &&
          r.path === '/v1/connections/c1' &&
          JSON.stringify(r.body) === '{"config":{"teamId":"T0123"}}',
      ),
    ).toBe(true),
  );
  await waitFor(() =>
    expect(
      recorded.some((r) => r.method === 'POST' && r.path === '/v1/connections/c1/verify'),
    ).toBe(true),
  );
  page.unmount();
  reset();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...slack,
            lastVerify: {
              ...slack.lastVerify,
              details: {
                ...slack.lastVerify?.details,
                configuredTeamId: 'T0999',
                teamIdMatches: false,
              },
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Re-pin to T0123' }));
  expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(0);
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('Change this connection from T0999 to T0123?');
  await user.click(within(dialog).getByRole('button', { name: 'Re-pin to T0123' }));
  await waitFor(() => expect(recorded.some((r) => r.method === 'PATCH')).toBe(true));
});

it('says that live Slack messages still count while channel history is off', async () => {
  mountAt('/sources/c1');
  const status = await screen.findByText('Channel joins · history off');
  keyboardFocus(within(status.closest('li') as HTMLElement).getByText('Activity'));
  expect(
    await screen.findByText(
      /past Slack messages aren't imported\. New messages in the selected public channels still count if Slack sends live events/,
    ),
  ).toBeVisible();
  keyboardFocus(screen.getByText('Contributions, 30 days'));
  expect(
    await screen.findByText(/live events and anything already imported still count/),
  ).toBeVisible();
});

it('updates the checklist from Verify now, and exposes tooltips through keyboard focus', async () => {
  const { user, queryClient } = mountAt('/sources/c1');
  const grant = await screen.findByRole('button', { name: 'Grant email scope' });
  await user.hover(grant);
  expect(await screen.findByText(/Reconnects Slack with users:read.email/)).toBeVisible();
  await user.unhover(grant);
  keyboardFocus(grant);
  expect(await screen.findByRole('link', { name: /Learn more →/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/sources/slack#missing-the-email-scope-so-these-accounts-cannot-match-by-address',
  );
  await user.keyboard('{Escape}');
  const verified = {
    ok: true,
    message: 'Ready',
    details: { ...slack.lastVerify?.details, emailScope: true, chatWrite: true, imWrite: true },
  };
  server.use(
    http.post('/v1/connections/:id/verify', () => HttpResponse.json(verified)),
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { ...slack, lastVerify: { ...verified, checkedAt: new Date().toISOString() } },
        ],
      }),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Verify now' }));
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Grant email scope' })).toBeNull(),
  );
  expect(screen.getByText(/Addresses read/)).toBeVisible();
  // A subsequent credential edit clears verification in the connection list.
  const { lastVerify: _, ...unchecked } = slack;
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [unchecked] })));
  await act(() => queryClient.invalidateQueries({ queryKey: ['connections'] }));
  expect(await screen.findByText('Not checked yet')).toBeVisible();
  expect(screen.queryByText(/Addresses read/)).toBeNull();
});

it('opens the stale-manifest token form and submits the configuration token to the API', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...slack,
            lastVerify: {
              ...slack.lastVerify,
              details: { ...slack.lastVerify?.details, manifestStale: true },
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Grant chat:write' }));
  const dialog = screen.getByRole('dialog');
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

it('disables grants for members and does not fetch admin config', async () => {
  setAuth({ role: 'member' });
  const { user } = mountAt('/sources/c1');
  const button = await screen.findByRole('button', { name: 'Grant email scope' });
  expect(button).toBeDisabled();
  keyboardFocus(button.closest('[aria-disabled="true"]') as HTMLElement);
  expect(await screen.findByText('Ask a workspace owner to reconnect Slack.')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Pin to workspace/ })).toBeNull();
  expect(recorded.some((r) => r.path === '/v1/connections/c1' && r.method === 'GET')).toBe(false);
  await user.keyboard('{Escape}');
});

it('handles absent source, never-checked capabilities and zero-account figures', async () => {
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
  const empty = mountAt('/sources/c1');
  expect(await screen.findByText(/No source with this id/)).toBeVisible();
  empty.unmount();
  const { lastVerify: _, ...unchecked } = slack;
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [unchecked] })),
    http.get('/v1/connections/:id/stats', () => HttpResponse.json({ ...stats, accounts: 0 })),
    http.get('/v1/connections/:id/runs', () => HttpResponse.json({ runs: [] })),
  );
  mountAt('/sources/c1');
  expect(await screen.findByText('Not checked yet')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Grant email scope' })).toBeNull();
  expect(await screen.findByText('nothing read yet')).toBeVisible();
  expect(
    within(screen.getByRole('region', { name: 'What it fed' })).getAllByText('—'),
  ).toHaveLength(4);
  expect(await screen.findByText('No runs yet.')).toBeVisible();
});

it('shows contributions added by hand although that source has no accounts', async () => {
  const manual = { ...slack, kind: 'generic', name: 'Manual', identityCount: 0 };
  delete manual.connector;
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [manual] })),
    http.get('/v1/connections/:id/stats', () =>
      HttpResponse.json({
        ...stats,
        accounts: 0,
        linked: { accounts: 0, share: null },
        review: { open: 0, created: 0, workspaceOpen: 0 },
        contributions30d: 37,
        historyEnabled: null,
      }),
    ),
  );
  mountAt('/sources/c1');
  const fed = await screen.findByRole('region', { name: 'What it fed' });
  expect(await within(fed).findByText('37')).toBeVisible();
  expect(within(fed).queryByText('nothing read yet')).toBeNull();
});

it('keeps neighboring regions when stats/runs fail and retries them', async () => {
  server.use(
    http.get('/v1/connections/:id/stats', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'Unavailable' } }, { status: 503 }),
    ),
    http.get('/v1/connections/:id/runs', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'Unavailable' } }, { status: 503 }),
    ),
  );
  const { user } = mountAt('/sources/c1');
  const fed = await screen.findByRole('region', { name: 'What it fed' });
  await within(fed).findByRole('alert');
  expect(screen.getByRole('button', { name: 'Grant email scope' })).toBeVisible();
  server.use(http.get('/v1/connections/:id/stats', () => HttpResponse.json(stats)));
  await user.click(within(fed).getByRole('button', { name: 'Try again' }));
  expect(await within(fed).findByText('1,500')).toBeVisible();
  expect(
    within(screen.getByRole('region', { name: 'Recent runs' })).getByRole('alert'),
  ).toHaveTextContent('Couldn’t load runs');
});

it('shows aggregate skeletons while their requests are pending', async () => {
  server.use(
    http.get('/v1/connections/:id/stats', async () => {
      await delay(300);
      return HttpResponse.json(stats);
    }),
    http.get('/v1/connections/:id/runs', async () => {
      await delay(300);
      return HttpResponse.json(runs);
    }),
  );
  mountAt('/sources/c1');
  expect(await screen.findByLabelText('Loading Accounts')).toBeVisible();
  expect(screen.getAllByLabelText('Loading run')).toHaveLength(4);
  await screen.findByText('1,500');
});

it('paginates the Runs tab with the API cursor', async () => {
  const cursors: (string | null)[] = [];
  server.use(
    http.get('/v1/connections/:id/runs', ({ request }) => {
      const cursor = new URL(request.url).searchParams.get('cursor');
      cursors.push(cursor);
      return HttpResponse.json(
        cursor
          ? { runs: [{ ...runs.runs[0], id: 'run-2', kind: 'import' }] }
          : { ...runs, nextCursor: 'next-page' },
      );
    }),
  );
  const { user } = mountAt('/sources/c1?tab=runs');
  await user.click(await screen.findByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Import · succeeded')).toBeVisible();
  expect(cursors).toEqual([null, 'next-page']);
});

it('imports a newer file by saving its path then resetting the backfill cursor', async () => {
  const calls: { method: string; body: unknown }[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({ connections: [{ ...slack, kind: 'csv', connector: 'csv' }] }),
    ),
    http.patch('/v1/connections/:id', async ({ request }) => {
      calls.push({ method: 'PATCH', body: await request.json() });
      return HttpResponse.json({ id: 'c1' });
    }),
    http.post('/v1/connections/:id/backfill', async ({ request }) => {
      calls.push({ method: 'POST', body: await request.json() });
      return HttpResponse.json({ status: 'enqueued' });
    }),
  );
  const { user, router } = mountAt('/sources');
  await user.click(await screen.findByRole('button', { name: 'Actions for Slack' }));
  await user.click(screen.getByRole('menuitem', { name: 'Import newer export' }));
  await waitFor(() => expect(router.state.location.href).toBe('/sources/c1?tab=settings'));
  await user.type(await screen.findByLabelText('Import path'), '/imports/new.csv');
  await user.click(screen.getByRole('button', { name: 'Import newer export' }));
  expect(await screen.findByText('Run queued.')).toBeVisible();
  expect(calls).toEqual([
    {
      method: 'PATCH',
      body: { config: { path: '/imports/new.csv' }, expected: { config: { path: null } } },
    },
    { method: 'POST', body: { cursor: null } },
  ]);
});

it('saves a replacement token then verifies it without displaying it', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...slack,
            authKind: 'token',
            health: {
              state: 'attention',
              reason: 'email_scope_missing',
              fix: { action: 'replace_token' },
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByLabelText('New bot token'), 'test-bot-token');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  expect(await screen.findByText('Token verified')).toBeVisible();
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    credentials: { token: 'test-bot-token' },
  });
  expect(recorded.some((r) => r.method === 'POST' && r.path.endsWith('/verify'))).toBe(true);
  expect(screen.getByLabelText('New bot token')).toHaveValue('');
});

it('changes presence through the existing configure API', async () => {
  server.use(
    http.post('/v1/presence/sources', async ({ request }) => {
      const body = await request.json();
      recorded.push({
        method: 'POST',
        path: '/v1/presence/sources',
        search: new URLSearchParams(),
        body,
      });
      return HttpResponse.json({ ok: true });
    }),
  );
  const { user } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('switch', { name: 'Accept presence imports' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.path === '/v1/presence/sources')?.body).toEqual({
      connectionId: 'c1',
      enabled: true,
    }),
  );
});
