import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt, pickSlackTarget } from './render.js';
import { ROUTING_RULES, recorded, reset, server } from './server.js';

const checkedAt = new Date().toISOString();
const ready = {
  connectionId: 'conn-2',
  name: 'Community',
  canPost: false,
  canDm: false,
  canReadMembers: true,
  checkedAt,
  auth: 'manifest',
  ruleCount: 1,
  lostAt: { chatWrite: checkedAt },
};
const stats = {
  windowDays: 7,
  lastDeliveredAt: checkedAt,
  counts: { delivered: 41, failed: 0, skipped: 2, held: 3 },
  byReason: [{ status: 'skipped', reason: 'not_in_channel', count: 2 }],
  days: [],
};
const rule = {
  ...ROUTING_RULES[0],
  name: 'GitHub issues → #support',
  destination: {
    kind: 'channel',
    connectionId: 'conn-2',
    channelId: 'C0SUPPORT',
    channelName: 'support',
  },
  state: 'paused',
  stateReason: 'missing_scope',
  deliveryStats: stats,
};
function serve(overrides = {}, readiness = ready) {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({ rules: [{ ...rule, ...overrides }], readiness: [readiness], total: 1 }),
    ),
  );
}
beforeEach(() => {
  reset();
  serve();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ id: 'conn-2', name: 'Community', kind: 'slack', connector: 'slack' }],
      }),
    ),
  );
});

