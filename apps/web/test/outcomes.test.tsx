import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  blank,
  canCompare,
  type Definition,
  goal,
  named,
  type Options,
  question,
  startPoint,
  startText,
  success,
  type Test,
} from '../src/screens/outcome-model.js';
import { deferredResponse, mountAt } from './render.js';
import { reset, server } from './server.js';

const id = 'c477c54d-73f4-4601-8f67-28c737f23180';
const definition = {
  start: 'first',
  goal: 'segment',
  goalSegment: id,
  hours: 720,
  match: 'all',
  manual: false,
  audience: [],
  action: 'welcome',
  once: true,
};
const counts = { met: 3, missed: 7, pending: 20, incomplete: 4, excluded: 2, acted: 0, before: 0 };
const options = {
  plans: [
    {
      id,
      name: 'Become a regular',
      definition,
      revision: 1,
      state: 'active',
      since: '2026-12-02T12:00:00Z',
    },
  ],
  summary: [{ ...counts, plan: id, current: true }],
  tags: [],
  segments: [{ id, name: 'Regulars' }],
  rules: [],
  workflows: [],
  starts: [],
  tests: [],
  activities: [],
  sources: [],
  journeys: [],
  milestones: [],
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json(options)),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        definition,
        counts,
        previous: { ...counts, met: 0, missed: 0 },
        entries: [],
        next: null,
      }),
    ),
    http.get('/v1/signal-webhooks', () =>
      HttpResponse.json({
        topics: ['activity.created', 'attention.opened'],
        hooks: [
          {
            id,
            name: 'Service desk',
            topics: ['attention.opened'],
            enabled: false,
            tested: false,
            filters: {},
          },
        ],
        deliveries: [],
        next: null,
      }),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());
it('says when a refresh failed and keeps the last results', async () => {
  const { user, queryClient } = mountAt('/outcomes');
  expect(await screen.findByText('3 of 10')).toBeVisible();
  let failing = true;
  server.use(
    http.get('/v1/outcomes', () =>
      failing ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json(options),
    ),
  );
  void queryClient.invalidateQueries({ queryKey: ['outcomes'] });
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the latest outcomes.');
  expect(screen.getByText('3 of 10')).toBeVisible();
  failing = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});
