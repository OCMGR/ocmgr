import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const routine = {
  id: 'cr_welcome',
  type: 'claude_routine',
  topics: ['member.created'],
  filters: { 'member.created': { source: 'github', tag_id: 'helpful' } },
  disabledAt: null as string | null,
  createdAt: null,
  target: 'https://api.anthropic.com/v1/claude_code/routines/trig_welcome/fire',
  config: {
    url: 'https://api.anthropic.com/v1/claude_code/routines/trig_welcome/fire',
    instructions: 'Draft a welcome note\nUse the member’s recent activity for context.',
  },
  recentFailures: 2,
  lastAttemptStatus: 'failed',
  lastDeliveredAt: '2026-10-27T10:00:00Z',
  deliveryStats: null,
};
const webhook = {
  ...routine,
  id: 'webhook',
  type: 'webhook',
  config: { instructions: 'Webhook only' },
};
const trigger = 'A person appeared in the community for the first time.';
let current = routine;

beforeEach(() => {
  reset();
  current = { ...routine };
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, destinations: [current, webhook] }),
    ),
    http.get('/v1/destinations/cr_welcome', () => HttpResponse.json(current)),
    http.get('/v1/events/subscriptions/triggers', () =>
      HttpResponse.json({
        events: [
          {
            name: 'member.created',
            label: trigger,
            inputSchema: { properties: { source: {}, tag_id: {}, purpose: {} } },
          },
        ],
      }),
    ),
    http.get('/v1/tags', () => HttpResponse.json({ tags: [{ id: 'helpful', name: 'Helpful' }] })),
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: true,
        types: [
          {
            type: 'claude_routine',
            label: 'Claude routine',
            configFields: [
              { key: 'url', label: 'URL', required: true, sensitive: false, type: 'text' },
              {
                key: 'instructions',
                label: 'Instructions',
                required: false,
                sensitive: false,
                type: 'text',
              },
            ],
            credentialFields: [
              { key: 'token', label: 'Token', required: true, sensitive: true, type: 'text' },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/topics', () =>
      HttpResponse.json({
        includePersonalData: false,
        topics: [{ topic: 'member.created', description: trigger, sample: {} }],
      }),
    ),
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 4, highVolume: false }),
    ),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
  );
});

async function openRoutine(
  user: ReturnType<typeof mountAt>['user'],
  title = 'Draft a welcome note',
) {
  const summary = (await screen.findByText(title)).closest('summary');
  expect(summary).not.toBeNull();
  if (!summary) throw new Error('Missing rule summary');
  await user.click(summary);
}
const agentPath = '/settings?section=routing&routing_view=agents';