it('puts Slack readiness first, switches the primary and reports held cards', async () => {
  mountAt('/settings?section=routing');
  const grant = await screen.findByRole('button', { name: 'Grant Slack permission' });
  expect(grant).toAppearBefore(screen.getByRole('switch', { name: rule.name }));
  expect(grant).toHaveClass('bg-accent');
  expect(screen.getByRole('button', { name: 'New rule' })).not.toHaveClass('bg-accent');
  expect(screen.getByText('41 sent')).toBeVisible();
  expect(screen.getByText('2 skipped')).toBeVisible();
  expect(screen.getByText('3 held')).toBeVisible();
  expect(screen.getByText('Last sent')).toBeVisible();
  expect(screen.getByText('Paused: needs Slack permission')).toBeVisible();
  expect(recorded.filter((r) => r.path.endsWith('/verify'))).toHaveLength(0);
});
it('opens the grant tooltip on hover and keyboard focus, with a working docs link', async () => {
  const { user } = mountAt('/settings?section=routing');
  const grant = await screen.findByRole('button', { name: 'Grant Slack permission' });
  await user.hover(grant);
  expect(await screen.findByText(/Rules can be drafted but not enabled/)).toBeVisible();
  await user.keyboard('{Escape}');
  await user.unhover(grant);
  const matches = grant.matches.bind(grant);
  vi.spyOn(grant, 'matches').mockImplementation((s) => s === ':focus-visible' || matches(s));
  act(() => grant.focus());
  expect(await screen.findByRole('dialog', { name: 'Grant Slack permission' })).toBeVisible();
  await user.tab();
  expect(screen.getByRole('link', { name: /Learn more/ })).toHaveFocus();
  expect(screen.getByRole('link', { name: /Learn more/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/routing#configure',
  );
});
it('starts OAuth with the connect API and verifies once on return', async () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  server.use(
    http.post('/v1/connections/conn-2/connect', async ({ request }) => {
      recorded.push({
        method: 'POST',
        path: '/v1/connections/conn-2/connect',
        search: new URLSearchParams(),
        body: await request.json(),
      });
      return HttpResponse.json({
        human_url: 'http://ocmgr.test/connect/slack/start?connection=c1',
        what_to_say: '',
      });
    }),
  );
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: 'Grant Slack permission' }));
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith(
      'http://ocmgr.test/connect/slack/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
      '_blank',
      'noopener,noreferrer',
    ),
  );
  fireEvent(window, new Event('focus'));
  await waitFor(() =>
    expect(recorded.filter((r) => r.path === '/v1/connections/conn-2/verify')).toHaveLength(1),
  );
  open.mockRestore();
});
it('uses Replace token for a token connection', async () => {
  serve({}, { ...ready, auth: 'token' });
  mountAt('/settings?section=routing');
  expect(await screen.findByRole('link', { name: 'Replace token' })).toHaveAttribute(
    'href',
    '/sources/conn-2?tab=settings',
  );
  expect(screen.queryByRole('button', { name: 'Grant Slack permission' })).toBeNull();
});
it('can turn a paused rule off, but cannot enable a blocked draft', async () => {
  const view = mountAt('/settings?section=routing');
  await view.user.click(await screen.findByRole('switch', { name: rule.name }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/routing-rules/rule-1')?.body,
    ).toEqual({ enabled: false }),
  );
  serve({ enabled: false, state: 'draft' });
  await view.queryClient.invalidateQueries({ queryKey: ['routing-rules'] });
  await waitFor(() => expect(screen.getByRole('switch', { name: rule.name })).toBeDisabled());
});
it('keeps Slack skip history without offering to rejoin after a newer post', async () => {
  serve({
    lastFailure: {
      at: new Date(Date.parse(checkedAt) - 60_000).toISOString(),
      reason: 'not_in_channel',
    },
  });
  mountAt('/settings?section=routing');
  expect(await screen.findByText('2 skipped')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Let the app join/ })).toBeNull();
  expect(screen.getByText('Paused: needs Slack permission')).toBeVisible();
});
it('offers help for the latest Slack failure even when the window has more old join errors', async () => {
  serve({
    lastFailure: {
      at: new Date(Date.parse(checkedAt) + 60_000).toISOString(),
      reason: 'is_archived',
    },
    deliveryStats: {
      ...stats,
      counts: { ...stats.counts, skipped: 3 },
      byReason: [...stats.byReason, { status: 'skipped', reason: 'is_archived', count: 1 }],
    },
  });
  mountAt('/settings?section=routing');
  expect(await screen.findByText('skipped: is_archived (1)')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Let the app join/ })).toBeNull();
});
it('joins a public channel and tests only after confirmation', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: 'Let the app join #support →' }));
  expect(recorded.filter((r) => r.path.endsWith('/test'))).toHaveLength(0);
  await user.click(await screen.findByRole('button', { name: 'Join and send test' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/conn-2')?.body,
    ).toEqual({ config: { joinChannels: true } }),
  );
  await waitFor(() =>
    expect(recorded.some((r) => r.path === '/v1/routing-rules/rule-1/test')).toBe(true),
  );
});
it('opens templates by keyboard and saves a needs-reply draft through the API', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: /Browse templates/ }));
  const template = await screen.findByRole('button', {
    name: 'Unanswered question → #community-team',
  });
  act(() => template.focus());
  await user.keyboard('{Enter}');
  const sheet = await screen.findByRole('dialog', { name: 'New rule' });
  expect(within(sheet).getByLabelText('No reply after hours')).toHaveValue(24);
  await pickSlackTarget(user, 'C0WINS', 'channel', within(sheet));
  await user.click(within(sheet).getByRole('button', { name: 'Save as draft' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      enabled: false,
      filter: { not_team: true, needs_reply: { after_hours: 24 } },
    }),
  );
});
it('has an empty state with templates and a Connect Slack action', async () => {
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [] })),
    http.get('/v1/routing-rules', () => HttpResponse.json({ rules: [], readiness: [] })),
  );
  mountAt('/settings?section=routing');
  expect(await screen.findByText('No rules yet.')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Connect Slack' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Customer org issue → #support' })).toBeVisible();
});
it('renders loading rows while keeping the heading available', async () => {
  server.use(
    http.get('/v1/routing-rules', async () => {
      await delay('infinite');
      return HttpResponse.json({});
    }),
  );
  mountAt('/settings?section=routing');
  expect(await screen.findByRole('status', { name: 'Loading rules' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Routing' })).toBeVisible();
});
it('retries a failed rules read without hiding Slack readiness', async () => {
  let calls = 0;
  server.use(
    http.get('/v1/routing-rules', () =>
      ++calls === 1
        ? HttpResponse.json(
            { error: { code: 'DATABASE', message: 'Unavailable' } },
            { status: 503 },
          )
        : HttpResponse.json({ rules: [], readiness: [ready] }),
    ),
  );
  const { user } = mountAt('/settings?section=routing');
  expect(await screen.findByText("Couldn't load rules.")).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No rules yet.')).toBeVisible();
});

it('distinguishes identical channel names and puts working connections after the rules', async () => {
  const slack = { ...ready, canPost: true, canDm: true };
  const teams = { ...slack, connectionId: 'teams', auth: 'oauth2', name: 'Product' };
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { id: slack.connectionId, name: slack.name, kind: 'slack' },
          { id: teams.connectionId, name: teams.name, kind: 'generic', connector: 'teams' },
        ],
      }),
    ),
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({
        readiness: [slack, teams],
        rules: [slack, teams].map(({ connectionId, name }) => ({
          ...rule,
          id: connectionId,
          name,
          state: 'active',
          destination: { ...rule.destination, connectionId },
        })),
        total: 2,
      }),
    ),
  );
  mountAt('/settings?section=routing');
  expect(await screen.findByRole('link', { name: /Slack & Teams rules/ })).toBeVisible();
  await screen.findByRole('switch', { name: 'Product' });
  const panel = screen.getByRole('region', { name: 'Connections' });
  for (const [name, label] of [
    ['Community', 'Slack · Community'],
    ['Product', 'Microsoft Teams · Product'],
  ] as const) {
    const toggle = await screen.findByRole('switch', { name });
    expect(toggle).toAppearBefore(panel);
    const row = toggle.closest<HTMLElement>('.routing-slack-grid');
    if (!row) throw new Error('Missing rule row');
    expect(within(row).getByText('#support')).toBeVisible();
    expect(within(row).getByText(label)).toBeVisible();
  }
  expect(within(panel).queryByRole('link', { name: /^Connect / })).toBeNull();
});