it('keeps the audience, counts and dates in the phone lists', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const second = '5a0b2f0e-6f0a-4f53-9a51-0f6f0f6b7c11';
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        plans: [...options.plans, { ...options.plans[0], id: second, name: 'Second outcome' }],
        summary: [
          ...options.summary,
          { ...counts, met: 4, missed: 6, plan: second, current: true },
          { ...counts, met: 3, missed: 7, plan: second, current: false },
        ],
      }),
    ),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        definition,
        counts,
        previous: counts,
        entries: [
          {
            id: 'entry',
            member: id,
            name: 'Ada Chen',
            state: 'met',
            start: '2026-11-02T12:00:00Z',
            deadline: '2026-12-02T12:00:00Z',
            observed: '2026-11-19T12:00:00Z',
            reason: null,
            action: null,
            actionAt: null,
            timing: 'unreported',
          },
        ],
        next: null,
      }),
    ),
  );
  const { user } = mountAt('/outcomes');
  const row = await screen.findByRole('row', { name: /Second outcome/ });
  expect(row).toHaveTextContent('Everyone who matches');
  expect(row).toHaveTextContent('4 of 10');
  expect(row).toHaveTextContent(/10 points/);
  await user.click(within(row).getByRole('link', { name: 'Second outcome' }));
  const entry = await screen.findByRole('row', { name: /Ada Chen/ });
  expect(entry).toHaveTextContent(/Started .*2.* · Due .*2/);
  expect(entry).toHaveTextContent(/Observed .*19.* · Day 18/);
});
it('shows the complete-window denominator and keeps open and incomplete cases visible', async () => {
  const { user } = mountAt('/outcomes');
  expect(await screen.findByText('3 of 10')).toBeVisible();
  expect(screen.getByRole('cell', { name: '20' })).toBeVisible();
  expect(screen.getByRole('cell', { name: '30%' })).toBeVisible();
  await user.click(screen.getByRole('link', { name: 'Become a regular' }));
  expect(await screen.findByRole('button', { name: /incomplete 4/i })).toBeVisible();
  expect(screen.getByRole('button', { name: /pending 20/i })).toBeVisible();
});
it('sets up a custom segment goal and previews without creating or sending', async () => {
  let body: unknown;
  server.use(
    http.post('/v1/outcomes/preview', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ candidates: 5, eligible: 3, note: 'Estimate only.' });
    }),
  );
  const { user } = mountAt('/outcomes');
  await screen.findByText('3 of 10');
  await user.click(screen.getByRole('button', { name: /Track an outcome/ }));
  await user.click(screen.getByRole('button', { name: 'Create a custom outcome' }));
  expect(screen.getByRole('button', { name: 'Start tracking' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: /Start event/ }));
  await user.click(screen.getByRole('menuitemradio', { name: /First contribution/ }));
  await user.selectOptions(screen.getByLabelText('Success'), 'segment');
  await user.selectOptions(screen.getByLabelText('Target segment'), id);
  expect(await screen.findByText('Estimate only.')).toBeVisible();
  expect(body).toMatchObject({ definition: { goal: 'segment', goalSegment: id } });
});
it('keeps the signing secret available until the owner saves it or confirms leaving', async () => {
  const created = deferredResponse();
  server.use(
    http.post('/v1/signal-webhooks', async () => {
      await created.promise;
      return HttpResponse.json({ signingSecret: 'sample-secret' });
    }),
  );
  const { user, queryClient, router } = mountAt('/destinations/webhooks');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Activity');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.test/');
  await user.click(await screen.findByRole('checkbox', { name: 'Activity recorded' }));
  const history = screen.getByRole('link', { name: 'Delivery history' });
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  try {
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled();
    expect(screen.getByLabelText('Endpoint URL')).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Activity recorded' })).toBeDisabled();
    expect(screen.getByLabelText('Activity events')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Needs attention' })).toBeDisabled();
    await user.click(history);
    expect(await screen.findByRole('dialog', { name: 'Please wait' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Stay here' }));
  } finally {
    created.resolve();
  }
  const secret = await screen.findByText('sample-secret');
  for (const mutation of queryClient.getMutationCache().getAll()) {
    expect(mutation.state.data).toBeUndefined();
  }
  await user.click(history);
  expect(await screen.findByRole('dialog', { name: 'Keep your new credential' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Stay here' }));
  await user.click(screen.getByRole('button', { name: 'Copy secret' }));
  expect(await navigator.clipboard.readText()).toBe('sample-secret');
  expect(secret).toBeVisible();
  // Switching the kind of event keeps the page, its form and the secret.
  await user.click(screen.getByRole('button', { name: 'Needs attention' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ issues: true }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Analytics events' }));
  await waitFor(() => expect(router.state.location.search.issues).toBeUndefined());
  expect(secret).toBeVisible();
  // The same page with other search parameters stays mounted, without the secret.
  void router.navigate({ to: '/destinations/webhooks', search: { issues: true } });
  await user.click(await screen.findByRole('button', { name: 'Leave without keeping it' }));
  await waitFor(() => expect(secret).not.toBeInTheDocument());
  // They chose to leave it, so the page starts afresh rather than reporting a loss.
  expect(screen.queryByText('Signing secret unavailable')).toBeNull();
  await user.click(history);
  expect(await screen.findByRole('table', { name: 'Webhook deliveries' })).toBeVisible();
});

it('says a delivery is queued again, reads it again and says why a page failed', async () => {
  let state = 'failed';
  const older = deferredResponse();
  const hook = { id, name: 'Service desk', topics: [], enabled: true, tested: true, filters: {} };
  server.use(
    http.get('/v1/signal-webhooks', async ({ request }) => {
      if (new URL(request.url).searchParams.has('cursor')) {
        await older.promise;
        return HttpResponse.json(
          { error: { code: 'FORBIDDEN', message: 'This page has expired.' } },
          { status: 403 },
        );
      }
      return HttpResponse.json({
        topics: [],
        hooks: [hook],
        deliveries: [
          {
            id: 'd1',
            hook: id,
            topic: 'activity.created',
            state,
            test: false,
            created: '2026-12-22T10:00:00Z',
          },
        ],
        next: 'more',
      });
    }),
    http.post('/v1/signal-webhooks/manage', () => {
      state = 'retry';
      return HttpResponse.json({ state: 'queued' });
    }),
  );
  const { user, queryClient } = mountAt('/outbox/webhooks');
  await user.click(await screen.findByRole('button', { name: 'Next page' }));
  try {
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
  } finally {
    older.resolve();
  }
  expect(await screen.findByText(/This page has expired\./)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Delivery status'), 'failed');
  const retry = await screen.findByRole('button', { name: 'Retry' });
  await waitFor(() => expect(retry).toBeEnabled());
  await user.click(retry);
  expect(await screen.findByText('Retry queued.')).toBeVisible();
  const table = within(screen.getByRole('table', { name: 'Webhook deliveries' }));
  expect(await table.findByText('Retry queued')).toBeVisible();
  // Saved rows stay after a failed refresh, but nothing is retried from them.
  state = 'failed';
  await queryClient.invalidateQueries({ queryKey: ['signal-hooks'] });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
  server.use(http.get('/v1/signal-webhooks', () => HttpResponse.json({}, { status: 500 })));
  await queryClient.invalidateQueries({ queryKey: ['signal-hooks'] });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled());
});

it('separates operational subscriptions and requires a test receipt', async () => {
  const { user } = mountAt('/destinations/webhooks');
  await screen.findByText('Service desk');
  expect(screen.getByRole('switch', { name: 'Enabled Service desk' })).toBeDisabled();
  const tabs = screen.getByRole('button', { name: 'Needs attention' });
  await user.click(tabs);
  expect(screen.getByText('attention.opened')).toBeVisible();
  expect(screen.queryByText('activity.created')).toBeNull();
  expect(
    within(screen.getByRole('navigation', { name: 'Sections' })).getByText('Admin'),
  ).toBeVisible();
});

it('separates custom creation, keeps changes staged and explains exclusions', async () => {
  const staff = 'c477c54d-73f4-4601-8f67-28c737f23181';
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({ ...options, tags: [{ id: staff, name: 'Staff' }] }),
    ),
    http.post('/v1/outcomes/preview', () =>
      HttpResponse.json({
        candidates: 5,
        eligible: 4,
        note: 'Preview',
        breakdown: [
          { reason: 'condition:0', count: 1 },
          { reason: 'unmatched', count: 2 },
          { reason: 'condition:9', count: 3 },
        ],
        examples: [{ reason: 'condition:0', name: 'Jo Green' }],
      }),
    ),
  );
  const { user } = mountAt('/outcomes');
  await screen.findByText('3 of 10');
  await user.click(screen.getByRole('button', { name: /Track an outcome/ }));
  expect(screen.getAllByText('Use example →')).toHaveLength(4);
  await user.click(screen.getByText('Do newcomers become regulars?'));
  expect(screen.getByLabelText('Target segment')).toHaveValue(id);
  expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByText('Edit audience →'));
  expect(await screen.findByText('Jo Green')).toBeVisible();
  expect(screen.getByText('Matches none of the conditions')).toBeVisible();
  // A reason the builder cannot name is never presented as an inclusion.
  expect(screen.getByText('Excluded')).toBeVisible();
  expect(screen.queryByText('Included')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(screen.getByText(/Without tag Staff/, { selector: 'button' })).toBeVisible();
  await user.click(screen.getByText('Edit audience →'));
  await user.click(screen.getByText('Clear conditions'));
  await user.click(screen.getByText('Apply audience'));
  expect(screen.queryByText(/Without tag Staff/)).toBeNull();
});
it('filters the underlying report by action timing across pages', async () => {
  const seen: string[] = [];
  server.use(
    http.get('/v1/outcomes/:id', ({ request }) => {
      seen.push(new URL(request.url).search);
      return HttpResponse.json({
        revision: 1,
        definition: { ...definition, follow: 'welcome' },
        counts: { ...counts, afterReport: 2, beforeReport: 1, sameTime: 0, withoutReport: 0 },
        previous: counts,
        entries: [],
        next: null,
      });
    }),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('link', { name: 'Become a regular' }));
  await user.click(await screen.findByText(/Welcome breakdown/));
  await user.click(screen.getByText('Before · 1'));
  await screen.findByText('No entries in this selection.');
  expect(seen.at(-1)).toContain('timing=before');
  expect(seen.at(-1)).toContain('state=met');
});

const start = '5a0b2f0e-6f0a-4f53-9a51-0f6f0f6b7c12';
const awkward = {
  ...definition,
  start: 'segment',
  startSegment: start,
  hours: 1,
  audience: [{ type: 'segment', id: start, exclude: false }],
};
it('keeps awkward segment names as written and shows times for a short window', async () => {
  const totals = { ...counts, met: 3, missed: 0 };
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        plans: [{ ...options.plans[0], definition: awkward }],
        summary: [{ ...totals, plan: id, current: true }],
        segments: [
          { id, name: 'Came back' },
          { id: start, name: 'Quiet for 60 days' },
        ],
      }),
    ),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        definition: awkward,
        counts: totals,
        previous: totals,
        entries: [
          {
            id: 'entry',
            member: id,
            name: 'Ada Chen',
            state: 'met',
            start: '2026-12-22T09:00:00.000Z',
            deadline: '2026-12-22T10:00:00.000Z',
            observed: '2026-12-22T09:35:00.000Z',
          },
        ],
        next: null,
      }),
    ),
  );
  const { user } = mountAt('/outcomes');
  const listed = await screen.findByRole('row', { name: /Become a regular/ });
  expect(listed).toHaveTextContent('Enter Came back within 1 hour');
  expect(within(listed).getByRole('cell', { name: 'In Quiet for 60 days' })).toBeVisible();
  await user.click(within(listed).getByRole('link', { name: 'Become a regular' }));
  expect(await screen.findByText('Enter Came back within 1 hour')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'View rules' }));
  expect(
    await screen.findByText('Enter Quiet for 60 days → Enter Came back within 1 hour'),
  ).toBeVisible();
  expect(screen.getByText(/^In Quiet for 60 days at the start/)).toBeVisible();
  const row = within(screen.getByRole('row', { name: /Ada Chen/ }));
  const moment = (iso: string) =>
    new Date(iso).toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  expect(row.getByText(moment('2026-12-22T09:00:00.000Z'))).toBeVisible();
  expect(row.getByText(moment('2026-12-22T10:00:00.000Z'))).toBeVisible();
  expect(row.getByText(`${moment('2026-12-22T09:35:00.000Z')} · 35 min`)).toBeVisible();
});
it('names saved sources even when they are no longer active choices', () => {
  const o = named({ ...options, plans: [], sources: [{ id: 'discourse', name: 'discourse' }] });
  const d: Definition = {
    ...blank,
    start: 'activity',
    startActivity: 'post_created',
    startSource: 'discourse',
    source: 'github',
    hours: 168,
  };
  expect(success(d, o)).toBe('Make a contribution on GitHub');
  expect(question(d, o)).toContain('make a contribution on GitHub within 7 days');
  const inverse = { ...d, startSource: 'github', startActivity: 'issue', source: 'discourse' };
  expect(startText(inverse, o)).toBe('Opened an issue on GitHub');
  expect(startPoint(inverse, o)).toContain('on GitHub');
  expect(question({ ...d, goal: 'activity', goalActivity: 'issue' }, o)).toContain(
    '“Opened an issue” on GitHub',
  );
  expect(o.sources).toEqual([{ id: 'discourse', name: 'Discourse' }]);
});