it('shows and selects a routine filter whose tag is on a later page', async () => {
  server.use(
    http.get('/v1/tags', ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get('cursor') === 'more'
          ? { tags: [{ id: 'helpful', name: 'Helpful' }] }
          : { tags: [{ id: 'early', name: 'Early' }], nextCursor: 'more' },
      ),
    ),
  );
  const { user } = mountAt(agentPath);
  await openRoutine(user);
  expect(await screen.findByText(/Tag: Helpful/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  expect(await screen.findByRole('option', { name: 'Helpful' })).toBeInTheDocument();
  expect(screen.getByLabelText('member.created tag_id')).toHaveValue('helpful');
});

it('switches between Slack and agents and expands routine details without fetching webhooks', async () => {
  const { user } = mountAt('/settings?section=routing');
  expect(await screen.findByRole('button', { name: 'New rule' })).toBeVisible();
  await user.click(screen.getByRole('link', { name: /Agent rules/ }));
  expect(await screen.findByText('Draft a welcome note')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Edit' })).not.toBeVisible();
  expect(screen.queryByText('Webhook only')).toBeNull();
  expect(screen.getByText(/Use the member’s recent activity/)).not.toBeVisible();
  expect(screen.queryByText(/No agent rules yet/)).toBeNull();
  await openRoutine(user);
  expect(await screen.findByText(trigger)).toBeVisible();
  expect(await screen.findByText('Source: GitHub · Tag: Helpful')).toBeVisible();
  expect(screen.getByText(/Use the member’s recent activity/)).toBeVisible();
  expect(screen.getByText('Needs attention')).toBeVisible();
  expect(screen.getByText(/Last delivered:.*2 recent failures/)).toHaveTextContent('27 Oct 2026');
  expect(screen.getByRole('link', { name: 'Delivery history →' })).toHaveAttribute(
    'href',
    '/outbox?destination=cr_welcome',
  );
  await user.click(screen.getByRole('link', { name: 'Delivery history →' }));
  expect(await screen.findByLabelText('Destination')).toHaveValue('cr_welcome');
});

it('keeps on-demand routines accurate when instructions are missing', async () => {
  current = { ...routine, topics: [], config: { ...routine.config, instructions: '' } };
  const { user } = mountAt(agentPath);
  await openRoutine(user, 'Claude routine');
  expect(screen.getByText('No instructions. Edit the routine to add them.')).toBeVisible();
  expect(screen.getAllByText('On demand only')).toHaveLength(2);
  expect(screen.queryByText(trigger)).toBeNull();
  expect(screen.queryByText(/Source: GitHub/)).toBeNull();
});

it('disables and enables routines through the existing actions', async () => {
  const actions: string[] = [];
  server.use(
    http.post('/v1/destinations/cr_welcome/:action', ({ params }) => {
      actions.push(String(params.action));
      current = {
        ...current,
        disabledAt: params.action === 'disable' ? '2026-10-27T12:00:00Z' : null,
      };
      return HttpResponse.json(current);
    }),
  );
  const { user } = mountAt(agentPath);
  await openRoutine(user);
  await user.click(screen.getByRole('button', { name: 'Disable' }));
  expect(await screen.findByText('Disabled')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Enable' }));
  expect(await screen.findByText('Needs attention')).toBeVisible();
  expect(actions).toEqual(['disable', 'enable']);
});

it.each([null, '2026-10-27T12:00:00Z'])(
  'keeps actions owner-only, even on a new-rule URL (%s)',
  async (disabledAt) => {
    setAuth({ role: 'member' });
    current = { ...routine, disabledAt };
    const { user } = mountAt('/settings?section=routing&rule=new');
    await openRoutine(user);
    expect(
      screen.queryByRole('button', { name: /^(Edit|Enable|Disable|Add Claude routine|New rule)$/ }),
    ).toBeNull();
    expect(screen.getByRole('link', { name: 'Delivery history →' })).toBeVisible();
  },
);

it.each([{ topics: [] }, { topics: ['member.created'] }])(
  'edits instructions and selects no automatic topics (%j)',
  async ({ topics }) => {
    current = { ...routine, topics };
    let patch: unknown;
    server.use(
      http.patch('/v1/destinations/cr_welcome', async ({ request }) => {
        patch = await request.json();
        current = {
          ...current,
          topics: [],
          config: { ...current.config, instructions: 'Manual briefing' },
        };
        return HttpResponse.json(current);
      }),
    );
    const { user } = mountAt(agentPath);
    await openRoutine(user);
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const instructions = await screen.findByLabelText('Instructions');
    expect(instructions).toHaveValue(routine.config.instructions);
    expect(screen.getByLabelText('Token · write-only')).toHaveValue('');
    const sendOnly = screen.getByLabelText(
      'Only when a teammate sends someone (no automatic events)',
    );
    if (topics.length) await user.click(sendOnly);
    expect(sendOnly).toBeChecked();
    expect(screen.queryByLabelText('purpose')).toBeNull();
    await user.clear(instructions);
    await user.type(instructions, 'Manual briefing');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByLabelText('Instructions')).toBeNull());
    expect(screen.getAllByText('Manual briefing').length).toBeGreaterThan(0);
    expect(screen.getAllByText('On demand only')[0]).toBeVisible();
    // Topics are sent only when this edit changed them.
    expect(patch).toEqual({
      ...(topics.length ? { topics: [] } : {}),
      expected: { config: routine.config, ...(topics.length ? { topics } : {}) },
      config: { instructions: 'Manual briefing' },
    });
  },
);

it('protects an unsaved routine when switching tabs', async () => {
  const { user } = mountAt(agentPath);
  await openRoutine(user);
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.type(await screen.findByLabelText('Instructions'), ' changed');
  await user.click(screen.getByRole('link', { name: /Slack rules/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
  await user.click(within(dialog).getByRole('button', { name: 'Stay here' }));
  expect(screen.getByLabelText('Instructions')).toHaveValue(
    `${routine.config.instructions} changed`,
  );
});

it('creates an on-demand routine from the empty state', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, destinations: [webhook] }),
    ),
  );
  let created: unknown;
  server.use(
    http.post('/v1/destinations', async ({ request }) => {
      created = await request.json();
      server.use(
        http.get('/v1/destinations', () =>
          HttpResponse.json({ configured: false, destinations: [{ ...routine, topics: [] }] }),
        ),
      );
      return HttpResponse.json({ destination: routine });
    }),
  );
  const { user } = mountAt(agentPath);
  expect(await screen.findByText(/No agent rules yet/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Add Claude routine' }));
  await user.type(await screen.findByLabelText('URL *'), routine.config.url);
  await user.type(screen.getByLabelText('Token * · write-only'), 'test-token');
  await user.type(screen.getByLabelText('Instructions'), 'Draft a welcome note');
  // On demand only is the default for a new routine.
  expect(
    screen.getByLabelText('Only when a teammate sends someone (no automatic events)'),
  ).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Create routine' }));
  expect(await screen.findByText('Draft a welcome note')).toBeVisible();
  expect(screen.getAllByText('On demand only')[0]).toBeVisible();
  expect(screen.queryByText(/No agent rules yet/)).toBeNull();
  expect(created).toMatchObject({
    topics: [],
    type: 'claude_routine',
    config: { instructions: 'Draft a welcome note' },
    credentials: { token: 'test-token' },
  });
});

it('does not claim failed reads are an empty group', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ error: { message: 'Unavailable' } }, { status: 503 }),
    ),
  );
  mountAt(agentPath);
  expect(await screen.findByText('Couldn’t load Claude routines.')).toBeVisible();
  expect(screen.queryByText(/No agent rules yet/)).toBeNull();
});

