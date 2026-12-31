import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { routineLabel, routinePage } from '../src/lib/claude-routine.js';
import { serviceValue } from '../src/lib/destination-name.js';
import { agentSessionHref } from '../src/lib/href.js';
import { agentSendToast } from '../src/screens/member/send-card.js';
import { eventSummary } from '../src/screens/OutboxHistory.js';
import { deferredResponse, mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const at = new Date().toISOString();
const receipt = {
  id: 'r1',
  eventId: 'e1',
  channel: 'agent',
  topic: 'member.created',
  destinationId: 'ChatGPT',
  subject: 'Priya',
  status: 'received',
  createdAt: at,
  updatedAt: at,
  attempts: 1,
  code: '202',
};
const failed = {
  ...receipt,
  id: 'r2',
  channel: 'sink',
  destinationId: 'sink-1',
  topic: 'sink.member.upsert',
  status: 'failed',
  code: null,
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('cursor'))
        return HttpResponse.json({ deliveries: [{ ...receipt, subject: 'Pat' }] });
      return HttpResponse.json({
        deliveries: query.get('attention') === 'delivery' ? [failed] : [receipt, failed],
        nextCursor: 'older',
        remoteThrough: at,
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
it('distinguishes deliveries with the same local time after clocks go back', async () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  try {
    const times = ['2026-11-01T09:27:48Z', '2026-11-01T08:27:48Z'];
    server.use(
      http.get('/v1/events/outbox', () =>
        HttpResponse.json({
          deliveries: times.map((createdAt, index) => ({
            ...receipt,
            id: `r${index}`,
            createdAt,
            updatedAt: createdAt,
          })),
        }),
      ),
    );
    mountAt('/outbox');
    const table = await screen.findByRole('table', { name: 'Deliveries' });
    await within(table).findAllByRole('row', { name: /New member/ });
    const labels = times.map((iso) => table.querySelector(`time[datetime="${iso}"]`)?.textContent);
    expect(labels).toEqual(
      times.map((iso) =>
        new Date(iso).toLocaleTimeString(undefined, {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZoneName: 'shortOffset',
        }),
      ),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('starts compact, distinguishes a receipt from a chat update and pages by cursor', async () => {
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: 'Filter' }));
  expect(screen.getByLabelText('Row spacing')).toHaveValue('Compact');
  await user.click(await screen.findByRole('row', { name: /New member/ }));
  expect(screen.getByText(/can’t see whether a task ran/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
  await user.click(screen.getByText(/Older deliveries/));
  expect(await screen.findByRole('row', { name: /Pat.*ChatGPT/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Delivery problems', pressed: false }));
  expect(await screen.findByRole('row', { name: /Contact updated/ })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Delivery problems', pressed: true })).toBeVisible();
  expect(screen.getByRole('button', { name: 'All deliveries', pressed: false })).toBeVisible();
  expect(screen.queryByRole('row', { name: /New member/ })).toBeNull();
});
const agentSubscription = {
  id: `sub_${'a'.repeat(64)}`,
  workspaceId: 'ws-1',
  principal: 'api:key-1',
  grantId: null,
  clientId: 'api:key-1',
  mine: false,
  active: true,
  eventName: 'member.created',
  triggerLabel: 'A person appeared in the community for the first time.',
  arguments: {},
  purpose: null,
  expiresAt: '2027-01-27T10:00:00Z',
  createdAt: at,
  lastDeliveryAt: null,
  eventsLast7Days: 1,
  highVolume: false,
  recommended: true,
  reporting: true,
};
it.each([
  ['the name of its API key', { principal: 'api:key-1', clientId: 'api:key-1' }, 'zapier push'],
  ['API key once the key is unknown', { principal: 'api:x', clientId: 'api:x' }, 'API key'],
  [
    'the host of a client whose connection is not listed',
    { principal: 'user:u-9', clientId: 'oauth:https://agent.example/client.json' },
    'agent.example',
  ],
])('names an agent by %s', async (_, identity, name) => {
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [{ ...agentSubscription, ...identity }],
        failedDeliveries: [],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, destinationId: agentSubscription.id }] }),
    ),
  );
  const { user, queryClient } = mountAt('/outbox');
  await screen.findByRole('row', { name: new RegExp(name) });
  // "API key" also stands in while the names load, so wait for the answer.
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await user.click(screen.getByRole('row', { name: new RegExp(name) }));
  expect(await screen.findByRole('heading', { name })).toBeVisible();
  expect(
    screen.getByRole('option', { name: `${name} · ${agentSubscription.triggerLabel}` }),
  ).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(identity.clientId);
});
it('tells two agents apart when their keys share a name, and never takes a logo from it', async () => {
  // Keys as the server makes them, with a prefix that ends in an underscore.
  const key = (start: string, name: string, revokedAt: string | null = null) => {
    const id = `${start}-5c00-4000-8000-000000000000`;
    const prefix = `ocmgr_live_${id.replaceAll('-', '')}_`;
    return { id, name, prefix, scopes: ['read'], createdAt: at, createdBy: null, revokedAt };
  };
  const keys = [
    key('aaaa1111', 'Claude tasks'),
    key('bbbb2222', 'Claude tasks'),
    key('cccc3333', 'Hermes'),
  ];
  const subscriptions = keys.map(({ id }, i) => ({
    ...agentSubscription,
    id: `sub_${String(i).repeat(64)}`,
    principal: `api:${id}`,
    clientId: `api:${id}`,
  }));
  server.use(
    http.get('/v1/api-keys', () =>
      // The key Hermes used before this one has no subscription here.
      HttpResponse.json({ keys: [...keys, key('dddd4444', 'Hermes', at)] }),
    ),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions, failedDeliveries: [] }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: subscriptions.map((s, i) => ({
          ...receipt,
          id: `r${i}`,
          destinationId: s.id,
          topic: ['member.created', 'member.updated', 'member.merged'][i],
        })),
      }),
    ),
  );
  mountAt('/outbox');
  const first = await screen.findByRole('row', { name: /New member.*Claude tasks \(aaaa1111\)/ });
  expect(first.querySelector('img')).toBeNull();
  expect(
    screen.getByRole('row', { name: /Member updated.*Claude tasks \(bbbb2222\)/ }),
  ).toBeVisible();
  expect(screen.getByRole('row', { name: /Hermes/ })).not.toHaveTextContent('cccc3333');
});
it('names an agent whose key and subscription are newer than the page once deliveries are refreshed', async () => {
  const newer = {
    ...agentSubscription,
    id: `sub_${'b'.repeat(64)}`,
    principal: 'api:key-new',
    clientId: 'api:key-new',
  };
  let subscribed = false;
  server.use(
    http.get('/v1/api-keys', () =>
      HttpResponse.json({
        keys: [
          { id: 'key-1', name: 'OpenClaw' },
          ...(subscribed ? [{ id: 'key-new', name: 'Hermes' }] : []),
        ],
      }),
    ),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: subscribed ? [agentSubscription, newer] : [agentSubscription],
        failedDeliveries: [],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [agentSubscription, newer].map((s) => ({
          ...receipt,
          id: s.id,
          destinationId: s.id,
        })),
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  expect(await screen.findByRole('row', { name: /OpenClaw/ })).toBeVisible();
  expect(screen.getByRole('row', { name: /sub_bbbb/ })).toBeVisible();
  subscribed = true;
  await user.click(screen.getByRole('button', { name: 'Refresh deliveries' }));
  expect(await screen.findByRole('row', { name: /Hermes/ })).toBeVisible();
  expect(screen.getByRole('row', { name: /OpenClaw/ })).toBeVisible();
});
it('does not ask for API keys when no agent uses one', async () => {
  const keys = vi.fn(() => HttpResponse.json({ keys: [] }));
  server.use(
    http.get('/v1/api-keys', keys),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          { ...agentSubscription, principal: 'user:u-9', clientId: 'oauth:https://agent.example/' },
        ],
        failedDeliveries: [],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, destinationId: agentSubscription.id }] }),
    ),
  );
  const { queryClient } = mountAt('/outbox');
  expect(await screen.findByRole('row', { name: /agent\.example/ })).toBeVisible();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(keys).not.toHaveBeenCalled();
});
it('opens the destination behind a delivery receipt on its dedicated page', async () => {
  const { user, router } = mountAt('/outbox');
  expect(await screen.findByRole('link', { name: 'Manage destinations' })).toHaveAttribute(
    'href',
    '/destinations',
  );
  await user.click(await screen.findByRole('row', { name: /Contact updated/ }));
  await user.click(screen.getByRole('link', { name: 'Destination settings' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/destinations'));
  expect(router.state.location.search).toEqual({ destination: 'sink:sink-1' });
});

it('requires explicit confirmation before retrying one sink delivery', async () => {
  const retry = vi.fn(() => HttpResponse.json({ queued: true }));
  server.use(http.post('/v1/sink-deliveries/r2/retry', retry));
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Contact updated/ }));
  await user.click(screen.getByText('Retry delivery'));
  expect(retry).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('dialog')).getByText('Retry delivery'));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
});
it.each([
  ['sink.member.upsert', false],
  ['sink.member.redact', true],
  ['sink.organisation.dissolve', true],
] as const)('checks the receipt retry for %s on an archived sink', async (topic, allowed) => {
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({
        sinks: [
          {
            id: 'sink-1',
            mapping: 'hubspot',
            name: 'Archived contacts',
            enabled: false,
            archivedAt: at,
          },
        ],
      }),
    ),
    http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [{ ...failed, topic }] })),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Archived contacts/ }));
  expect(!!screen.queryByText('Retry delivery')).toBe(allowed);
});