function openSavedOutcome(saved: Definition, available: Options['milestones'] = []) {
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        milestones: available,
        plans: [{ ...options.plans[0], definition: saved }],
        sources: [{ id: 'discourse', name: 'discourse' }],
        activities: [{ id: 'post_created', name: 'post_created' }],
      }),
    ),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({ revision: 1, definition: saved, counts, entries: [], next: null }),
    ),
    http.post('/v1/outcomes/preview', () => HttpResponse.json({ candidates: 0, eligible: 0 })),
  );
  return mountAt(`/outcomes?plan=${id}`);
}

it('allows removing an unavailable saved milestone source with only one alternative', async () => {
  const { user } = openSavedOutcome(
    {
      ...blank,
      start: 'milestone',
      startMilestone: 'award_given',
      startSource: 'discourse',
    },
    [{ id: 'award_given', sources: ['tightknit'] }],
  );
  await user.click(await screen.findByRole('button', { name: 'Edit tracking' }));
  const picker = await screen.findByRole('combobox', { name: 'Starting source' });
  expect(picker).toHaveValue('discourse');
  expect(within(picker).getByRole('option', { name: 'Discourse (unavailable)' })).toBeDisabled();
  await user.selectOptions(picker, '');
  expect(screen.queryByLabelText('Starting source')).toBeNull();
});