it('keeps historical failures in expanded details after a routine recovers', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: false,
        destinations: [
          {
            ...routine,
            topics: ['*'],
            recentFailures: 0,
            lastAttemptStatus: 'success',
            deliveryStats: {
              windowDays: 7,
              lastDeliveredAt: routine.lastDeliveredAt,
              counts: { delivered: 5, failed: 3, skipped: 0, held: 0 },
              byReason: [],
              days: [],
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt(agentPath);
  await openRoutine(user);
  for (const label of screen.getAllByText('All events')) expect(label).toBeVisible();
  expect(await screen.findByText(`${trigger}: Source: GitHub · Tag: Helpful`)).toBeVisible();
  expect(screen.getByText(/3 failures in the last 7 days/)).toBeVisible();
  expect(screen.getByText('Enabled')).toBeVisible();
  expect(screen.queryByText('Needs attention')).toBeNull();
});

it('keeps deep links on the agent tab and Show all there too', async () => {
  const { user } = mountAt('/settings?section=routing&agent=chatgpt');
  expect(await screen.findByRole('link', { name: 'Show all' })).toBeVisible();
  expect(screen.queryByText('Draft a welcome note')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  await user.click(screen.getByRole('link', { name: 'Show all' }));
  expect(await screen.findByText('Draft a welcome note')).toBeVisible();
  expect(screen.getByRole('link', { name: /Agent rules/ })).toHaveAttribute('aria-current', 'page');
});

it.each([
  ['/settings?section=routing', 'Slack rules', 'Agent rules'],
  [agentPath, 'Agent rules', 'Slack rules'],
  ['/settings?section=routing&agent=chatgpt', 'Agent rules', 'Slack rules'],
])('marks exactly one routing tab current on %s', async (path, currentTab, otherTab) => {
  mountAt(path);
  const nav = await screen.findByRole('navigation', { name: 'Routing views' });
  expect(within(nav).getByRole('link', { name: new RegExp(currentTab) })).toHaveAttribute(
    'aria-current',
    'page',
  );
  expect(within(nav).getByRole('link', { name: new RegExp(otherTab) })).not.toHaveAttribute(
    'aria-current',
  );
});

it('saves instructions without changing topics or filters', async () => {
  let patch: unknown;
  server.use(
    http.patch('/v1/destinations/cr_welcome', async ({ request }) => {
      patch = await request.json();
      current = { ...current, config: { ...current.config, instructions: 'Prepare a briefing' } };
      return HttpResponse.json(current);
    }),
  );
  const { user } = mountAt(agentPath);
  await openRoutine(user);
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  expect(await screen.findByRole('heading', { name: 'Edit destination' })).toBeVisible();
  const instructions = await screen.findByLabelText('Instructions');
  expect(instructions).toHaveValue(routine.config.instructions);
  expect(screen.getByLabelText('Token · write-only')).toHaveValue('');
  await user.clear(instructions);
  await user.type(instructions, 'Prepare a briefing');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.queryByLabelText('Instructions')).toBeNull());
  expect(screen.getAllByText('Prepare a briefing')[0]).toBeVisible();
  expect(patch).toEqual({
    config: { instructions: 'Prepare a briefing' },
    expected: { config: routine.config },
  });
});

it('gives members an empty-state explanation without offering creation', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/destinations', () => HttpResponse.json({ configured: false, destinations: [] })),
  );
  mountAt(agentPath);
  expect(
    await screen.findByText(/No agent rules yet. Ask an owner to add a Claude routine/),
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Add Claude routine' })).toBeNull();
});

