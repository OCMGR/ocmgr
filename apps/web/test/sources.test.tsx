import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { CONNECTOR_FIXTURES, SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(reset);

const CONNECTIONS = ['slack', 'github', 'discourse', 'csv'].map((kind, i) => ({
  id: `c${i + 1}`,
  kind,
  name: `fixture ${kind}`,
  status: 'active',
  internal: false,
  hasCredentials: false,
  createdAt: new Date().toISOString(),
  identityCount: 10,
}));

describe('Sources', () => {
  it.each([
    ['pdl', 'People Data Labs', 1],
    ['apollo', 'Apollo', 2],
    ['mcp', 'MCP provider', 3],
  ])('names %s and shows its enrichment summary', async (provider, name, identityCount) => {
    const at = new Date(Date.now() - 180000).toISOString();
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...CONNECTIONS[0],
              kind: 'enrichment',
              connector: 'enrichment',
              name: 'Enrichment',
              provider,
              identityCount,
              lastRun: { kind: 'import', status: 'succeeded', startedAt: at, finishedAt: at },
            },
          ],
        }),
      ),
    );
    mountAt('/sources');
    const row = await screen.findByTestId('source-c1');
    expect(within(row).getByRole('link', { name: String(name) })).toBeVisible();
    expect(
      within(row).getByText(
        `Last enriched 3m · ${identityCount} ${identityCount === 1 ? 'person' : 'people'}`,
      ),
    ).toBeVisible();
    expect(within(row).queryByText('Never run')).toBeNull();
  });

  it('names an MCP provider by its catalogue mapping', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...CONNECTIONS[0],
              kind: 'enrichment',
              connector: 'enrichment',
              name: 'Enrichment',
              provider: 'mcp',
              providerName: 'Example MCP people and company lookup',
              identityCount: 0,
            },
          ],
        }),
      ),
    );
    mountAt('/sources');
    const row = await screen.findByTestId('source-c1');
    expect(
      within(row).getByRole('link', { name: 'Example MCP people and company lookup' }),
    ).toBeVisible();
    expect(within(row).queryByText('MCP provider')).toBeNull();
  });

  it('explains an enrichment key that has not enriched anyone', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...CONNECTIONS[0],
              kind: 'enrichment',
              connector: 'enrichment',
              provider: 'pdl',
              identityCount: 0,
            },
          ],
        }),
      ),
    );
    mountAt('/sources');
    expect(await screen.findByText('Key stored · nothing enriched yet')).toBeVisible();
    expect(screen.getByRole('link', { name: 'People Data Labs' })).toBeVisible();
  });

  it('names a PDL key and an Apollo key as two rows, each with its own summary', async () => {
    const at = new Date(Date.now() - 180000).toISOString();
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...CONNECTIONS[0],
              id: 'pdl',
              kind: 'enrichment',
              connector: 'enrichment',
              name: 'enrichment',
              provider: 'pdl',
              identityCount: 4,
              lastRun: { kind: 'import', status: 'succeeded', startedAt: at, finishedAt: at },
            },
            {
              ...CONNECTIONS[0],
              id: 'apollo',
              kind: 'enrichment',
              connector: 'enrichment',
              name: 'enrichment',
              provider: 'apollo',
              identityCount: 0,
            },
          ],
        }),
      ),
    );
    mountAt('/sources');
    const pdl = await screen.findByTestId('source-pdl');
    expect(within(pdl).getByRole('link', { name: 'People Data Labs' })).toBeVisible();
    expect(within(pdl).getByText('Last enriched 3m · 4 people')).toBeVisible();
    const apollo = screen.getByTestId('source-apollo');
    expect(within(apollo).getByRole('link', { name: 'Apollo' })).toBeVisible();
    expect(within(apollo).getByText('Key stored · nothing enriched yet')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'enrichment' })).toBeNull();
  });

  it('counts the accounts of the rows it shows, not the provenance rows it hides', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { ...CONNECTIONS[0], identityCount: 30 },
            { ...CONNECTIONS[1], identityCount: 12 },
            // Hidden: hand-added and enriched people are not accounts that came
            // through a source.
            { ...CONNECTIONS[2], id: 'manual', kind: 'self', internal: true, identityCount: 500 },
          ],
        }),
      ),
    );
    mountAt('/sources');
    expect(
      await screen.findByText('2 connected · 42 accounts have come through them'),
    ).toBeVisible();
  });

  it('hides internal rows using the engine flag, including filters and verify-all', async () => {
    const verified: string[] = [];
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { ...CONNECTIONS[0], name: 'manual' },
            ...['manual', 'enrichment:pdl', 'api:clay'].map((name, i) => ({
              ...CONNECTIONS[0],
              id: `internal-${i}`,
              kind: 'self',
              name,
              internal: true,
            })),
          ],
        }),
      ),
      http.post('/v1/connections/:id/verify', ({ params }) => {
        verified.push(String(params.id));
        return HttpResponse.json({ ok: true, message: 'Accepted', details: {} });
      }),
    );
    const { user } = mountAt('/sources');
    expect(await screen.findByRole('link', { name: 'manual' })).toBeVisible();
    expect(screen.queryByTestId('source-internal-0')).toBeNull();
    expect(screen.queryByText('enrichment:pdl')).toBeNull();
    expect(screen.queryByText('api:clay')).toBeNull();
    expect(screen.queryByRole('option', { name: 'self' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Verify all' }));
    await waitFor(() => expect(verified).toEqual(['c1']));
  });

  /*
   * `/v1/presence` answers with the whole `sources` list when no connection
   * is named, so one call serves the page. Each call runs a thirty-day presence
   * scan; fetching per row would multiply that cost by the connection count.
   */
  it('reads presence configuration once for the whole page, not once per source', async () => {
    let calls = 0;
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: CONNECTIONS })),
      http.get('/v1/presence', ({ request }) => {
        calls++;
        expect(new URL(request.url).searchParams.get('connectionId')).toBeNull();
        return HttpResponse.json({
          from: '2026-09-01',
          to: '2026-09-12',
          sources: [
            {
              connectionId: 'c3',
              enabled: true,
              mode: 'discourse',
              host: 'forum.example.com',
              lastSuccessAt: null,
              lastError: null,
              coverage: 'Observed days only',
            },
          ],
          days: [],
        });
      }),
    );
    const { router } = mountAt('/sources/c1?tab=settings');
    await screen.findByText('Community presence');
    await waitFor(() => expect(calls).toBe(1));
    await act(() => router.navigate({ to: '/sources/$id', params: { id: 'c3' } }));
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Collect presence' })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    );
    expect(calls).toBe(1); // The shared response already includes the newly opened source.
  });

  /*
   * `Link` supplies `aria-current`, but the current section also needs the
   * background wash used by `NavItem` to make it visible.
   */
  it('paints Sources as the current section, including after a connection redirect', async () => {
    const home = mountAt('/');
    expect(await screen.findByRole('heading', { name: 'Community checks' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sources' }).className).not.toContain('bg-raised');
    home.unmount();

    const { unmount } = mountAt('/sources');
    expect(await screen.findByRole('heading', { name: 'Sources', level: 1 })).toBeVisible();
    const here = screen.getByRole('link', { name: 'Sources' });
    expect(here.className).toContain('bg-raised');
    expect(here).toHaveAttribute('aria-current', 'page');
    unmount();

    // Every successful OAuth connection lands here, with a parameter.
    mountAt('/sources?connected=c1');
    await screen.findByRole('heading', { name: 'Slack', level: 1 });
    expect(screen.getAllByRole('link', { name: 'Sources' })[0]?.className).toContain('bg-raised');
  });

  /*
   * A screen-specific palette on the shell would change the selected sidebar
   * row's colour. Keep one accent across screens.
   */
  it('keeps one page-level heading on Home and no per-screen palette', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: CONNECTIONS })));
    const { container } = mountAt('/');
    await screen.findByRole('heading', { name: 'Community checks' });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(container.querySelector('.pulse-dashboard')).toBeNull();
    expect(container.querySelector('.reports-shell')).toBeNull();
  });
});