it('shows the saved GitHub goal in View rules and keeps its inactive option disabled', async () => {
  const { user } = openSavedOutcome({
    ...blank,
    start: 'activity',
    startActivity: 'post_created',
    startSource: 'discourse',
    source: 'github',
    hours: 168,
  });
  await user.click(await screen.findByRole('button', { name: 'View rules' }));
  expect(
    screen.getByText(
      'Posted on the forum on Discourse → Make a contribution on GitHub within 7 days',
    ),
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Edit tracking' }));
  const source = await screen.findByRole('combobox', { name: 'Any source' });
  expect(source).toHaveValue('github');
  expect(within(source).getByRole('option', { name: 'GitHub (unavailable)' })).toBeDisabled();
});

it('words every start and goal around names it cannot predict', () => {
  const o = {
    ...options,
    segments: [
      { id, name: 'Came back' },
      { id: start, name: 'Quiet for 60 days' },
    ],
    rules: [{ id, name: 'waiting > 4h?' }],
    workflows: [{ id: 'w', name: 'Say hi (v2)' }],
    sources: [{ id: 's', name: 'Discourse' }],
  } as unknown as Options;
  const say = (d: object) => question({ ...definition, hours: 48, ...d } as Definition, o);
  expect(say({})).toBe('Do members enter Came back within 2 days of their first contribution?');
  expect(say({ start: 'workflow', workflow: 'w', goal: 'contribution' })).toBe(
    'Do members make a contribution within 2 days of the start of Say hi (v2)?',
  );
  expect(
    say({
      start: 'activity',
      startActivity: 'event_attended',
      startSource: 's',
      goal: 'activity',
      goalActivity: 'issue_opened',
    }),
  ).toBe('Do members record “Issue opened” within 2 days of “Attended an event” on Discourse?');
  expect(say({ start: 'question', rule: id, goal: 'team_reply' })).toBe(
    'Does the team reply in the same thread within 2 days of the alert?',
  );
});

/** Four outcomes, in the order the server sends them: the last one created first. */
const several = () => {
  const plan = (n: number, name: string, state: string, since: string) => ({
    ...options.plans[0],
    id: `5a0b2f0e-6f0a-4f53-9a51-0f6f0f6b7c2${n}`,
    name,
    state,
    since,
  });
  const plans = [
    plan(1, 'Oldest start', 'active', '2026-10-01T12:00:00Z'),
    plan(2, 'Newest start', 'active', '2026-12-10T12:00:00Z'),
    plan(3, 'No results yet', 'active', '2026-11-05T12:00:00Z'),
    plan(4, 'Set aside', 'archived', '2026-09-01T12:00:00Z'),
  ];
  return {
    ...options,
    plans,
    summary: [
      { ...counts, met: 8, missed: 2, plan: plans[0]?.id, current: true },
      { ...counts, met: 6, missed: 4, plan: plans[0]?.id, current: false },
      { ...counts, plan: plans[1]?.id, current: true },
    ],
  };
};
const names = () =>
  screen
    .getAllByRole('row')
    .map((row) => within(row).queryByRole('link', { name: /start|yet|aside/i })?.textContent)
    .filter(Boolean);

it('lists every outcome newest first and sorts by success rate on request', async () => {
  server.use(http.get('/v1/outcomes', () => HttpResponse.json(several())));
  const { user } = mountAt('/outcomes');
  await screen.findByText('Oldest start');
  expect(names()).toEqual(['Newest start', 'No results yet', 'Oldest start']);
  expect(screen.getByRole('columnheader', { name: /Started/ })).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  expect(screen.getByText(/^3 outcomes · the mark on each bar/)).toBeVisible();
  // The control is in the toolbar, so it is there when Started has no column.
  await user.selectOptions(screen.getByLabelText('Sort', { exact: true }), 'Success rate');
  expect(names()).toEqual(['Oldest start', 'Newest start', 'No results yet']);
  // The order survives a visit to an outcome.
  await user.click(screen.getByRole('link', { name: 'Newest start' }));
  await user.click(
    within(await screen.findByRole('banner')).getByRole('link', { name: 'Outcomes' }),
  );
  await screen.findByText('Oldest start');
  expect(names()[0]).toBe('Oldest start');
  await user.selectOptions(screen.getByLabelText('Sort', { exact: true }), 'Newest first');
  expect(names()[0]).toBe('Newest start');
});

it('sorts and compares before rounding rates that both display as 27%', async () => {
  const data = several();
  const higher = { ...counts, met: 273, missed: 727 };
  data.summary = [
    { ...higher, plan: data.plans[0]?.id, current: true },
    { ...higher, plan: data.plans[1]?.id, current: false },
    { ...counts, met: 267, missed: 733, plan: data.plans[1]?.id, current: true },
  ];
  server.use(http.get('/v1/outcomes', () => HttpResponse.json(data)));
  const { user } = mountAt('/outcomes');
  const row = await screen.findByRole('row', { name: /Newest start/ });
  expect(row).toHaveTextContent('27%');
  expect(row).toHaveTextContent(/▼\s*1 point/);
  await user.selectOptions(screen.getByLabelText('Sort', { exact: true }), 'Success rate');
  expect(names()[0]).toBe('Oldest start');
});

it('keeps Archived beside Paused when there are drafts, and starts a draft again', async () => {
  const data = several();
  data.plans = data.plans.map((p) => (p.name === 'No results yet' ? { ...p, state: 'draft' } : p));
  server.use(http.get('/v1/outcomes', () => HttpResponse.json(data)));
  const { user } = mountAt('/outcomes');
  const states = await screen.findByRole('group', { name: 'Tracking state' });
  expect(
    within(states)
      .getAllByRole('button')
      .map((b) => b.textContent),
  ).toEqual(['Tracking 2', 'Paused 0', 'Archived 1', 'Draft 1']);
  await user.click(screen.getByRole('button', { name: 'Draft 1' }));
  await user.click(screen.getByRole('button', { name: 'Actions for No results yet' }));
  expect(screen.getByRole('menuitem', { name: 'Start tracking' })).toBeVisible();
  expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
});

it('archives an outcome from its row, keeps it under Archived and starts it again', async () => {
  const data = several();
  const sent: { id: string; state: string; revision: number }[] = [];
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json(data)),
    http.post('/v1/outcomes', async ({ request }) => {
      const body = (await request.json()) as (typeof sent)[number];
      sent.push(body);
      data.plans = data.plans.map((p) => (p.id === body.id ? { ...p, state: body.state } : p));
      return HttpResponse.json(data.plans.find((p) => p.id === body.id));
    }),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('button', { name: 'Actions for Newest start' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
  expect(sent).toEqual([]);
  const dialog = await screen.findByRole('dialog', { name: 'Archive “Newest start”?' });
  await user.click(within(dialog).getByRole('button', { name: 'Archive' }));
  await waitFor(() => expect(names()).toEqual(['No results yet', 'Oldest start']));
  expect(sent[0]).toMatchObject({ id: data.plans[1]?.id, revision: 1, state: 'archived' });

  await user.click(screen.getByRole('button', { name: 'Archived 2' }));
  expect(names()).toEqual(['Newest start', 'Set aside']);
  await user.click(screen.getByRole('button', { name: 'Actions for Newest start' }));
  expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull();
  await user.click(screen.getByRole('menuitem', { name: 'Start tracking' }));
  await waitFor(() => expect(names()).toEqual(['Set aside']));
  expect(sent[1]).toMatchObject({ state: 'active' });
});

it('says why a change was refused and reads the outcomes again', async () => {
  let reads = 0;
  server.use(
    http.get('/v1/outcomes', () => {
      reads++;
      return HttpResponse.json(several());
    }),
    http.post('/v1/outcomes', () =>
      HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'Tracking changed. Refresh before saving.' } },
        { status: 409 },
      ),
    ),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('button', { name: 'Actions for Newest start' }));
  const before = reads;
  await user.click(await screen.findByRole('menuitem', { name: 'Pause' }));
  expect(await screen.findByText(/Tracking changed/)).toBeVisible();
  await waitFor(() => expect(reads).toBeGreaterThan(before));
});

it('opens outcome results from a link with an uppercase plan ID', async () => {
  mountAt(`/outcomes?plan=${id.toUpperCase()}`);
  expect(await screen.findByRole('button', { name: /pending 20/i })).toBeVisible();
});

it('keeps the webhook selector, delivery filter and history link together', async () => {
  const { user, router } = mountAt(`/outbox/webhooks?hook=${id}`);
  const picker = await screen.findByLabelText('Webhook');
  await waitFor(() => expect(picker).toHaveValue(id));
  await user.selectOptions(picker, '');
  await waitFor(() => expect(router.state.location.search.hook).toBeUndefined());
  await user.selectOptions(picker, id);
  await waitFor(() => expect(router.state.location.search.hook).toBe(id));
  await router.navigate({ to: '/outbox/webhooks', search: {} });
  await waitFor(() => expect(picker).toHaveValue(''));
});

it('selects issue events when following the setup link on the open webhook page', async () => {
  const { router, user } = mountAt('/destinations/webhooks');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Updates');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.test/');
  await user.click(await screen.findByRole('checkbox', { name: 'Activity recorded' }));
  const create = screen.getByRole('button', { name: 'Create webhook' });
  expect(create).toBeEnabled();
  await router.navigate({ to: '/destinations/webhooks', search: { issues: true } });
  const issue = await screen.findByRole('checkbox', { name: 'Issue opened' });
  expect(issue).not.toBeChecked();
  expect(create).toBeDisabled();
  await user.click(issue);
  expect(create).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Analytics events' }));
  expect(await screen.findByRole('checkbox', { name: 'Activity recorded' })).not.toBeChecked();
  expect(router.state.location.search.issues).toBeUndefined();
  expect(create).toBeDisabled();
});

