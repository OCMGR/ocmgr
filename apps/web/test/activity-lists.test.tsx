/**
 * The Outbox, Needs attention and agent action lists when there is little
 * room or a read fails: nothing the wide list says may be lost.
 */
import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SESSION_KEY } from '../src/api/session.js';
import { usePages } from '../src/ui/usePages.js';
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

it.each([
  ['/automations?view=actions', 1000],
  ['/automations?view=actions', 328],
  ['/members/mem-1', 1000],
] as const)('shows limited outreach as plain text on %s at %i px', async (path, width) => {
  boxes(width);
  const limited = {
    id: 'a1',
    kind: 'thanks',
    state: 'succeeded',
    evidence: 'reported',
    record_type: 'intervention',
    limited: true,
    actor: 'another_reporter',
    parent_id: null,
    run_id: null,
  };
  server.use(
    http.get('/v1/community-actions', () =>
      HttpResponse.json({
        actions: [{ ...limited, member_id: 'mem-1', occurred_at: at }],
        nextCursor: null,
      }),
    ),
    http.get('/v1/members/:id/timeline', () =>
      HttpResponse.json({
        items: [{ ...limited, type: 'action', at }],
        nextCursor: null,
      }),
    ),
  );
  mountAt(path);
  const row = await screen.findByRole('row', { name: /Another teammate or agent/ });
  expect(row).toHaveTextContent(/thanks/i);
  expect(row).not.toHaveClass('cursor-pointer');
  expect(row.querySelector('button, [data-row-link]')).toBeNull();
  if (path.startsWith('/automations'))
    expect(within(screen.getByLabelText('Reported by')).getAllByRole('option')).toHaveLength(1);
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

it('starts at the first page in the same render that changes the view', () => {
  const cursors: (string | undefined)[] = [];
  const { result, rerender } = renderHook(
    ({ view }) => {
      const pages = usePages(view);
      cursors.push(pages.cursor);
      return pages;
    },
    { initialProps: { view: 'first' } },
  );
  act(() => result.current.go(['page-2']));
  expect(result.current.cursor).toBe('page-2');
  cursors.length = 0;
  rerender({ view: 'second' });
  expect(new Set(cursors)).toEqual(new Set([undefined]));
  // Nor does the old page come back with the old view.
  rerender({ view: 'first' });
  expect(result.current.cursor).toBeUndefined();
});

it('never sends one filter’s cursor with another that came from the address', async () => {
  const seen: { service: string | null; cursor: string | null }[] = [];
  server.use(
    http.get('/v1/attention', ({ request }) => {
      const { searchParams } = new URL(request.url);
      const service = searchParams.get('service');
      const cursor = searchParams.get('cursor');
      seen.push({ service, cursor });
      return HttpResponse.json({
        items: [{ ...issue, service: `${service ?? 'Any'} ${cursor ?? 'first'}` }],
        nextCursor: cursor ? null : 'more',
      });
    }),
  );
  const { user, router } = mountAt('/attention');
  await user.click(await screen.findByRole('button', { name: 'Next' }));
  await screen.findByRole('row', { name: /Any more/ });
  await act(() => router.navigate({ to: '/attention', search: { service: 'Slack' } }));
  expect(await screen.findByRole('row', { name: /Slack first/ })).toBeVisible();
  expect(seen.filter((r) => r.service === 'Slack')).toEqual([{ service: 'Slack', cursor: null }]);
  expect(screen.queryByRole('button', { name: 'Previous' })).toBeNull();
});

/*
 * The delivery and receipt keys do not name the workspace. They need not: the
 * session binding clears every cached read and loads a fresh document when the
 * workspace changes, and hashes the workspace into each key until then.
 */
it('keeps no deliveries and asks for none after a switch to another workspace', async () => {
  let asked = 0;
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      asked++;
      const cursor = new URL(request.url).searchParams.get('cursor');
      return HttpResponse.json({
        deliveries: [{ ...delivery, id: cursor ?? 'one', subject: `Subject ${cursor ?? 'one'}` }],
        nextCursor: cursor ? null : 'two',
        remoteThrough: at,
      });
    }),
  );
  const { user, queryClient, reload } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: 'Older deliveries' }));
  await screen.findByRole('row', { name: /Subject two/ });
  const before = asked;
  setAuth({ activeWorkspaceId: 'ws-2' });
  await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
  expect(await screen.findByText('Your session changed. Reloading…')).toBeVisible();
  expect(reload).toHaveBeenCalledOnce();
  expect(screen.queryByRole('row')).toBeNull();
  const kept = queryClient.getQueryCache().findAll({ queryKey: ['outbox'] });
  expect(kept.filter((q) => q.state.data !== undefined)).toEqual([]);
  expect(asked).toBe(before);
});

it('names who recorded an action rather than showing an ID', async () => {
  boxes(1000);
  const { provider: _, ...reported } = action('a1');
  server.use(
    http.get('/v1/workspace-users', () =>
      HttpResponse.json({ users: [{ userId: 'user-9', name: 'Grace Hopper' }], invitations: [] }),
    ),
    http.get('/v1/community-actions', () =>
      HttpResponse.json({
        actions: [
          { ...reported, actor: 'user:user-9' },
          { ...reported, id: 'a2', actor: 'user:someone-gone' },
          { ...reported, id: 'a3', actor: 'api:0123456789ab' },
          { ...reported, id: 'a4', actor: 'operator:ada' },
        ],
        nextCursor: null,
      }),
    ),
  );
  mountAt('/automations?view=actions');
  expect(await screen.findByRole('row', { name: /Grace Hopper/ })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /A teammate/ })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /Agent 01234567/ })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /ada \(terminal\)/ })).toBeInTheDocument();
  expect(
    within(screen.getByLabelText('Reported by')).getByRole('option', { name: 'Grace Hopper' }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/user:/)).toBeNull();
});

it('says an untitled activity’s type once in a member’s history', async () => {
  const entry = { type: 'activity', source: 'generic', kind: 'message', at };
  server.use(
    http.get('/v1/members/:id/timeline', () =>
      HttpResponse.json({
        items: [
          { ...entry, id: 't1' },
          { ...entry, id: 't2', title: 'Release notes' },
        ],
        nextCursor: null,
      }),
    ),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByText(/Push API · Posted a message/)).toBeInTheDocument();
  expect(screen.getAllByText(/Posted a message/)).toHaveLength(2);
});