describe('Sources connect links', () => {
  it('targets the fixed connect route for the connection it is on', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [{ ...CONNECTIONS[1], authKind: 'oauth2', connector: 'github' }],
        }),
      ),
    );
    // The legacy drawer address redirects to the source page.
    const { router, user } = mountAt('/sources?open=c2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c2'));
    await user.click(
      within(await screen.findByRole('navigation', { name: 'Source sections' })).getByRole('link', {
        name: 'Settings',
      }),
    );
    const connect = await screen.findByRole('link', { name: 'Reconnect' });
    expect(connect).toHaveAttribute(
      'href',
      '/connect/github/start?connection=c2&expected_workspace=ws-1&expected_user=user-1',
    );
  });

  it('explains a cancelled authorization without echoing the provider’s text', async () => {
    mountAt('/sources?error=access_denied');
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/Authorization was cancelled/)).toBeVisible();
  });
});

describe('Sources webhook menu', () => {
  it.each([
    ['commonroom-compat', 'active', null],
    ['commonroom-compat', 'paused', 'Resume'],
    ['generic', 'active', 'Pause'],
  ] as const)(
    'shows only effective pause controls for %s (%s)',
    async (connector, status, action) => {
      const source = {
        ...CONNECTIONS[0],
        kind: 'generic',
        connector,
        status,
        name: 'Product events',
      };
      server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [source] })));
      for (const path of ['/sources', '/sources/c1']) {
        const { user, unmount } = mountAt(path);
        await user.click(await screen.findByRole('button', { name: 'Actions for Product events' }));
        const toggle = screen.queryByRole('menuitem', { name: /^(Pause|Resume)$/ });
        if (action) expect(toggle).toHaveTextContent(action);
        else expect(toggle).toBeNull();
        if (status === 'paused' && path === '/sources/c1') {
          expect(screen.getByText(/Common Room API pushes still arrive/)).toBeVisible();
        }
        unmount();
      }
    },
  );

  it.each([
    'enrichment',
    'csv',
    'slack-export',
    'piece:reddit',
    'piece:posthog',
    'piece:snowflake',
  ])('omits the menu and panel action for %s', async (kind) => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [{ ...CONNECTIONS[0], kind, connector: kind, name: 'No webhooks' }],
        }),
      ),
      http.get('/v1/connectors', () =>
        HttpResponse.json({ connectors: [{ ...CONNECTOR_FIXTURES[0], kind, webhook: false }] }),
      ),
    );
    const list = mountAt('/sources');
    await list.user.click(await screen.findByRole('button', { name: 'Actions for No webhooks' }));
    expect(screen.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Webhook URL' })).toBeNull();
    list.unmount();

    const { user } = mountAt('/sources/c1');
    await user.click(await screen.findByRole('button', { name: 'Actions for No webhooks' }));
    expect(screen.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
    // Named from the connector list, so that list has answered.
    await screen.findByRole('link', { name: 'Slack setup guide ↗' });
    expect(screen.queryByRole('menuitem', { name: 'Webhook URL' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Get URL' })).toBeNull();
  });

  it.each(['needs_reauth', 'disconnected'])(
    'offers neither Pause nor Resume on a %s connection: only a reconnect activates it',
    async (status) => {
      server.use(
        http.get('/v1/connections', () =>
          HttpResponse.json({
            connections: [{ ...CONNECTIONS[0], status, name: 'Needs reconnecting' }],
          }),
        ),
      );
      const { user } = mountAt('/sources');
      await user.click(
        await screen.findByRole('button', { name: 'Actions for Needs reconnecting' }),
      );
      expect(screen.queryByRole('menuitem', { name: 'Pause' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Resume' })).toBeNull();
    },
  );

  it('offers the item to an owner and neither the item nor the page’s Webhook URL to a member', async () => {
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: SOURCE_FIXTURES })),
    );
    const owner = mountAt('/sources/c-discourse');
    await owner.user.click(await screen.findByRole('button', { name: 'Actions for Discourse' }));
    expect(await screen.findByRole('menuitem', { name: 'Webhook URL' })).toBeVisible();
    await owner.user.click(screen.getByText('Source details and activity'));
    expect(screen.getByRole('button', { name: 'Get URL' })).toBeVisible();
    owner.unmount();

    setAuth({ role: 'member' });
    const member = mountAt('/sources/c-discourse?tab=settings');
    await screen.findByRole('heading', { name: 'Discourse', level: 1 });
    // The connector list has answered, so an absent item is the role deciding
    // and not a query that has not arrived yet.
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'GET' && r.path === '/v1/connectors')).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('button', { name: 'Actions for Discourse' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Webhook URL' })).toBeNull();
    await member.user.click(
      within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
        name: 'Overview',
      }),
    );
    expect(screen.queryByRole('button', { name: 'Get URL' })).toBeNull();
  });

  it('returns to the source list when its webhook confirmation is cancelled', async () => {
    const { user, router } = mountAt('/sources');
    await user.click(await screen.findByRole('button', { name: 'Actions for Slack' }));
    await user.click(screen.getByRole('menuitem', { name: 'Webhook URL' }));
    const dialog = await screen.findByRole('dialog', { name: 'Prepare a webhook for Slack?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/sources'));
  });

  it('prepares Discourse from the menu and shows the returned URL, transport, hint and copy control on its page', async () => {
    const calls: { id: string; body: unknown }[] = [];
    const url = 'https://ocmgr.example/webhooks/discourse/c-discourse';
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: SOURCE_FIXTURES })),
      http.post('/v1/connections/:id/webhook', async ({ request, params }) => {
        const body = (await request.json()) as { dryRun?: boolean };
        if (!body.dryRun) calls.push({ id: String(params.id), body });
        return HttpResponse.json({
          url,
          transport: 'direct',
          status: 'ready',
          hint: 'Register this URL with Discourse.',
        });
      }),
    );
    const { router, user } = mountAt('/sources');
    await user.click(await screen.findByRole('button', { name: 'Actions for Discourse' }));
    expect(calls).toEqual([]);
    await user.click(await screen.findByRole('menuitem', { name: 'Webhook URL' }));
    expect(calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Prepare webhook' }));
    // The list opens the confirmation on the source page that owns the returned URL.
    await waitFor(() =>
      expect(router.state.location.href).toBe('/sources/c-discourse?tab=settings'),
    );
    const panel = await screen.findByRole('region', { name: 'Webhook' });
    expect(await within(panel).findByLabelText('Webhook URL for Discourse')).toHaveValue(url);
    expect(within(panel).getByLabelText('Webhook URL for Discourse')).toHaveClass('bg-ground');
    expect(within(panel).getByText('Webhook URL')).toBeVisible();
    await user.hover(within(panel).getByText('Webhook ready'));
    expect(await screen.findByText('Register this URL with Discourse.')).toBeVisible();
    expect(calls).toEqual([{ id: 'c-discourse', body: {} }]);
    await user.click(within(panel).getByRole('button', { name: 'Copy webhook URL for Discourse' }));
    expect(await navigator.clipboard.readText()).toBe(url);
    await user.click(within(panel).getByRole('button', { name: 'Refresh webhook URL' }));
    await user.click(screen.getByRole('button', { name: 'Prepare webhook' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(calls[0]);
    await act(() =>
      router.navigate({ to: '/sources/$id', params: { id: 'c2' }, search: { tab: 'settings' } }),
    );
    await screen.findByRole('heading', { name: 'GitHub', level: 1 });
    expect(screen.queryByLabelText('Webhook URL for Discourse')).toBeNull();
    expect(screen.queryByDisplayValue(url)).toBeNull();
  });

  it('shows a refused Verify from the row menu on the page it opens, and only there', async () => {
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: SOURCE_FIXTURES })),
      http.post('/v1/connections/:id/verify', () =>
        HttpResponse.json(
          { error: { code: 'CONNECTOR', message: 'Discourse refused the API key', hint: '' } },
          { status: 502 },
        ),
      ),
    );
    const { router, user } = mountAt('/sources');
    await user.click(await screen.findByRole('button', { name: 'Actions for Discourse' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Verify' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('Check the Discourse forum URL');
    expect(notice).not.toHaveTextContent('Discourse refused the API key');
    await act(() => router.navigate({ to: '/sources/$id', params: { id: 'c2' } }));
    await screen.findByRole('heading', { name: 'GitHub', level: 1 });
    expect(screen.queryByText(/Check the Discourse forum URL/)).toBeNull();
  });
});