it('keeps the revision the editor opened on after a conflict and refresh', async () => {
  const revisions: number[] = [];
  server.use(
    http.post('/v1/outcomes', async ({ request }) => {
      revisions.push(((await request.json()) as { revision: number }).revision);
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'Tracking changed.' } },
        { status: 409 },
      );
    }),
    http.post('/v1/outcomes/preview', () =>
      HttpResponse.json({ candidates: 0, eligible: 0, note: '' }),
    ),
  );
  const { user, queryClient } = mountAt(`/outcomes?plan=${id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tracking' }));
  const save = await screen.findByRole('button', { name: 'Save and track' });
  await user.click(save);
  expect(await screen.findByText('Tracking changed.')).toBeVisible();
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        plans: [{ ...options.plans[0], revision: 2 }],
      }),
    ),
  );
  await queryClient.invalidateQueries({ queryKey: ['outcomes'] });
  await user.click(save);
  await waitFor(() => expect(revisions).toEqual([1, 1]));
});

it.each(['neither', 'plan', 'result', 'unicode'])('pins a trend for %s', async (groups) => {
  const prefix = 'a'.repeat(144);
  if (groups === 'unicode')
    server.use(
      http.get('/v1/outcomes', () =>
        HttpResponse.json({ ...options, plans: [{ ...options.plans[0], name: `${prefix}🎉` }] }),
      ),
    );
  const grouped = { ...definition, groups: [{ workflow: 'cr_hi' }] };
  if (groups === 'plan')
    server.use(
      http.get('/v1/outcomes', () =>
        HttpResponse.json({
          ...options,
          plans: [{ ...options.plans[0], definition: grouped }],
        }),
      ),
    );
  const source = 'SELECT * FROM outcome_trend($1, $2, $3)';
  const none = { measured: 0, met: 0 };
  let saved: Record<string, unknown> | undefined;
  server.use(
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        revisions: [1],
        definition: groups === 'result' ? grouped : definition,
        counts: { ...counts, met: 0, missed: 0 },
        previous: counts,
        entries: [],
        next: null,
        trend: {
          source,
          rows: [],
          forecast: [],
          candidate: none,
          baseline: none,
          difference: null,
          end: null,
        },
      }),
    ),
    http.get('/v1/reports', () => HttpResponse.json({ reports: saved ? [saved] : [] })),
    http.post('/v1/reports', async ({ request }) => {
      saved = { ...((await request.json()) as Record<string, unknown>), id };
      return HttpResponse.json(saved, { status: 201 });
    }),
  );
  const { user } = mountAt(`/outcomes?plan=${id}`);
  expect(await screen.findByText('Waiting for the first completed window.')).toBeVisible();
  expect(saved).toBeUndefined();
  expect(screen.queryByRole('button', { name: /Sync/ })).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Pin to Home' }));
  expect(await screen.findByRole('button', { name: 'Unpin from Home' })).toBeVisible();
  expect(saved).toMatchObject({
    name: `${groups === 'unicode' ? prefix : groups === 'neither' ? 'Become a regular' : 'Restricted outcome'} · v1 · 60 days`,
    sql: source,
    params: { 1: id, 2: 1, 3: 60 },
    pinned: true,
    chart: { data: { name: 'rows' }, layer: expect.any(Array) },
  });
  expect(saved).not.toHaveProperty('rows');
  expect(screen.getByRole('link', { name: /Open in Reports/ })).toHaveAttribute(
    'href',
    `/reports?open=${id}`,
  );
});

type Group = Test['groups'][number];
type TwoGroups = Test & { groups: [Group, Group] };
const test: TwoGroups = {
  status: 'collecting',
  winner: null,
  people: 186,
  joined: 158,
  finished: 66,
  measured: 66,
  waiting: 92,
  leftOut: { already: 0, merged: 3, unmeasured: 0 },
  started: '2026-11-03T12:00:00Z',
  ended: null,
  expected: '2027-02-01T12:00:00Z',
  groups: [
    {
      workflow: null,
      name: null,
      joined: 79,
      finished: 33,
      met: 10,
      waiting: 46,
      reached: 0,
      failed: 0,
      rate: 10 / 33,
      likely: { lower: 0.17, upper: 0.47 },
      difference: null,
    },
    {
      workflow: 'cr_hi',
      name: 'Say hi',
      joined: 79,
      finished: 33,
      met: 15,
      waiting: 46,
      reached: 77,
      failed: 2,
      rate: 15 / 33,
      likely: { lower: 0.3, upper: 0.62 },
      difference: { estimate: 0.15, lower: -0.08, upper: 0.36, clear: false },
    },
  ],
};
const won: TwoGroups = {
  ...test,
  status: 'winner',
  winner: 1,
  finished: 186,
  measured: 186,
  joined: 186,
  waiting: 0,
  ended: '2026-12-20T12:00:00Z',
  expected: null,
  groups: [
    { ...test.groups[0], joined: 94, finished: 94, met: 28, waiting: 0, rate: 28 / 94 },
    {
      ...test.groups[1],
      joined: 92,
      finished: 92,
      met: 46,
      waiting: 0,
      rate: 0.5,
      difference: { estimate: 0.2, lower: 0.05, upper: 0.34, clear: true },
    },
  ],
};
const tested = { ...definition, groups: [{}, { workflow: 'cr_hi' }], change: 20, people: 186 };
const starts = [
  { id: 'cr_hi', name: 'Say hi', provider: 'n8n' },
  { id: 'cr_invite', name: 'Invite', provider: 'claude_routine' },
];
const comparing = (result: Test, merged = false) => {
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        starts,
        plans: [{ ...options.plans[0], definition: tested }],
        tests: [{ plan: id, ...result }],
      }),
    ),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        revisions: [1],
        definition: tested,
        test: result,
        counts,
        previous: counts,
        entries: [
          {
            id: 'entry',
            member: id,
            name: 'Ada Chen',
            state: 'met',
            start: '2026-11-02T12:00:00Z',
            deadline: '2026-12-02T12:00:00Z',
            observed: '2026-11-19T12:00:00Z',
            reason: null,
            action: null,
            actionAt: null,
            timing: 'unreported',
            group: 1,
            workflow: 'failed',
            merged,
          },
        ],
        next: null,
      }),
    ),
  );
};

it('holds the verdict of a test in the list and on its page', async () => {
  comparing(test);
  const { user } = mountAt('/outcomes');
  const row = await screen.findByRole('row', { name: /Become a regular/ });
  expect(row).toHaveTextContent('2 groups');
  expect(row).toHaveTextContent('25 of 66');
  expect(row).toHaveTextContent('Too early to say · answer around');
  expect(within(row).getByTitle('Compares groups')).toBeVisible();
  await user.click(within(row).getByRole('link', { name: 'Become a regular' }));
  expect(await screen.findByRole('heading', { name: 'Too early to say' })).toBeVisible();
  expect(screen.getByText('66 of 186')).toBeVisible();
  const group = screen.getByRole('row', { name: /Group B: ?Say hi/ });
  expect(group).toHaveTextContent('n8n · 2 didn’t start');
  expect(group).toHaveTextContent('Too early');
  expect(group).toHaveTextContent('−8 to +36 points');
  expect(screen.getByRole('row', { name: /Ada Chen/ })).toHaveTextContent('B · Say hiNov 2Didn’t');
  // Settings are fixed once people join, so the page offers to stop it instead.
  expect(screen.queryByRole('button', { name: 'Edit tracking' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use it for everyone' })).toBeNull();
  let saved: { state?: string } = {};
  server.use(
    http.post('/v1/outcomes', async ({ request }) => {
      saved = (await request.json()) as typeof saved;
      return HttpResponse.json(options.plans[0]);
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Stop test' }));
  await waitFor(() => expect(saved).toMatchObject({ state: 'paused', definition: tested }));
});

it('formats large counts and wraps the goal totals in the list and the groups', async () => {
  comparing({
    ...test,
    people: 20000,
    finished: 12000,
    measured: 12000,
    waiting: 2000,
    joined: 14000,
    groups: test.groups.map((g) => ({
      ...g,
      joined: 7000,
      finished: 6000,
      met: 3000,
      waiting: 1000,
    })),
  });
  const { user } = mountAt('/outcomes');
  expect(await screen.findByText('6,000 of 12,000')).toHaveClass('whitespace-normal');
  await user.click(screen.getByRole('link', { name: 'Become a regular' }));
  expect(await screen.findByText('12,000 of 20,000')).toBeVisible();
  for (const cell of screen.getAllByText('3,000 of 6,000'))
    expect(cell).toHaveClass('whitespace-normal');
  expect(screen.getByRole('button', { name: 'Finished 12,000' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Waiting 2,000' })).toBeVisible();
});

it('filters the people in a test by group and by where they are', async () => {
  comparing(test);
  const { user } = mountAt(`/outcomes?plan=${id}`);
  await screen.findByRole('row', { name: /Ada Chen/ });
  const asked: string[] = [];
  server.use(
    http.get('/v1/outcomes/:id', ({ request }) => {
      asked.push(new URL(request.url).search);
      return HttpResponse.json({
        revision: 1,
        revisions: [1],
        definition: tested,
        test,
        counts,
        previous: counts,
        entries: [],
        next: null,
      });
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Left out 3' }));
  await waitFor(() => expect(asked.at(-1)).toContain('measured=no'));
  await user.selectOptions(await screen.findByRole('combobox', { name: 'Group' }), '1');
  await waitFor(() => expect(asked.at(-1)).toContain('group=1'));
});

it.each([
  {
    total: 3750,
    a: 3750,
    b: 3735,
    winner: 0,
    lower: -0.00659,
    upper: -0.00212,
    label: /▼\s*0\.4 points/,
  },
  { total: 1000, a: 400, b: 575, winner: 1, lower: 0.13, upper: 0.22, label: /▲\s*18 points/ },
])(
  'keeps the direction and rounds the gain for $b of $total',
  async ({ total, a, b, winner, lower, upper, label }) => {
    comparing({
      ...won,
      winner,
      people: total * 2,
      joined: total * 2,
      finished: total * 2,
      measured: total * 2,
      groups: [
        { ...won.groups[0], joined: total, finished: total, met: a, rate: a / total },
        {
          ...won.groups[1],
          joined: total,
          finished: total,
          met: b,
          rate: b / total,
          difference: { estimate: b / total - a / total, lower, upper, clear: true },
        },
      ],
    });
    const { user } = mountAt('/outcomes');
    const row = await screen.findByRole('row', { name: /Become a regular/ });
    if (winner === 1) expect(row).toHaveTextContent('58%');
    await user.click(within(row).getByRole('link', { name: 'Become a regular' }));
    const group = await screen.findByRole('row', { name: /Group B: ?Say hi/ });
    expect(group).toHaveTextContent(label);
    if (winner === 1) expect(group).toHaveTextContent('58%');
  },
);

it('exports the original result and the reason a merged entry was left out', async () => {
  comparing(test, true);
  const create = vi.fn((_blob: Blob) => 'blob:outcomes');
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = vi.fn();
    },
  );
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    const { user } = mountAt(`/outcomes?plan=${id}`);
    await user.click(await screen.findByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    const blob = create.mock.calls[0]?.[0];
    if (!blob) throw new Error('Missing CSV');
    const csv = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(blob);
    });
    expect(csv).toContain('"met","unreported","Merged accounts","B","failed"');
  } finally {
    click.mockRestore();
  }
});

it('gives the winner of a test to everyone, once confirmed', async () => {
  comparing(won);
  const { user } = mountAt(`/outcomes?plan=${id}`);
  expect(await screen.findByRole('heading', { name: 'Say hi won' })).toBeVisible();
  expect(
    screen.getByText('50% succeeded, against 30% with no action. Expect a gain of 5 to 34 points.'),
  ).toBeVisible();
  let saved: { definition?: Definition; state?: string } | undefined;
  server.use(
    http.post('/v1/outcomes', async ({ request }) => {
      saved = (await request.json()) as typeof saved;
      return HttpResponse.json(options.plans[0]);
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Use it for everyone' }));
  const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
  expect(saved).toBeUndefined();
  await user.click(within(dialog).getByRole('button', { name: 'Use it for everyone' }));
  await waitFor(() => expect(saved?.state).toBe('active'));
  expect(saved?.definition).toEqual({ ...definition, groups: [{ workflow: 'cr_hi' }] });
});

it.each([7, 20])('preserves the saved target on a draft at %i points', async (change) => {
  const saved = { ...tested, change, people: 400 };
  const plan = { ...options.plans[0], state: 'draft', definition: saved };
  let previewed: Definition | undefined;
  let written: Definition | undefined;
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json({ ...options, starts, plans: [plan] })),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({ revision: 1, definition: saved, counts, entries: [], next: null }),
    ),
    http.post('/v1/outcomes/preview', async ({ request }) => {
      previewed = ((await request.json()) as { definition: Definition }).definition;
      return HttpResponse.json({
        candidates: 120,
        eligible: 120,
        breakdown: [],
        examples: [],
        note: '',
        forecast: {
          baseline: 0.5,
          monthly: 60,
          sizes: [{ change: 20, people: 186, joinDays: 93, days: 123 }],
          clashes: [],
        },
      });
    }),
    http.post('/v1/outcomes', async ({ request }) => {
      written = ((await request.json()) as { definition: Definition }).definition;
      return HttpResponse.json(plan);
    }),
  );
  const { user } = mountAt(`/outcomes?plan=${id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tracking' }));
  await screen.findByText(/60 people a month qualify/);
  expect(screen.queryByText(/Nobody has qualified/)).toBeNull();
  expect(previewed?.change).toBe(change);
  expect(screen.getByText(/Saved target of 400 people/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Start test' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(written).toEqual(saved));
});

it.each(['reply', 'contribution', 'activity'] as const)(
  'distinguishes %s goals by source in the list',
  (kind) => {
    const d = {
      ...blank,
      goal: kind,
      source: 'github',
      ...(kind === 'activity' ? { goalActivity: 'issue' } : {}),
    };
    const o = named({ ...options, plans: [] });
    expect(goal(d, o)).toContain(' on GitHub within');
    expect(goal({ ...d, source: 'slack' }, o)).toContain(' on Slack within');
  },
);

it('sets up a test from the builder', async () => {
  let previewed: Definition | undefined;
  let saved: { definition?: Definition; state?: string } | undefined;
  let patched: unknown;
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json({ ...options, starts })),
    http.post('/v1/outcomes/preview', async ({ request }) => {
      previewed = ((await request.json()) as { definition: Definition }).definition;
      return HttpResponse.json({
        candidates: 40,
        eligible: 40,
        breakdown: [],
        examples: [],
        note: '',
        ...((previewed.groups?.length ?? 0) > 1
          ? {
              forecast: {
                baseline: 0.3,
                monthly: 2000,
                sizes: [
                  { change: 20, people: 18600, joinDays: 279, days: 309 },
                  { change: 30, people: 84, joinDays: 126, days: 156 },
                ],
                clashes: patched ? [] : [{ workflow: 'cr_hi', topic: 'activity.created' }],
              },
            }
          : {}),
      });
    }),
    http.get('/v1/destinations/:id', () =>
      HttpResponse.json({
        id: 'cr_hi',
        type: 'n8n',
        topics: ['activity.created', 'member.created'],
        filters: { 'activity.created': { source: 'slack' } },
      }),
    ),
    http.patch('/v1/destinations/:id', async ({ request }) => {
      patched = await request.json();
      return HttpResponse.json({ id: 'cr_hi', type: 'n8n', topics: ['member.created'] });
    }),
    http.post('/v1/outcomes', async ({ request }) => {
      saved = (await request.json()) as typeof saved;
      return HttpResponse.json(options.plans[0]);
    }),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('button', { name: 'Track an outcome' }));
  await user.click(screen.getByRole('button', { name: /Do newcomers become regulars/ }));
  expect(await screen.findByText('40 people would have qualified')).toBeVisible();
  await user.click(screen.getByRole('radio', { name: 'Compare groups' }));
  expect(screen.getAllByText('50%')).toHaveLength(2);
  // Nothing starts until every group has something chosen for it.
  expect(screen.getByRole('button', { name: 'Start test' })).toBeDisabled();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Group B' }), 'cr_hi');
  expect(await screen.findByText('You’d have an answer in about 10 months')).toBeVisible();
  expect(previewed).not.toHaveProperty('change');
  expect(screen.getByText('18,600, or 9,300 in each group')).toBeVisible();
  expect(screen.getByText(/2,000 people a month qualify/)).toBeVisible();
  expect(screen.getByText(/Or look for a 30-point change/)).toHaveTextContent('about 5 months');

  await user.click(screen.getByRole('button', { name: 'Start it from this test' }));
  const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
  await user.click(within(dialog).getByRole('button', { name: 'Start it from this test' }));
  await waitFor(() => expect(patched).toEqual({ topics: ['member.created'], filters: {} }));
  await waitFor(() => expect(screen.queryByText('Group A would get it too.')).toBeNull());

  // Choosing what another group has swaps the two.
  await user.selectOptions(screen.getByRole('combobox', { name: 'Group A' }), 'cr_hi');
  expect(screen.getByRole('combobox', { name: 'Group B' })).toHaveValue('none');
  await screen.findByText('You’d have an answer in about 10 months');
  await user.selectOptions(
    screen.getByRole('combobox', { name: 'Smallest change worth finding' }),
    '30',
  );
  expect(screen.getByText('Starting the test runs the chosen workflow for group A.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Start test' }));
  await waitFor(() => expect(saved?.state).toBe('active'));
  expect(saved?.definition).toMatchObject({
    groups: [{ workflow: 'cr_hi' }, {}],
    change: 30,
    people: 84,
  });
});