it.each(['failed', 'uncertain'])(
  'hides Retry for a %s receipt after the server closes the window',
  async (status) => {
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({
          configured: true,
          destinations: [{ id: 'cr_flow', type: 'n8n', config: { workflow: 'Onboard' } }],
        }),
      ),
      http.get('/v1/events/outbox', () =>
        HttpResponse.json({
          deliveries: [
            { ...receipt, channel: 'routine', destinationId: 'cr_flow', status, subject: 'Recent' },
            {
              ...receipt,
              channel: 'routine',
              destinationId: 'cr_flow',
              status,
              subject: 'Expired',
              id: 'r2',
              retryExpired: true,
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/outbox');
    await user.click(await screen.findByRole('row', { name: /Recent/ }));
    expect(await screen.findByText('Retry delivery')).toBeVisible();
    await user.click(screen.getByRole('row', { name: /Expired/ }));
    expect(screen.queryByText('Retry delivery')).toBeNull();
    expect(screen.getByText(/retry window has closed/)).toBeVisible();
  },
);

it('omits receipt retry for disabled webhooks and shows the durable attempt status', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'wh', target: 'https://hooks.test', type: 'webhook', disabledAt: at }],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...failed,
            channel: 'destination',
            destinationId: 'wh',
            transportId: 'e1',
            topic: 'member.created',
          },
        ],
      }),
    ),
    http.get('/v1/events/attempts', () =>
      HttpResponse.json({
        attempts: [
          {
            id: 'held_pending',
            status: 'failed',
            deliveryStatus: 'pending',
            time: at,
            code: 'held_published',
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /hooks.test/ }));
  expect(screen.queryByText('Retry delivery')).toBeNull();
  await user.click(screen.getByText(/Delivery attempts/));
  expect(await screen.findByText(/Pending held_published/)).toBeVisible();
});

it('uses phone rows and a sheet, with no retry for a member', async () => {
  setAuth({ role: 'member' });
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Contact updated/ }));
  expect(screen.queryByLabelText('Row spacing')).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Delivery receipt' })).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('surfaces a workflow failure while preserving the successful receipt and withholding retry', async () => {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 1, requests: 0, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...receipt,
            workflow: 'failed',
            result: 'workflow_failed',
            attention_reasons: ['workflow'],
            issueId: 'case',
            issueKind: 'issue',
          },
        ],
        remoteThrough: at,
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  const row = await screen.findByRole('row', { name: /New member/ });
  expect(within(row).getByText('Workflow failed')).toBeVisible();
  expect(within(row).queryByText('Received')).toBeNull();
  await user.click(row);
  expect(await screen.findByText('Received')).toBeVisible();
  expect(screen.getByText(/View workflow issue/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('narrows a member’s history with one row of choices', async () => {
  setAuth({ workflows: true });
  const types: (string | null)[] = [];
  server.use(
    http.get('/v1/members/:id/timeline', ({ request }) => {
      types.push(new URL(request.url).searchParams.get('record_type'));
      return HttpResponse.json({ items: [], nextCursor: null });
    }),
    http.get('/v1/community-actions', () => HttpResponse.json({ actions: [], nextCursor: null })),
  );
  const { user } = mountAt('/members/mem-1');
  const choices = within(await screen.findByRole('group', { name: 'History type' }));
  expect(choices.getAllByRole('button').map((b) => b.textContent)).toEqual([
    'All',
    'Contributions',
    'Milestones & events',
    'Actions',
  ]);
  expect(await screen.findByText('No visible contributions or actions.')).toBeVisible();
  // Nothing below repeats the choice.
  expect(screen.getAllByRole('button', { name: 'Milestones & events' })).toHaveLength(1);
  await user.click(choices.getByRole('button', { name: 'Milestones & events' }));
  expect(await screen.findByText('No milestones or events.')).toBeVisible();
  expect(types).toEqual([null, 'member_event']);
  await user.click(choices.getByRole('button', { name: 'Actions' }));
  expect(await screen.findByText('No recorded actions in this view.')).toBeVisible();
  await user.click(choices.getByRole('button', { name: 'Contributions' }));
  expect(await screen.findByRole('link', { name: 'Activity filters' })).toBeInTheDocument();
});

it.each(['Workflow', 'Runs in'])(
  'waits for composition to finish before applying the %s filter',
  async (label) => {
    setAuth({ workflows: true });
    server.use(
      http.get('/v1/automations', () =>
        HttpResponse.json({
          runs: [
            {
              id: '018f0000-0000-7000-8000-000000000101',
              type: 'run',
              origin: 'datum',
              executor: 'Agent',
              name: 'Welcome',
              state: 'completed',
              evidence: 'agent_report',
              at,
            },
          ],
          nextCursor: null,
        }),
      ),
    );
    const { user, router } = mountAt('/automations');
    await screen.findByText('Welcome');
    if (label === 'Runs in') await user.click(screen.getByRole('button', { name: 'More filters' }));
    const field = screen.getByLabelText(label);
    await user.click(field);
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: '招' } });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(field).toHaveFocus();
    fireEvent.compositionEnd(field);
    fireEvent.change(field, { target: { value: '招待' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() =>
      expect(router.state.location.search).toHaveProperty(
        label === 'Workflow' ? 'workflow' : 'executor',
        '招待',
      ),
    );
  },
);

it('switches automation views and filters actions by the member chosen with the keyboard', async () => {
  setAuth({ workflows: true });
  const filters: (string | null)[] = [];
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 0, requests: 0, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/automations', () => HttpResponse.json({ runs: [] })),
    http.get('/v1/community-actions', ({ request }) => {
      filters.push(new URL(request.url).searchParams.get('member_id'));
      return HttpResponse.json({ actions: [] });
    }),
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [
          { memberId: 'one', name: 'Alex' },
          { memberId: 'two', handle: 'alex2' },
        ],
      }),
    ),
  );
  const { user } = mountAt('/automations');
  const runs = await screen.findByRole('button', { name: 'Runs', pressed: true });
  const actions = screen.getByRole('button', { name: 'Agent actions', pressed: false });
  actions.focus();
  await user.keyboard(' ');
  const box = await screen.findByRole('combobox', { name: 'Member' });
  expect(actions).toHaveAttribute('aria-pressed', 'true');
  expect(runs).toHaveAttribute('aria-pressed', 'false');
  await user.type(box, 'Alex');
  const second = await screen.findByRole('option', { name: 'alex2' });
  expect(box).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
  await user.keyboard('{ArrowUp}');
  expect(box).toHaveAttribute('aria-activedescendant', second.id);
  expect(second).toHaveAttribute('aria-selected', 'true');
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('option', { name: 'Alex', selected: true })).toBeVisible();
  await user.keyboard('{ArrowDown}{Enter}');
  await waitFor(() => expect(filters.at(-1)).toBe('two'));
  expect(box).toHaveValue('alex2');
  expect(box).toHaveAttribute('aria-expanded', 'false');
  await user.keyboard('new');
  expect(box).toHaveValue('new');
  await user.keyboard('{Escape}');
  expect(box).toHaveValue('alex2');
  await user.click(screen.getByRole('button', { name: 'Clear member' }));
  await waitFor(() => expect(filters.at(-1)).toBeNull());
  expect(box).toHaveValue('');
  runs.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(runs).toHaveAttribute('aria-pressed', 'true'));
  expect(actions).toHaveAttribute('aria-pressed', 'false');
});