it('keeps routines and subscriptions together with distinct kind labels', async () => {
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          {
            id: 'sub_welcome',
            workspaceId: 'ws-1',
            principal: 'user:u-1',
            grantId: 'workspace-grant',
            clientId: 'oauth:https://claude.ai/mcp-client.json',
            mine: true,
            active: true,
            eventName: 'member.created',
            triggerLabel: trigger,
            arguments: {},
            purpose: 'Prepare a community digest',
            createdAt: null,
            expiresAt: null,
            lastDeliveryAt: null,
            eventsLast7Days: 0,
            highVolume: false,
          },
        ],
        failedDeliveries: [],
      }),
    ),
  );
  const { user } = mountAt(agentPath);
  const group = await screen.findByRole('region', { name: 'Agent rules' });
  expect(await within(group).findByText('Draft a welcome note')).toBeVisible();
  const subscriptionTitle = (await within(group).findAllByText('Prepare a community digest'))[0];
  expect(subscriptionTitle).toBeVisible();
  expect(within(group).getByText('Workspace routine')).toBeVisible();
  expect(within(group).getByText('Agent-managed subscription')).toBeVisible();
  expect(within(group).queryByText(/No agent rules yet/)).toBeNull();
  expect(within(group).getByText('2 active')).toBeVisible();
  await openRoutine(user);
  const subscriptionSummary = subscriptionTitle?.closest('summary');
  if (!subscriptionSummary) throw new Error('Missing subscription summary');
  await user.click(subscriptionSummary);
  for (const link of within(group).getAllByRole('link', { name: 'Delivery history →' })) {
    expect(link).toBeVisible();
  }
  expect(within(group).getAllByRole('link', { name: 'Delivery history →' })).toHaveLength(2);
});

it('lets an owner clear a subscription filter when there are no rules left', async () => {
  server.use(
    http.get('/v1/destinations', () => HttpResponse.json({ configured: false, destinations: [] })),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions: [], failedDeliveries: [] }),
    ),
  );
  const { user } = mountAt(`${agentPath}&subscription=removed`);
  expect(await screen.findByText('No subscriptions match this connection.')).toBeVisible();
  await user.click(screen.getByRole('link', { name: 'Show all agent subscriptions' }));
  expect(await screen.findByText(/No agent rules yet/)).toBeVisible();
});