it('asks a question that fits what the groups get', () => {
  const o = { ...options, starts } as unknown as Options;
  expect(question(tested as Definition, o)).toBe(
    'Does “Say hi” help members enter Regulars within 30 days of their first contribution?',
  );
  expect(
    question(
      { ...tested, groups: [{ workflow: 'cr_hi' }, { workflow: 'cr_invite' }] } as Definition,
      o,
    ),
  ).toBe('Which action helps members enter Regulars within 30 days of their first contribution?');
});

it.each([
  ['event_rsvp', 'rsvp', 'RSVPed to an event'],
  ['comment', 'comment_created', 'Left a comment'],
  ['talk_given', 'talk__given', 'Talk given'],
  ['talk', 'talk_', 'Talk'],
] as const)(
  'distinguishes %s in the picker and every outcome sentence',
  (startActivity, goalActivity, verb) => {
    const o = named({
      ...options,
      activities: [startActivity, goalActivity, 'other'].map((id) => ({ id, name: id })),
    } as Options);
    const d: Definition = {
      ...blank,
      start: 'activity',
      goal: 'activity',
      startActivity,
      goalActivity,
    };
    const start = `${verb} · ${startActivity}`;
    const end = `${verb} · ${goalActivity}`;
    expect(o.activities.map((a) => a.name)).toEqual([start, end, 'Other']);
    expect(startText(d, o)).toBe(start);
    expect(startPoint(d, o)).toContain(start);
    expect(success(d, o)).toBe(end);
    expect(goal(d, o)).toContain(end);
    expect(question(d, o)).toContain(start);
    expect(question(d, o)).toContain(end);
  },
);