it('filters automation runs and opens a failed Slack execution without a member link', async () => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000101';
  const execution = {
    id,
    provider: 'slack-workflows',
    kind: 'slack_workflow',
    member_id: null,
    actor: 'Newcomer welcome',
    occurred_at: at,
    evidence: 'confirmed',
    state: 'failed',
    run_id: null,
    parent_id: null,
  };
  const source = vi.fn();
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 0, requests: 0, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/automations', ({ request }) => {
      source(new URL(request.url).searchParams.get('origin'));
      const run = {
        id,
        type: 'provider_execution',
        origin: 'slack',
        executor: 'Slack',
        at,
        name: execution.actor,
        state: 'failed',
      };
      return HttpResponse.json({
        runs: [
          run,
          {
            ...run,
            id: '018f0000-0000-7000-8000-000000000102',
            name: 'Invite volunteers',
            state: 'unknown',
          },
        ],
        nextCursor: null,
      });
    }),
    http.get('/v1/community-actions/:id', () =>
      HttpResponse.json({
        ...execution,
        history: [{ source: 'workflow_step_result_2', state: 'failed', at }],
      }),
    ),
  );
  const { user } = mountAt('/automations');
  await user.selectOptions(await screen.findByLabelText('Origin'), 'slack');
  await waitFor(() => expect(source).toHaveBeenCalledWith('slack'));
  const pending = await screen.findByRole('row', { name: /Invite volunteers/ });
  expect(pending).toHaveTextContent('No final result');
  expect(pending).not.toHaveTextContent(/confirmed|succeeded/i);
  expect(within(pending).getByText('Slack', { selector: 'td' })).toBeVisible();
  await user.click(await screen.findByRole('link', { name: /Newcomer welcome/ }));
  expect(await screen.findByText(/Step 2 result/)).toBeVisible();
  expect(screen.queryByText('View member')).toBeNull();
});

it('follows a member through a Tightknit journey, and says who is stalled', async () => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000104';
  const asked = vi.fn();
  server.use(
    http.get('/v1/automations', ({ request }) => {
      const query = new URL(request.url).searchParams;
      asked(query.get('origin'), query.get('state'));
      return HttpResponse.json({
        runs: [
          {
            id,
            type: 'provider_execution',
            origin: 'tightknit',
            executor: 'Tightknit',
            evidence: 'provider',
            at,
            name: 'Onboarding',
            subject: 'Ada Lovelace',
            state: 'stalled',
            step: 'Join a group',
            progress: { done: 1, total: 2 },
          },
        ],
        nextCursor: null,
      });
    }),
    http.get('/v1/community-actions/:id', () =>
      HttpResponse.json({
        id,
        record_type: 'provider_execution',
        provider: 'tightknit',
        kind: 'tightknit_journey',
        member_id: '018f0000-0000-7000-8000-000000000001',
        member_name: 'Ada Lovelace',
        actor: 'Our community',
        occurred_at: at,
        evidence: 'confirmed',
        state: 'attempted',
        run_id: null,
        parent_id: null,
        history: [{ source: 'milestone_completed', state: 'succeeded', at }],
        journey: {
          name: 'Onboarding',
          state: 'stalled',
          milestones: [
            { id: 'mile_SAMPLE000001', name: 'Join a group', completed_at: at },
            { id: 'mile_SAMPLE000002', name: 'Say hello', completed_at: null },
          ],
        },
      }),
    ),
  );
  const { user } = mountAt('/automations?origin=tightknit&state=stalled');
  const row = await screen.findByRole('row', { name: /Onboarding/ });
  expect(asked).toHaveBeenCalledWith('tightknit', 'stalled');
  expect(screen.getByLabelText('Origin')).toHaveDisplayValue('Tightknit journeys');
  for (const words of ['Ada Lovelace', 'Stalled', '1 of 2 milestones · Join a group'])
    expect(row).toHaveTextContent(words);
  await user.click(within(row).getByRole('link', { name: 'Onboarding' }));
  const drawer = await screen.findByRole('dialog', { name: 'Journey details' });
  expect(await within(drawer).findByText('Onboarding · Stalled')).toBeVisible();
  expect(within(drawer).getByText('Milestones · 1 of 2')).toBeVisible();
  const [reached, waiting] = within(drawer).getAllByRole('listitem');
  expect(reached).toHaveTextContent('Join a group');
  expect(reached).not.toHaveTextContent('Not reached yet');
  expect(waiting).toHaveTextContent('Say helloNot reached yet');
  expect(within(drawer).getByRole('link', { name: /Ada Lovelace/ })).toBeVisible();
});

it('tells a missing run apart from one that did not load', async () => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000105';
  let missing = false;
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', () =>
      missing
        ? HttpResponse.json({ error: { code: 'NOT_FOUND', message: 'No run' } }, { status: 404 })
        : HttpResponse.json({ error: { code: 'DATABASE', message: 'Down' } }, { status: 503 }),
    ),
  );
  const { user } = mountAt(`/automations?run=${id}`);
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load this run.');
  missing = true;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/This run is unavailable/)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('opens the run, not the issue, from a run that needs attention', async () => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000103';
  server.use(
    http.get(`/v1/workflow-runs/${id}`, () =>
      HttpResponse.json({ id, name: 'Community digest', state: 'waiting', updates: [] }),
    ),
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 0, requests: 1, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/automations', () =>
      HttpResponse.json({
        runs: [
          {
            id,
            type: 'run',
            origin: 'datum',
            executor: 'Hermes',
            at,
            name: 'Community digest',
            state: 'waiting',
            reason: 'approval_required',
            attention: { id: '018f0000-0000-7000-8000-000000000104', kind: 'request' },
          },
        ],
        nextCursor: null,
      }),
    ),
  );
  const { user, router } = mountAt('/automations');
  await user.click(await screen.findByRole('link', { name: 'Review request →' }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ run: id }));
  expect(router.state.location.pathname).toBe('/automations');
});

