import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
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
it('starts compact, distinguishes a receipt from a chat update and pages by cursor', async () => {
  const { user } = mountAt('/outbox');
  expect(await screen.findByLabelText('Row spacing')).toHaveValue('Compact');
  await user.click(await screen.findByRole('button', { name: /New member/ }));
  expect(screen.getByText(/can’t see whether a task ran/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
  await user.click(screen.getByText(/Older deliveries/));
  expect(await screen.findByRole('button', { name: /Pat.*ChatGPT/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Delivery problems', pressed: false }));
  expect(await screen.findByRole('button', { name: /Contact updated/ })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Delivery problems', pressed: true })).toBeVisible();
  expect(screen.getByRole('button', { name: 'All deliveries', pressed: false })).toBeVisible();
  expect(screen.queryByRole('button', { name: /New member/ })).toBeNull();
});
it('opens the destination behind a delivery receipt on its dedicated page', async () => {
  const { user, router } = mountAt('/outbox');
  expect(await screen.findByRole('link', { name: 'Manage destinations' })).toHaveAttribute(
    'href',
    '/destinations',
  );
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
  await user.click(screen.getByRole('link', { name: 'Destination settings' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/destinations'));
  expect(router.state.location.search).toEqual({ destination: 'sink:sink-1' });
});

it('requires explicit confirmation before retrying one sink delivery', async () => {
  const retry = vi.fn(() => HttpResponse.json({ queued: true }));
  server.use(http.post('/v1/sink-deliveries/r2/retry', retry));
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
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
  await user.click(await screen.findByRole('button', { name: /Archived contacts/ }));
  expect(!!screen.queryByText('Retry delivery')).toBe(allowed);
});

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
  await user.click(await screen.findByRole('button', { name: /hooks.test/ }));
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
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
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
  const row = await screen.findByRole('button', { name: /New member/ });
  expect(within(row).getByText('Workflow failed')).toBeVisible();
  expect(within(row).queryByText('Received')).toBeNull();
  await user.click(row);
  expect(await screen.findByText('Received')).toBeVisible();
  expect(screen.getByText(/View workflow issue/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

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
  await user.click(await screen.findByRole('button', { name: /New member/ }));
  await waitFor(() => expect(ids).toEqual(['r1']));
  expect(await screen.findByText(/Review request/)).toBeVisible();
  answered = true;
  await user.click(screen.getByLabelText('Refresh deliveries'));
  expect(await screen.findByText(/View run · Completed/)).toBeVisible();
  expect(screen.queryByText(/Review request/)).toBeNull();
  expect(ids).toEqual(['r1', 'r1']);
  await user.click(screen.getByLabelText('Close receipt'));
  await waitFor(() => expect(screen.queryByRole('button', { name: /New member/ })).toBeNull());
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
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
  expect(screen.getByText(/Review the destination to see why this sync is on hold/)).toBeVisible();
  expect(screen.queryByText('Next attempt')).toBeNull();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});