it('keeps distinct activity names when a saved outcome uses a type outside the latest events', () => {
  const definition = {
    ...blank,
    start: 'activity',
    goal: 'activity',
    startActivity: 'rsvp',
    goalActivity: 'event_rsvp',
  } as Definition;
  const o = named({
    ...options,
    plans: [{ ...options.plans[0], definition }],
    activities: [{ id: 'rsvp', name: 'rsvp' }],
  } as Options);
  expect(o.activities).toEqual([{ id: 'rsvp', name: 'RSVPed to an event · rsvp' }]);
  expect(goal(definition, o)).toContain('RSVPed to an event · event_rsvp');
});

const milestones: Options['milestones'] = [
  { id: 'journey_completed', sources: ['tightknit'] },
  { id: 'milestone_completed', sources: ['tightknit'] },
  { id: 'award_given', sources: ['tightknit', 'discourse'] },
];
const journeys = [
  { id: 'one', name: 'Onboarding', steps: [{ id: 'a', name: 'Profile' }] },
  { id: 'two', name: 'Advanced', steps: [] },
];

it('keeps the comparison question when a workflow still needs connecting', async () => {
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('button', { name: 'Track an outcome' }));
  await user.click(screen.getByRole('button', { name: /Do newcomers become regulars/ }));
  await user.click(screen.getByRole('radio', { name: 'Compare groups' }));
  expect(screen.getByText('Connect a workflow first')).toBeVisible();
  expect(screen.getByText('Connect a workflow to preview recent matches.')).toBeVisible();
  expect(screen.getByText(/^Which action helps members/)).toBeVisible();
  expect(screen.queryByText(/Choose a starting event and a goal/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Start test' })).toBeDisabled();
});

it('names milestone starts and goals in the question and results', () => {
  const o = named({ ...options, plans: [], journeys, milestones });
  const d: Definition = {
    ...blank,
    goal: 'milestone',
    goalMilestone: 'journey_completed',
    goalJourney: 'one',
    hours: 720,
  };
  expect(question(d, o)).toBe(
    'Do members complete the Onboarding journey within 30 days of their first contribution?',
  );
  expect(goal(d, o)).toBe('Complete the Onboarding journey within 30 days');
  expect(success({ ...d, goalJourney: 'gone' }, o)).toContain('Unavailable');
  const from: Definition = {
    ...blank,
    start: 'milestone',
    startMilestone: 'journey_completed',
    startJourney: 'one',
  };
  expect(canCompare(from)).toBe(true);
  expect(startText(from, o)).toBe('Completes the Onboarding journey');
  expect(startPoint(from, o)).toBe('completing the Onboarding journey');
  expect(
    startText({ ...from, startMilestone: 'milestone_completed', startStep: 'gone' }, o),
  ).toContain('Unavailable');
});
it('chooses milestones on a phone and clears dependent choices before saving', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  let saved: unknown;
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json({ ...options, milestones, journeys })),
    http.post('/v1/outcomes/preview', () => HttpResponse.json({ candidates: 0, eligible: 0 })),
    http.post('/v1/outcomes', async ({ request }) => {
      saved = await request.json();
      return HttpResponse.json(options.plans[0]);
    }),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByRole('button', { name: /Track an outcome/ }));
  await user.click(screen.getByRole('button', { name: 'Create a custom outcome' }));
  await user.type(screen.getByLabelText('Name'), 'Milestones');
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  await user.click(button(/Choose a starting event/));
  await user.click(screen.getByRole('button', { name: /Start event/ }));
  await user.click(screen.getByRole('menuitemradio', { name: /Reaches a milestone/ }));
  const pick = (label: string, value: string) =>
    user.selectOptions(screen.getByLabelText(label), value);
  await pick('Starting milestone', 'milestone_completed');
  await pick('Starting journey', 'one');
  await pick('Starting step', 'a');
  await pick('Starting journey', 'two');
  expect(screen.getByLabelText('Starting step')).toHaveValue('');
  await pick('Starting milestone', 'award_given');
  expect(screen.queryByLabelText('Starting journey')).toBeNull();
  await pick('Starting source', 'discourse');
  await pick('Starting milestone', 'journey_completed');
  await pick('Starting milestone', 'award_given');
  expect(screen.getByLabelText('Starting source')).toHaveValue('');
  await pick('Starting source', 'tightknit');
  await user.click(button('Done'));
  await user.click(button(/Choose a goal/));
  await pick('Success', 'milestone');
  await user.click(button('Done'));
  expect(button('Start tracking')).toBeDisabled();
  await user.click(button(/^Success/));
  await pick('Target milestone', 'milestone_completed');
  await pick('Target journey', 'one');
  await pick('Target step', 'a');
  expect(screen.queryByLabelText('Target source')).toBeNull();
  await user.click(button('Done'));
  await user.click(button('Start tracking'));
  await waitFor(() =>
    expect(saved).toMatchObject({
      state: 'active',
      definition: {
        ...blank,
        start: 'milestone',
        startMilestone: 'award_given',
        startSource: 'tightknit',
        goal: 'milestone',
        goalMilestone: 'milestone_completed',
        goalJourney: 'one',
        goalStep: 'a',
      },
    }),
  );
  expect(saved).not.toHaveProperty('definition.startJourney');
  expect(saved).not.toHaveProperty('definition.startStep');
});