it('refreshes an open request by receipt ID without losing the selection or the filter', async () => {
  setAuth({ workflows: true });
  let answered = false;
  const ids: string[] = [];
  server.use(
    http.get('/v1/workflow-runs/run1', () =>
      HttpResponse.json({ id: 'run1', state: answered ? 'completed' : 'waiting', updates: [] }),
    ),
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 0, requests: 1, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/events/outbox', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const id = query.get('id');
      if (id) ids.push(id);
      const state = answered
        ? { workflow: 'completed', result: 'completed' }
        : { workflow: 'waiting', result: 'needs_input', issueId: 'approval', issueKind: 'request' };
      return HttpResponse.json({
        deliveries:
          answered && query.has('attention') ? [] : [{ ...receipt, runId: 'run1', ...state }],
      });
    }),
  );
  const { user } = mountAt('/outbox');
  await user.selectOptions(await screen.findByLabelText('Reason for attention'), 'input');
  await user.click(await screen.findByRole('row', { name: /New member/ }));
  await waitFor(() => expect(ids).toEqual(['r1']));
  expect(await screen.findByText(/Review request/)).toBeVisible();
  answered = true;
  await user.click(screen.getByLabelText('Refresh deliveries'));
  expect(await screen.findByText(/View run · Completed/)).toBeVisible();
  expect(screen.queryByText(/Review request/)).toBeNull();
  expect(ids).toEqual(['r1', 'r1']);
  await user.click(screen.getByLabelText('Close receipt'));
  await waitFor(() => expect(screen.queryByRole('row', { name: /New member/ })).toBeNull());
  expect(screen.getByLabelText('Reason for attention')).toHaveValue('input');
});

it('uses a bounded 31-day window when opening a receipt from Needs attention', async () => {
  const ranges: number[] = [];
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('id') === 'r1') {
        ranges.push(Date.parse(query.get('until') ?? '') - Date.parse(query.get('since') ?? ''));
      }
      return HttpResponse.json({ deliveries: [{ ...receipt, status: 'waiting' }] });
    }),
  );
  mountAt('/outbox?delivery=r1');
  expect(await screen.findByLabelText('Receipt')).toBeVisible();
  const month = 31 * 86400000;
  await waitFor(() => expect(ranges).toEqual([month, month]));
  expect(screen.getByLabelText('Time range')).toHaveValue('31');
});

it('keeps an unsent comment after following and a newer draft after posting', async () => {
  setAuth({ role: 'owner', workflows: true });
  const id = '018f0000-0000-7000-8000-000000000103';
  const item = {
    id,
    shared: true,
    kind: 'issue',
    reason: 'failed',
    service: 'Welcome',
    state: 'open',
    impact: 1,
    assignee: null,
    version: 1,
    updatedAt: at,
  };
  const hold = deferredResponse();
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/workspace-users', () =>
      HttpResponse.json({
        callerId: 'user-1',
        users: [{ userId: 'user-2', role: 'member', name: 'Grace' }],
        invitations: [],
      }),
    ),
    http.get('/v1/attention', () => HttpResponse.json({ items: [item] })),
    http.get(`/v1/attention/${id}`, () =>
      HttpResponse.json({ item, occurrences: [], activity: [] }),
    ),
    http.post(`/v1/attention/issues/${id}`, async ({ request }) => {
      const body = (await request.json()) as { action: string };
      writes.push(body);
      if (body.action === 'comment') await hold.promise;
      return HttpResponse.json({ item });
    }),
  );
  const { user, queryClient } = mountAt(`/attention?item=${id}`);
  const panel = within(await screen.findByRole('dialog', { name: 'Issue' }));
  const comment = panel.getByLabelText('Comment');
  const recipient = panel.getByLabelText('Notify with comment');
  await user.selectOptions(
    recipient,
    await within(recipient).findByRole('option', { name: 'Grace' }),
  );
  await user.type(comment, 'Checking');
  await user.click(panel.getByRole('button', { name: 'Follow' }));
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(writes[0]).toMatchObject({ action: 'follow' });
  expect(writes[0]).not.toHaveProperty('comment');
  expect(writes[0]).not.toHaveProperty('mention');
  expect(recipient).toHaveValue('user:user-2');
  expect(comment).toHaveValue('Checking');
  try {
    await user.click(panel.getByRole('button', { name: 'Comment' }));
    await waitFor(() =>
      expect(writes[1]).toMatchObject({
        action: 'comment',
        comment: 'Checking',
        mention: 'user:user-2',
      }),
    );
    await user.type(comment, ' again');
  } finally {
    hold.resolve();
  }
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(comment).toHaveValue('Checking again');
  await user.click(panel.getByRole('button', { name: 'Comment' }));
  await waitFor(() => expect(comment).toHaveValue(''));
  expect(recipient).toHaveValue('');
});

it.each([true, false])(
  'offers assignment and mentions to an owner only for shared issues (shared=%s)',
  async (shared) => {
    setAuth({ role: 'owner', workflows: true });
    const id = '018f0000-0000-7000-8000-000000000103';
    const item = {
      id,
      shared,
      kind: 'issue',
      reason: 'failed',
      service: 'Welcome',
      state: 'open',
      impact: 1,
      assignee: null,
      updatedAt: at,
    };
    server.use(
      http.get('/v1/attention', () => HttpResponse.json({ items: [item] })),
      http.get(`/v1/attention/${id}`, () =>
        HttpResponse.json({ item, occurrences: [], activity: [] }),
      ),
    );
    mountAt(`/attention?item=${id}`);
    const panel = within(await screen.findByRole('dialog', { name: 'Issue' }));
    expect(panel.getByRole('button', { name: 'Assign to me' })).toBeVisible();
    expect(!!panel.queryByLabelText('Assign to')).toBe(shared);
    expect(!!panel.queryByLabelText(/Notify with comment/)).toBe(shared);
  },
);

it('filters automation runs and agent actions by the local dates shown in the list', async ({
  onTestFinished,
}) => {
  vi.stubEnv('TZ', 'America/New_York');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  setAuth({ workflows: true });
  const runs = vi.fn();
  const actions = vi.fn();
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 0, requests: 0, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/automations', ({ request }) => {
      const query = new URL(request.url).searchParams;
      runs(query.get('since'), query.get('until'));
      return HttpResponse.json({ runs: [], nextCursor: null });
    }),
    http.get('/v1/community-actions', ({ request }) => {
      actions(new URL(request.url).searchParams.get('since'));
      return HttpResponse.json({ actions: [], nextCursor: null });
    }),
  );
  // The clock moves forward on this day in New York. The next midnight
  // can be less than 24 hours from the first.
  const { user } = mountAt('/automations?since=2024-03-10&until=2024-03-10');
  const from = new Date(2024, 2, 10).toISOString();
  const to = new Date(2024, 2, 11).toISOString();
  await waitFor(() => expect(runs).toHaveBeenCalledWith(from, to));
  await user.click(screen.getByRole('button', { name: /More filters/ }));
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2024-03-11' } });
  await waitFor(() => expect(runs).toHaveBeenCalledWith(to, null));
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-03-09' } });
  await waitFor(() => expect(runs).toHaveBeenCalledWith(null, from));
  // A typed date passes through others that would clear To. Nothing applies until the box is left.
  const typed = screen.getByLabelText('From');
  fireEvent.focus(typed);
  fireEvent.keyDown(typed, { key: '2' });
  fireEvent.change(typed, { target: { value: '9000-03-08' } });
  expect(screen.getByLabelText('To')).toHaveValue('2024-03-09');
  fireEvent.change(typed, { target: { value: '2024-03-08' } });
  fireEvent.blur(typed);
  await waitFor(() => expect(runs).toHaveBeenCalledWith(new Date(2024, 2, 8).toISOString(), from));
  await user.click(screen.getByRole('button', { name: 'Agent actions' }));
  fireEvent.change(await screen.findByLabelText('From'), { target: { value: '2024-03-10' } });
  await waitFor(() => expect(actions).toHaveBeenCalledWith(from));
});

