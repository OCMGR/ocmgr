/**
 * The Outbox, Needs attention and agent action lists when there is little
 * room or a read fails: nothing the wide list says may be lost.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const at = new Date().toISOString();
const broken = () =>
  HttpResponse.json(
    { error: { code: 'DATABASE', message: 'Database unavailable' } },
    { status: 503 },
  );
const phone = () =>
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
/** Every box on the page measures this wide. */
const boxes = (width: number) =>
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);

const issue = {
  id: '018f0000-0000-7000-8000-000000000201',
  kind: 'issue',
  reason: 'failed',
  service: 'HubSpot',
  state: 'open',
  impact: 3,
  assignee: null,
  connection_id: null,
  updatedAt: at,
};
const action = (id: string, kind = 'thanks') => ({
  id,
  kind,
  state: 'succeeded',
  evidence: 'reported',
  provider: 'agent',
  actor: 'Community agent',
  member_id: 'mem-1',
  member_name: 'Ada Lovelace',
  occurred_at: at,
});

beforeEach(() => {
  reset();
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 1, requests: 2, mine: 4, items: [], asOf: at }),
    ),
    http.get('/v1/attention', () => HttpResponse.json({ items: [issue], nextCursor: null })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps an issue’s impact and assignee on a phone', async () => {
  phone();
  mountAt('/attention');
  const row = await screen.findByRole('row', { name: /HubSpot/ });
  expect(within(row).getByText('3 updates · Unassigned')).toBeInTheDocument();
});

it.each([
  [1000, 'Issue · HubSpot', 5],
  [800, 'Issue · HubSpot · 3 updates', 4],
  [600, 'Issue · HubSpot · 3 updates · Unassigned', 3],
])('moves a dropped column under the name at %i px', async (width, line, columns) => {
  boxes(width);
  mountAt('/attention');
  const row = await screen.findByRole('row', { name: /HubSpot/ });
  expect(within(row).getByText(line)).toBeInTheDocument();
  expect(within(row).getAllByRole('cell')).toHaveLength(columns);
});