it('keeps an unavailable webhook filter visible until the owner clears or replaces it', async () => {
  let segments = options.segments;
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json({ ...options, segments })),
    http.get('/v1/signal-webhooks', () =>
      HttpResponse.json({
        topics: ['segment.member_entered'],
        hooks: [],
        deliveries: [],
        next: null,
      }),
    ),
    http.post('/v1/signal-webhooks', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ signingSecret: null });
    }),
  );
  const { user, queryClient } = mountAt('/destinations/webhooks');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Joins');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.test/events');
  await user.click(await screen.findByRole('checkbox', { name: 'Member joins a segment' }));
  const picker = screen.getByLabelText('Segment changes');
  await user.selectOptions(picker, id);
  const save = screen.getByRole('button', { name: 'Create webhook' });
  expect(save).toBeEnabled();
  segments = [];
  await act(() => queryClient.refetchQueries({ queryKey: ['outcomes'] }));
  await waitFor(() => expect(picker).toHaveDisplayValue('Selection unavailable'));
  expect(save).toBeDisabled();
  await user.selectOptions(picker, '');
  await user.click(save);
  await screen.findByText('Signing secret unavailable');
  expect(writes).toEqual([expect.objectContaining({ filters: {} })]);
});

it('names activity types and clears the filters once a webhook is created', async () => {
  const bodies: { filters?: unknown }[] = [];
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        activities: [{ id: 'event_registered', name: 'event_registered' }],
      }),
    ),
    http.post('/v1/signal-webhooks', async ({ request }) => {
      bodies.push((await request.json()) as { filters?: unknown });
      return HttpResponse.json({ signingSecret: 'sample-secret' });
    }),
  );
  const { user } = mountAt('/destinations/webhooks');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Signups');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.test/');
  await user.click(await screen.findByRole('checkbox', { name: 'Activity recorded' }));
  const filter = screen.getByLabelText('Activity events');
  await user.selectOptions(filter, 'Registered for an event');
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await screen.findByText('sample-secret');
  expect(bodies[0]?.filters).toEqual({ activity: 'event_registered' });
  expect(screen.getByLabelText('Activity events')).toHaveValue('');
});

it('ignores Enter during composition in the outcome name', async () => {
  const { user } = mountAt(`/outcomes?plan=${id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tracking' }));
  await user.click(await screen.findByRole('button', { name: 'Rename outcome' }));
  const input = screen.getByLabelText('Name');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(input).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input).not.toBeInTheDocument();
});

it('adopts the displayed revision only after resetting conflicting tracking edits', async () => {
  const writes: unknown[] = [];
  server.use(
    http.post('/v1/outcomes', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ id });
    }),
    http.post('/v1/outcomes/preview', () =>
      HttpResponse.json({ candidates: 0, eligible: 0, note: '' }),
    ),
  );
  const { user, queryClient } = mountAt(`/outcomes?plan=${id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tracking' }));
  await user.click(await screen.findByRole('button', { name: 'Rename outcome' }));
  const name = screen.getByLabelText('Name');
  fireEvent.change(name, { target: { value: 'Mine' } });
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({
        ...options,
        plans: [{ ...options.plans[0], revision: 2, name: 'Theirs' }],
      }),
    ),
  );
  await act(() => queryClient.invalidateQueries({ queryKey: ['outcomes'] }));
  await user.click(await screen.findByRole('button', { name: 'Reset conflicting edits' }));
  expect(name).toHaveValue('Theirs');
  fireEvent.change(name, { target: { value: 'Agreed' } });
  await user.click(screen.getByRole('button', { name: 'Save and track' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({ revision: 2, name: 'Agreed' });
});