it('does not assume every held sync needs a reconnect', async () => {
  server.use(
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [{ ...failed, status: 'held', nextAttemptAt: null }],
        remoteThrough: at,
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Contact updated/ }));
  expect(screen.getByText(/Review the destination to see why this sync is on hold/)).toBeVisible();
  expect(screen.queryByText('Next attempt')).toBeNull();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('names a Claude routine and links its page, never the Fire URL', async () => {
  const fire = 'https://api.anthropic.com/v1/claude_code/routines/trig_WELCOME/fire';
  const routine = {
    id: 'cr_1',
    type: 'claude_routine',
    target: fire,
    config: { url: fire, instructions: 'Welcome new members\nUse get_member first.' },
    disabledAt: null,
  };
  const bare = { ...routine, id: 'cr_2', config: { url: fire } };
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [routine, bare] }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...receipt,
            destinationId: 'cr_1',
            sessionUrl: 'https://claude.ai/code/session_TEST',
          },
          { ...receipt, id: 'r3', destinationId: 'cr_2', subject: 'Sam', status: 'failed' },
        ],
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya.*Welcome new members/ }));
  const open = within(screen.getByRole('complementary', { name: 'Receipt' }));
  const session = open.getByRole('link', { name: /Open this session in Claude/ });
  const page = open.getByRole('link', { name: /Open routine in Claude/ });
  expect(session).toHaveAttribute('href', 'https://claude.ai/code/session_TEST');
  expect(page).toHaveAttribute('href', 'https://claude.ai/code/routines/trig_WELCOME');
  for (const link of [session, page]) {
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  session.focus();
  await user.tab();
  expect(page).toHaveFocus();

  await user.click(screen.getByRole('row', { name: /Sam.*Routine trig_WELCOME/ }));
  const failure = within(screen.getByRole('complementary', { name: 'Receipt' }));
  expect(failure.queryByRole('link', { name: /Open this session/ })).toBeNull();
  expect(failure.getByRole('link', { name: /Open routine in Claude/ })).toBeVisible();

  await user.selectOptions(screen.getByLabelText('Destination'), 'cr_1');
  expect(await screen.findByRole('button', { name: 'Clear destination filter' })).toBeVisible();
  expect(document.body.textContent).not.toContain(fire);
});

it.each(['viewer', 'member', 'owner'] as const)(
  'explains destination run visibility for a %s',
  async (role) => {
    setAuth({ role, workflows: true });
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({
          configured: true,
          destinations: [
            { id: 'd', type: 'discourse_workflows', config: { workflow: 'Welcome' } },
            { id: 'wh', type: 'webhook', target: 'https://hooks.test' },
          ],
        }),
      ),
      http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [] })),
    );
    const { user } = mountAt('/outbox?destination=d');
    await screen.findByRole('option', { name: /Discourse.*Welcome/ });
    await user.selectOptions(screen.getByLabelText('Workflow'), 'completed');
    if (role === 'owner') {
      await screen.findByText(/No deliveries in this view/);
      expect(screen.queryByText(/Only owners can see/)).toBeNull();
    } else {
      expect(screen.getByText(/Only owners can see/)).toBeVisible();
      const notice = within(screen.getByText(/Only owners can see/));
      expect(notice.getByRole('link', { name: 'Automations' })).toHaveAttribute(
        'href',
        '/automations',
      );
      await user.click(await screen.findByRole('button', { name: 'Clear workflow filter' }));
      expect(screen.getByLabelText('Workflow')).toHaveValue('');
      expect(screen.getByLabelText('Destination')).toHaveValue('d');
      await user.selectOptions(screen.getByLabelText('Destination'), 'wh');
      expect(screen.queryByText(/Only owners can see/)).toBeNull();
      // A webhook may never report, so it says so only when results are asked for.
      await user.selectOptions(screen.getByLabelText('Workflow'), 'completed');
      expect(screen.getByText(/Only owners can see/)).toBeVisible();
    }
  },
);

it('links a Discourse receipt to its execution', async () => {
  setAuth({ workflows: true });
  const runId = '00000000-0000-4000-8000-000000000003';
  const link =
    'https://forum.example.com/admin/plugins/discourse-workflows/workflows/5/executions/12';
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'd', type: 'discourse_workflows', config: { workflow: 'Welcome' } }],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, destinationId: 'd', runId }] }),
    ),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ id: runId, state: 'completed', link }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya.*Welcome/ }));
  expect(
    await screen.findByRole('link', { name: /Open this execution in Discourse/ }),
  ).toHaveAttribute('href', link);
});

it('links an n8n receipt to its execution and a Zapier receipt to the fixed Zap history', async () => {
  setAuth({ workflows: true });
  const run = '00000000-0000-4000-8000-000000000001';
  const execution = 'https://n8n.example.com/workflow/abc/executions/231';
  const read = vi.fn(({ params }: { params: { id?: string | readonly string[] } }) =>
    HttpResponse.json({
      id: params.id,
      state: 'completed',
      sequence: 1,
      name: 'Welcome in Slack',
      plan: [],
      updates: [],
      link: execution,
    }),
  );
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', read),
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [
          { id: 'n', type: 'n8n', target: 'n8n.example.com', config: { workflow: 'Welcome' } },
          { id: 'z', type: 'zapier', target: 'Zapier', config: { workflow: 'Newsletter' } },
        ],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          { ...receipt, destinationId: 'z', runId: run },
          { ...receipt, id: 'r3', destinationId: 'n', subject: 'Sam' },
          { ...receipt, id: 'r4', destinationId: 'n', subject: 'Ada', runId: run },
        ],
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya.*Newsletter/ }));
  const history = screen.getByRole('link', { name: /Open Zap history in Zapier/ });
  expect(history).toHaveAttribute('href', 'https://zapier.com/app/history');
  expect(history).toHaveAttribute('target', '_blank');
  expect(history).toHaveAttribute('rel', 'noopener noreferrer');
  await user.click(screen.getByRole('row', { name: /Sam.*Welcome/ }));
  expect(screen.queryByRole('link', { name: /in n8n|in Zapier/ })).toBeNull();
  // Neither receipt has an execution to look up.
  expect(read).not.toHaveBeenCalled();
  await user.click(screen.getByRole('row', { name: /Ada.*Welcome/ }));
  const direct = await screen.findByRole('link', { name: /Open this execution in n8n/ });
  expect(direct).toHaveAttribute('href', execution);
  expect(direct).toHaveAttribute('target', '_blank');
  expect(direct).toHaveAttribute('rel', 'noopener noreferrer');
  const view = screen.getByRole('link', { name: /View run/ });
  expect(view).toHaveAttribute('href', `/automations?run=${run}`);
  await user.click(view);
  const panel = within(await screen.findByRole('article', { name: 'Automation run' }));
  const original = await panel.findByRole('link', { name: /Open original run/ });
  expect(original).toHaveAttribute('href', execution);
  expect(original).toHaveAttribute('target', '_blank');
  expect(original).toHaveAttribute('rel', 'noopener noreferrer');
});

it('shows a rejected n8n execution link as text and keeps the in-app run link', async () => {
  setAuth({ workflows: true });
  const runId = '00000000-0000-4000-8000-000000000002';
  const link = 'javascript:alert(1)';
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'n', type: 'n8n', config: { workflow: 'Welcome' } }],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, destinationId: 'n', runId }] }),
    ),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ id: runId, state: 'completed', link }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya.*Welcome/ }));
  const panel = within(screen.getByRole('complementary', { name: 'Receipt' }));
  expect((await panel.findByText(link)).closest('a')).toBeNull();
  expect(panel.queryByRole('link', { name: /in n8n/ })).toBeNull();
  expect(panel.getByRole('link', { name: /View run/ })).toHaveAttribute(
    'href',
    `/automations?run=${runId}`,
  );
});