it('keeps the template disclosure in sync with its contents', async () => {
  const { user } = mountAt('/settings?section=routing');
  const browse = await screen.findByRole('button', { name: /Browse templates/ });
  await user.click(browse);
  expect(browse).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('heading', { name: 'Start from a template' })).toBeVisible();
  await user.click(browse);
  expect(browse).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('heading', { name: 'Start from a template' })).toBeNull();
});

it('keeps generated member identifiers out of the name, tooltip and controls', async () => {
  const raw = 'Notify Sam about member 12345678-abcd-1234-9876-123456789012';
  serve({ name: raw });
  mountAt('/settings?section=routing');
  const edit = await screen.findByRole('button', { name: 'Edit Member notifications' });
  expect(edit).toHaveTextContent('Member notifications');
  expect(edit.title).not.toContain(raw);
  expect(screen.getByRole('switch', { name: 'Member notifications' })).toBeVisible();
  expect(
    screen.getByRole('button', { name: 'More actions for Member notifications' }),
  ).toBeVisible();
});

it('groups large held, failed and skipped counts', async () => {
  serve({
    deliveryStats: {
      ...stats,
      counts: { delivered: 1284512, failed: 31240, skipped: 1204511, held: 23411 },
      byReason: [{ status: 'skipped', reason: 'is_archived', count: 1204511 }],
    },
  });
  mountAt('/settings?section=routing');
  expect(await screen.findByText('23,411 held')).toBeVisible();
  expect(screen.getByText('31,240 failed')).toBeVisible();
  expect(screen.getByText('skipped: is_archived (1,204,511)')).toBeVisible();
});