it('puts a member’s actions in two lanes when the page leaves little room', async () => {
  boxes(328);
  server.use(
    http.get('/v1/members/:id/timeline', () => HttpResponse.json({ items: [], nextCursor: null })),
    http.get('/v1/community-actions', () =>
      HttpResponse.json({ actions: [action('a1')], nextCursor: null }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const choices = within(await screen.findByRole('group', { name: 'History type' }));
  await user.click(choices.getByRole('button', { name: 'Actions' }));
  const row = await screen.findByRole('row', { name: /Community agent/ });
  expect(within(row).getAllByRole('cell')).toHaveLength(2);
  expect(within(row).getByText('Community agent · Reported')).toBeInTheDocument();
});

it('keeps loaded actions when the next page or a refresh fails', async () => {
  let failing = true;
  server.use(
    http.get('/v1/community-actions', ({ request }) => {
      if (!new URL(request.url).searchParams.get('cursor'))
        return HttpResponse.json({ actions: [action('a1')], nextCursor: 'more' });
      return failing ? broken() : HttpResponse.json({ actions: [action('a2', 'welcome')] });
    }),
  );
  const { user, queryClient } = mountAt('/automations?view=actions');
  await screen.findByRole('row', { name: /Ada Lovelace/ });
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load more actions.');
  expect(screen.getByRole('row', { name: /Ada Lovelace/ })).toBeVisible();
  failing = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getAllByRole('row', { name: /Ada Lovelace/ })).toHaveLength(2));
  expect(screen.queryByRole('alert')).toBeNull();

  server.use(http.get('/v1/community-actions', broken));
  await queryClient.invalidateQueries({ queryKey: ['community-actions'] });
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the latest actions.');
  expect(screen.getAllByRole('row', { name: /Ada Lovelace/ })).toHaveLength(2);
});

it('keeps a member’s loaded history when earlier entries fail to load', async () => {
  const entry = { type: 'activity', id: 't1', at, kind: 'post', source: 'slack', title: 'Hello' };
  server.use(
    http.get('/v1/members/:id/timeline', ({ request }) =>
      new URL(request.url).searchParams.get('cursor')
        ? broken()
        : HttpResponse.json({ items: [entry], nextCursor: 'more' }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('Hello');
  await user.click(screen.getByRole('button', { name: 'Earlier history' }));
  expect(await screen.findByText('Couldn’t load earlier history.')).toBeVisible();
  expect(screen.getByText('Hello')).toBeVisible();
});

it('names each folded filter on a phone and takes it off', async () => {
  phone();
  const seen: URLSearchParams[] = [];
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      seen.push(new URL(request.url).searchParams);
      return HttpResponse.json({ deliveries: [], remoteThrough: at });
    }),
  );
  const { user } = mountAt('/outbox');
  const toggle = await screen.findByRole('button', { name: 'Filter deliveries' });
  expect(screen.queryByRole('region', { name: 'Active filters' })).toBeNull();
  await user.click(toggle);
  await user.selectOptions(screen.getByLabelText('Reason for attention'), 'input');
  await user.selectOptions(screen.getByLabelText('Workflow'), 'waiting');
  await user.selectOptions(screen.getByLabelText('Time range'), '1');
  // The open filters already show their own values.
  expect(screen.queryByRole('region', { name: 'Active filters' })).toBeNull();
  await user.click(toggle);
  const active = screen.getByRole('region', { name: 'Active filters' });
  expect(within(active).getByText('Needs input')).toBeVisible();
  expect(within(active).getByText('Workflow: Waiting')).toBeVisible();
  await user.click(within(active).getByRole('button', { name: 'Remove filter: Last 24 hours' }));
  await user.click(within(active).getByRole('button', { name: 'Remove filter: Needs input' }));
  await user.click(
    within(active).getByRole('button', { name: 'Remove filter: Workflow: Waiting' }),
  );
  expect(screen.queryByRole('region', { name: 'Active filters' })).toBeNull();
  await waitFor(() => {
    expect(seen.at(-1)?.has('attention')).toBe(false);
    expect(seen.at(-1)?.has('workflow')).toBe(false);
  });
});

const delivery = {
  id: 'd1',
  destinationId: 'dest-1',
  topic: 'member.created',
  subject: 'Ada Lovelace',
  createdAt: at,
  updatedAt: at,
  status: 'received',
  channel: 'webhook',
  attempts: 1,
};
const event = {
  id: 'e1',
  topic: 'member.created',
  occurredAt: at,
  status: 'published',
  payload: {},
};

/** Three lists that show one page at a time, and the words each one uses. */
const paged = [
  {
    path: '/outbox',
    url: '/v1/events/outbox',
    body: (id: string, nextCursor: string | null) => ({
      deliveries: [{ ...delivery, id, subject: `Subject ${id}` }],
      nextCursor,
      remoteThrough: at,
    }),
    text: (id: string) => `Subject ${id}`,
    older: 'Older deliveries',
    newer: 'Newer',
    failed: 'Couldn’t load older deliveries.',
  },
  {
    path: '/outbox?view=events',
    url: '/v1/events',
    body: (id: string, nextCursor: string | null) => ({
      events: [{ ...event, id, topic: id === 'one' ? 'member.created' : 'member.merged' }],
      nextCursor,
    }),
    text: (id: string) => (id === 'one' ? /created|joined|added|new/i : /merge/i),
    older: 'Older events',
    newer: 'Newer',
    failed: 'Couldn’t load older events.',
  },
  {
    path: '/attention',
    url: '/v1/attention',
    body: (id: string, nextCursor: string | null) => ({
      items: [{ ...issue, id, service: `Service ${id}` }],
      nextCursor,
    }),
    text: (id: string) => `Service ${id}`,
    older: 'Next',
    newer: 'Previous',
    failed: 'Couldn’t load the next page.',
  },
];

it.each(paged)('keeps the page on screen when an older one fails: $path', async (list) => {
  let failing = true;
  server.use(
    http.get(list.url, ({ request }) => {
      if (!new URL(request.url).searchParams.get('cursor'))
        return HttpResponse.json(list.body('one', 'more'));
      return failing ? broken() : HttpResponse.json(list.body('two', null));
    }),
  );
  const { user } = mountAt(list.path);
  const row = (id: string) => ({
    name: typeof list.text(id) === 'string' ? new RegExp(String(list.text(id))) : list.text(id),
  });
  await user.click(await screen.findByRole('button', { name: list.older }));
  expect(await screen.findByText(list.failed)).toBeVisible();
  expect(screen.getByRole('row', row('one'))).toBeVisible();
  // The page on screen is still the first one, so there is nothing newer.
  expect(screen.queryByRole('button', { name: list.newer })).toBeNull();
  // Both ways to ask again ask for the page that failed.
  await user.click(screen.getByRole('button', { name: list.older }));
  expect(await screen.findByText(list.failed)).toBeVisible();
  failing = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('row', row('two'))).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(screen.getByRole('button', { name: list.newer }));
  expect(await screen.findByRole('row', row('one'))).toBeVisible();
});

it('does not show one filter’s rows in place of another’s', async () => {
  server.use(
    http.get('/v1/attention', ({ request }) =>
      new URL(request.url).searchParams.get('kind')
        ? broken()
        : HttpResponse.json({ items: [issue], nextCursor: null }),
    ),
  );
  const { user } = mountAt('/attention');
  await screen.findByRole('row', { name: /HubSpot/ });
  await user.click(screen.getByRole('button', { name: /^Requests/ }));
  expect(await screen.findByText('Couldn’t load issues and requests.')).toBeVisible();
  expect(screen.queryByRole('row', { name: /HubSpot/ })).toBeNull();
});