it('links a ChatGPT conversation from its receipt and automation run', async () => {
  setAuth({ workflows: true });
  const runId = '018f0000-0000-7000-8000-000000000101';
  const sessionUrl = 'https://chatgpt.com/c/aB-12_3';
  server.use(
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, runId, sessionUrl }] }),
    ),
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({
        name: 'Greeting',
        state: 'completed',
        updates: [],
        session_url: sessionUrl,
        link: 'javascript:alert(1)',
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya/ }));
  const name = /Open conversation in ChatGPT/;
  expect(screen.getByRole('link', { name })).toHaveAttribute('href', sessionUrl);
  await user.click(screen.getByRole('link', { name: /View run/ }));
  const panel = within(await screen.findByRole('article', { name: 'Automation run' }));
  expect(await panel.findByRole('link', { name: /Open in ChatGPT/ })).toHaveAttribute(
    'href',
    sessionUrl,
  );
  expect(panel.getByText('javascript:alert(1)').closest('a')).toBeNull();
  expect(panel.queryByRole('link', { name: /Open original run/ })).toBeNull();
});

it.each([
  '',
  null,
  'javascript:alert(1)',
  'data:text/html,example',
  '//claude.ai/code/session_A',
  'http://claude.ai/code/session_A',
  'https://claude.ai.example.com/code/session_A',
  'https://claude.ai@evil.example/code/session_A',
  'https://claude.ai/code/session_',
  'https://claude.ai/code/session_A%2Fother',
  'https://claude.ai/code/session_A?token=secret',
  'https://chatgpt.com/c/A#fragment',
  'https://chatgpt.com/c/../settings',
  'https://chatgpt.com/c/A\n',
  `https://claude.ai/code/session_${'x'.repeat(201)}`,
  `https://chatgpt.com/c/${'x'.repeat(129)}`,
])('rejects invalid session URL %s', (raw) => {
  expect(agentSessionHref(raw)).toBeUndefined();
});

const fireBase = 'https://api.anthropic.com/v1/claude_code/routines/';
it.each([
  null,
  'javascript:/routines/trig_A/fire',
  'https://evil.example/routines/trig_A/fire',
  `${fireBase}trig_/fire`,
  `${fireBase}trig_A%2FB/fire`,
  `${fireBase}trig_A/fire?key=x`,
  `${fireBase}trig_A/fire#fragment`,
  `${fireBase}trig_A/fire/extra`,
])('keeps invalid routine target %s as a plain label', (target) => {
  expect(routinePage({ target })).toBeUndefined();
  expect(routineLabel({ target })).toBe('Claude routine');
});

it('keeps emoji intact when shortening a routine name', () => {
  const prefix = 'a'.repeat(58);
  const label = (instructions: string) => routineLabel({ target: null, config: { instructions } });
  expect(label(`${prefix}🎯`)).toBe(`${prefix}🎯`);
  expect(label(`${prefix}🎯 now`)).toBe(`${prefix}…`);
});

it('keeps a bad session and a lookalike Fire URL out of receipt links and send actions', async () => {
  const target = 'https://api.anthropic.com.evil.example/v1/claude_code/routines/trig_A/fire';
  const sessionUrl = 'https://evil.example/code/session_A';
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'cr_1', type: 'claude_routine', target, config: {} }],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, destinationId: 'cr_1', sessionUrl }] }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya.*Claude routine/ }));
  const panel = screen.getByRole('complementary', { name: 'Receipt' });
  expect(within(panel).getByText('Claude routine')).toBeVisible();
  expect(within(panel).getByText('Session link unavailable.')).toBeVisible();
  expect(panel.querySelector('a[target="_blank"]')).toBeNull();
  expect(agentSendToast('Ada', 'cr_1', { sent: true, sessionUrl }).action).toBeUndefined();
  expect(
    agentSendToast('Ada', 'cr_1', { sent: true, sessionUrl: 'https://claude.ai/code/session_A' })
      .action?.label,
  ).toBe('Open run');
});

it('asks an owner about a reported address, then links the run to OpenClaw', async () => {
  const run = '00000000-0000-4000-8000-000000000001';
  const address = 'https://gateway.example.com/openclaw';
  const link = `${address}/automations?job=welcome&run=event%3A1`;
  let state = 'undecided';
  const body = () => ({
    id: run,
    state: 'completed',
    sequence: 1,
    name: 'Welcome',
    agent: 'OpenClaw',
    plan: [],
    updates: [],
    link: state === 'allowed' ? link : null,
    link_address: { address, state },
  });
  const decided = vi.fn();
  let broken = false;
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', () =>
      broken
        ? HttpResponse.json({ error: { code: 'INTERNAL', message: 'No.' } }, { status: 500 })
        : HttpResponse.json(body()),
    ),
    http.post('/v1/workflow-runs/:id/link', async ({ request }) => {
      const choice = (await request.json()) as { address: string; allowed: boolean };
      decided(choice);
      state = choice.allowed ? 'allowed' : 'declined';
      return HttpResponse.json(body());
    }),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, runId: run }] }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya/ }));
  const ask = within(await screen.findByRole('region', { name: 'Allow run links' }));
  expect(ask.getByText('Link runs to gateway.example.com/openclaw?')).toBeVisible();
  expect(screen.queryByRole('link', { name: /in OpenClaw/ })).toBeNull();
  await user.click(ask.getByRole('button', { name: 'Allow links' }));
  expect(await screen.findByRole('link', { name: 'Open this run in OpenClaw ↗' })).toHaveAttribute(
    'href',
    link,
  );
  expect(decided).toHaveBeenLastCalledWith({ address, allowed: true });
  expect(screen.queryByRole('region', { name: 'Allow run links' })).toBeNull();

  // The run details are where an owner reverses it.
  await user.click(screen.getByRole('link', { name: /View run/ }));
  const stop = await screen.findByRole('button', { name: 'Stop linking' });
  // The saved choice shows even if the run cannot refresh after it.
  broken = true;
  await user.click(stop);
  expect(await screen.findByRole('button', { name: 'Allow links' })).toBeVisible();
  expect(screen.queryByRole('link', { name: /in OpenClaw/ })).toBeNull();
  expect(decided).toHaveBeenLastCalledWith({ address, allowed: false });
});

it('asks an owner about a new address on the run page, then opens the run from its header', async () => {
  const id = '018f0000-0000-7000-8000-000000000104';
  const address = 'https://gateway.example.com';
  const link = `${address}/automations?job=welcome&run=event%3A1`;
  let allowed = false;
  let refresh = () => {};
  let refreshing: Promise<void> | undefined;
  const body = () => ({
    id,
    state: 'completed',
    name: 'Welcome',
    agent: 'OpenClaw',
    plan: [],
    updates: [],
    link: allowed ? link : null,
    link_address: { address, state: allowed ? 'allowed' : 'undecided' },
  });
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () =>
      HttpResponse.json({
        runs: [
          {
            id,
            at: '2026-12-22T09:00:00.000Z',
            type: 'run',
            origin: 'datum',
            name: 'Welcome',
            executor: 'OpenClaw',
            state: 'completed',
            attention: null,
            evidence: 'agent_report',
          },
        ],
        nextCursor: null,
      }),
    ),
    http.get('/v1/workflow-runs/:id', async () => {
      await refreshing;
      return HttpResponse.json(body());
    }),
    http.post('/v1/workflow-runs/:id/link', () => {
      allowed = true;
      refreshing = new Promise((done) => {
        refresh = done;
      });
      return HttpResponse.json(body());
    }),
  );
  const { user } = mountAt(`/automations?run=${id}`);
  const run = within(await screen.findByRole('article', { name: 'Automation run' }));
  expect(run.queryByRole('link', { name: /OpenClaw/ })).toBeNull();
  await user.click(await run.findByRole('button', { name: 'Allow links' }));
  // The page shows one link to the run, and a way to turn it off again.
  expect(await run.findByRole('link', { name: /OpenClaw/ })).toHaveAttribute('href', link);
  expect(run.queryByRole('region', { name: 'Allow run links' })).toBeNull();
  // The first choice is still settling, so it cannot be reversed yet.
  const stop = run.getByRole('button', { name: 'Stop linking' });
  expect(stop).toBeDisabled();
  refresh();
  await waitFor(() => expect(stop).toBeEnabled());
});

it('opens a run from its receipt without asking for it again', async () => {
  const id = '018f0000-0000-7000-8000-000000000105';
  const read = vi.fn(() =>
    HttpResponse.json({
      id,
      state: 'completed',
      name: 'Welcome',
      agent: 'OpenClaw',
      plan: [],
      updates: [],
      link: 'https://gateway.example.com/automations?job=welcome&run=1',
    }),
  );
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', read),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, runId: id }] }),
    ),
  );
  const { user, queryClient } = mountAt('/outbox');
  const row = await screen.findByRole('row', { name: /Priya/ });
  // The app keeps a read for ten seconds. These tests otherwise keep nothing.
  const { queries, ...rest } = queryClient.getDefaultOptions();
  const keep = { gcTime: 60_000, staleTime: 10_000 };
  queryClient.setDefaultOptions({ ...rest, queries: { ...queries, ...keep } });
  await user.click(row);
  await screen.findByRole('link', { name: 'Open this run in OpenClaw ↗' });
  await user.click(await screen.findByRole('link', { name: /View run/ }));
  const run = within(await screen.findByRole('article', { name: 'Automation run' }));
  expect(await run.findByText('Completed')).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  ['an agent that links its runs', 'OpenClaw', receipt.destinationId],
  ['an agent with its own session link', 'Claude', 'claude'],
])('shows a run as its refreshed receipt does, for %s', async (_label, agent, destinationId) => {
  const id = '018f0000-0000-7000-8000-000000000106';
  let state = 'waiting';
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'claude', type: 'claude_routine', target: 'x', config: {} }],
      }),
    ),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ id, state, name: 'Welcome', agent, plan: [], updates: [] }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [{ ...receipt, destinationId, runId: id, workflow: state }],
      }),
    ),
  );
  const { user, queryClient, router } = mountAt('/outbox');
  await screen.findByRole('row', { name: /Priya/ });
  // The app keeps a read for ten seconds. These tests otherwise keep nothing.
  const { queries, ...rest } = queryClient.getDefaultOptions();
  const keep = { gcTime: 60_000, staleTime: 10_000 };
  queryClient.setDefaultOptions({ ...rest, queries: { ...queries, ...keep } });
  await user.click(screen.getByRole('row', { name: /Priya/ }));
  await user.click(await screen.findByRole('link', { name: /View run · Waiting/ }));
  const run = await screen.findByRole('article', { name: 'Automation run' });
  expect(await within(run).findByText('Waiting')).toBeVisible();
  await router.navigate({ to: '/outbox' });
  await user.click(await screen.findByRole('row', { name: /Priya/ }));
  await screen.findByRole('link', { name: /View run · Waiting/ });

  state = 'completed';
  await user.click(screen.getByLabelText('Refresh deliveries'));
  await user.click(await screen.findByRole('link', { name: /View run · Completed/ }));
  const now = await screen.findByRole('article', { name: 'Automation run' });
  expect(await within(now).findByText('Completed')).toBeVisible();
});

it('reads a run again when its receipt moved on while the run was loading', async () => {
  const id = '018f0000-0000-7000-8000-000000000107';
  const link = 'https://gateway.example.com/automations?job=welcome&run=1';
  let state = 'waiting';
  let answer = () => {};
  const late = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const read = vi.fn();
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', async () => {
      const body = { id, state, name: 'Welcome', agent: 'OpenClaw', plan: [], updates: [] };
      read(state);
      if (state === 'waiting') await late;
      return HttpResponse.json({ ...body, link: body.state === 'completed' ? link : null });
    }),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, runId: id, workflow: state }] }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya/ }));
  await waitFor(() => expect(read).toHaveBeenCalledWith('waiting'));
  state = 'completed';
  await user.click(screen.getByLabelText('Refresh deliveries'));
  await screen.findByRole('link', { name: /View run · Completed/ });
  answer();
  expect(await screen.findByRole('link', { name: 'Open this run in OpenClaw ↗' })).toHaveAttribute(
    'href',
    link,
  );
  expect(read.mock.calls).toEqual([['waiting'], ['completed']]);
});

it('asks once when a run keeps disagreeing with its receipt', async () => {
  const id = '018f0000-0000-7000-8000-000000000108';
  let reads = 0;
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/workflow-runs/:id', () => {
      reads += 1;
      const state = reads % 2 ? 'waiting' : 'running';
      const link = `https://gateway.example.com/automations?job=welcome&run=${reads}`;
      return HttpResponse.json({ id, state, name: 'Welcome', plan: [], updates: [], link });
    }),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [{ ...receipt, runId: id, workflow: 'completed' }] }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Priya/ }));
  const link = await screen.findByRole('link', { name: 'Open original run ↗' });
  await waitFor(() => expect(link).toHaveAttribute('href', expect.stringMatching(/run=2$/)));
  // Time for another read to follow the second answer, if one were asked for.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(reads).toBe(2);
});

it.each([
  ['member.tagged', 'Member tagged'],
  ['segment.member_entered', 'Segment member entered'],
  ['organisation.created', 'Organization created'],
  ['member.sent', 'Sent by hand'],
  ['commonroom.contact', 'Common Room contact'],
])('asks for input rather than an approval, on a run started by %s', async (trigger, started) => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000102';
  server.use(
    http.get('/v1/automations', () =>
      HttpResponse.json({
        runs: [
          {
            id,
            at: '2026-12-22T09:00:00.000Z',
            type: 'run',
            origin: 'datum',
            name: 'Plan a meetup',
            executor: 'n8n',
            state: 'waiting',
            reason: 'input_required',
            step: 'Venue',
            attention: { id, kind: 'request' },
            evidence: 'agent_report',
            trigger,
          },
        ],
        nextCursor: null,
      }),
    ),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ id, name: 'Plan a meetup', state: 'waiting', plan: [], updates: [] }),
    ),
  );
  const { user } = mountAt('/automations');
  await user.click(await screen.findByRole('link', { name: /Answer needed/ }));
  const run = within(await screen.findByRole('article', { name: 'Automation run' }));
  expect(await run.findByText('Answer in n8n')).toBeVisible();
  expect(run.queryByText(/approve|decision|review/i)).toBeNull();
  expect(run.getByText(started)).toBeVisible();
});

it('stops asking for an answer once the run has moved on', async () => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000103';
  server.use(
    http.get('/v1/automations', () =>
      HttpResponse.json({
        runs: [
          {
            id,
            at: '2026-12-22T09:00:00.000Z',
            type: 'run',
            origin: 'datum',
            name: 'Plan a meetup',
            executor: 'n8n',
            state: 'completed',
            reason: 'input_required',
            step: 'Venue',
            attention: null,
            evidence: 'agent_report',
          },
        ],
        nextCursor: null,
      }),
    ),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ id, name: 'Plan a meetup', state: 'completed', plan: [], updates: [] }),
    ),
  );
  const { user } = mountAt('/automations');
  const row = within(await screen.findByRole('row', { name: /Plan a meetup/ }));
  expect(row.getByText('Venue')).toBeVisible();
  expect(row.queryByText(/Answer needed/)).toBeNull();
  await user.click(row.getByRole('link', { name: 'Plan a meetup' }));
  const run = within(await screen.findByRole('article', { name: 'Automation run' }));
  expect(await run.findByText('Completed')).toBeVisible();
  expect(run.queryByText('Answer in n8n')).toBeNull();
  expect(run.queryByText('Needs input')).toBeNull();
});

it('opens and dismisses notification preferences without losing the attention filter', async () => {
  server.use(
    http.get('/v1/attention', () => HttpResponse.json({ items: [] })),
    http.get('/v1/attention-notifications', () => HttpResponse.json({ settings: null })),
  );
  const { router, user } = mountAt('/attention?kind=issue');
  await screen.findByRole('button', { name: 'Notifications' });
  await router.navigate({ to: '/attention', search: { kind: 'issue', preferences: true } });
  const dialog = await screen.findByRole('dialog', { name: 'Needs attention notifications' });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(router.state.location.search).toMatchObject({ kind: 'issue' });
  expect(router.state.location.search.preferences).toBeUndefined();
});

it('describes changes to seen dates without claiming activity', () => {
  expect(eventSummary('member.updated', { changed: ['first_seen', 'last_seen'] })).toBe(
    'Changed first seen, last seen',
  );
});

it('prefers stored values, then exact service names, and never guesses between matches', () => {
  const destinations = ['Welcome', 'WELCOME', 'Welcome back', 'Welcome back', ' Farewell '].map(
    (workflow, i) => ({
      id: String(i),
      type: 'routine',
      target: null,
      config: { workflow },
      topics: [],
      disabledAt: null,
      createdAt: null,
      recentFailures: null,
      lastAttemptStatus: null,
      deliveryStats: null,
    }),
  );
  const resolve = (name: string) => serviceValue(name, [], destinations);
  expect.soft(resolve('Welcome')).toBe('0');
  expect.soft(resolve('WELCOME')).toBe('1');
  expect(resolve('welcome')).toBe('welcome');
  expect(resolve('Welcome back')).toBe('Welcome back');
  expect(serviceValue('Welcome', [{ source: 'gateway', service: 'Welcome' }], destinations)).toBe(
    'Welcome',
  );
  expect(resolve(' farewell')).toBe('4');
});

it('filters attention by shown service names while keeping stored values and unknowns', async () => {
  setAuth({ role: 'owner', workflows: true });
  const id = '018f0000-0000-7000-8000-000000000103';
  const services: (string | null)[] = [];
  const items = [
    ['source_connection', 'github'],
    ['remote', id],
  ].map(([source, service], i) => ({
    id: String(i),
    source,
    service,
    shared: true,
    kind: 'issue',
    reason: 'failed',
    state: 'open',
    impact: 1,
    assignee: null,
    updatedAt: at,
  }));
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        destinations: [{ id, target: 'https://hooks.example/events', config: {} }],
      }),
    ),
    http.get('/v1/attention', ({ request }) => {
      const selected = new URL(request.url).searchParams.get('service');
      services.push(selected);
      return HttpResponse.json({ items: items.filter((i) => !selected || i.service === selected) });
    }),
  );
  const { user } = mountAt('/attention?service=github');
  const input = await screen.findByLabelText('Service');
  await screen.findByText(/GitHub/);
  expect(services[0]).toBe('github');
  for (const [typed, stored] of [
    ['hooks.example', id],
    ['GitHub', 'github'],
    ['stack Overflow ', 'stackoverflow'],
    ['custom', 'custom'],
    [id, id],
  ] as const) {
    await user.clear(input);
    await user.type(input, typed);
    await waitFor(() => expect(services.at(-1)).toBe(stored));
    if (stored === id) await screen.findByText(/hooks.example/);
  }
  expect(services).toEqual(['github', id, 'github', 'stackoverflow', 'custom', id]);
});

it('keeps gateway names literal and distinguishes unknown attention destinations', async () => {
  setAuth({ role: 'owner', workflows: true });
  const items = [
    ['gateway', 'generic'],
    ['remote', 'abcdef01-0000-7000-8000-000000000104'],
    ['routine', 'cr_welcome'],
  ].map(([source, service], i) => ({
    id: String(i),
    source,
    service,
    shared: true,
    kind: 'issue',
    reason: 'failed',
    state: 'open',
    impact: 1,
    assignee: null,
    updatedAt: at,
  }));
  server.use(
    http.get('/v1/attention', () => HttpResponse.json({ items })),
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        destinations: [{ id: 'cr_welcome', target: null, config: { workflow: 'Welcome routine' } }],
      }),
    ),
  );
  mountAt('/attention');
  await screen.findAllByText(/Delivery failed/);
  expect(screen.getByText(/generic/)).toBeVisible();
  expect(screen.getByText(/abcdef01/)).toBeVisible();
  expect(await screen.findByText(/Welcome routine/)).toBeVisible();
});

it('preserves the next service keystroke while navigation is pending and applies on blur', async () => {
  setAuth({ role: 'owner', workflows: true });
  server.use(http.get('/v1/attention', () => HttpResponse.json({ items: [] })));
  const { router, user } = mountAt('/attention?service=old');
  const input = await screen.findByLabelText('Service');
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValueOnce(undefined);
  await user.clear(input);
  await user.type(input, 'GitHub');
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: { service: 'github' } }),
    ),
  );
  await user.keyboard('s');
  expect(input).toHaveValue('GitHubs');
  await user.keyboard('{Backspace}');
  await user.tab();
  expect(navigate).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(input).toHaveValue('github'));
});

it('keeps a focused service name until blur and discards drafts on external filter changes', async () => {
  setAuth({ role: 'owner', workflows: true });
  server.use(http.get('/v1/attention', () => HttpResponse.json({ items: [] })));
  const { router, user } = mountAt('/attention');
  const input = await screen.findByLabelText('Service');
  await user.type(input, 'GitHub');
  await waitFor(() => expect(router.state.location.search).toMatchObject({ service: 'github' }));
  expect(input).toHaveValue('GitHub');
  await user.keyboard('s');
  await router.navigate({ to: '/attention', search: { area: 'sources' } });
  await waitFor(() => expect(input).toHaveValue(''));
  await user.type(input, 'discard');
  router.history.back();
  await waitFor(() => expect(input).toHaveValue('github'));
  await user.keyboard('x');
  await user.click(await screen.findByRole('button', { name: 'Clear filters' }));
  await waitFor(() => expect(input).toHaveValue(''));
});

it('keeps ambiguous destination names and exact service values literal', async () => {
  setAuth({ role: 'owner', workflows: true });
  server.use(
    http.get('/v1/attention', () => HttpResponse.json({ items: [] })),
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        destinations: [
          { id: 'one', target: 'https://shared.example/first', config: {} },
          { id: 'two', target: 'https://shared.example/second', config: {} },
          { id: 'three', target: null, config: { workflow: 'GitHub' } },
          { id: 'four', target: null, config: { workflow: 'one' } },
        ],
      }),
    ),
  );
  const { user, router, queryClient } = mountAt('/attention');
  const input = await screen.findByLabelText('Service');
  await waitFor(() => expect(queryClient.getQueryData(['destinations'])).toBeDefined());
  for (const service of ['shared.example', 'GitHub', 'one']) {
    await user.clear(input);
    await user.type(input, service);
    await user.tab();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ service }));
    expect(input).toHaveValue(service);
  }
});
