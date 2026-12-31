import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { ActivityEvent } from '../src/api/client.js';
import { feedKey } from '../src/api/queries/keys.js';
import { collapseActivity, stripRange } from '../src/screens/Activity.js';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const now = new Date();
const day = (offset: number) => {
  const d = new Date(now);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const event = (id: string, extra = {}) => ({
  id,
  memberId: 'mem-1',
  identityId: 'i1',
  actor: 'github:ada',
  actorName: 'Ada',
  source: 'github',
  type: 'issue',
  ref: 'org/sdk',
  title: `Question ${id}`,
  url: `https://github.com/org/sdk/issues/${id}`,
  occurredAt: new Date(Date.now() - 3 * 86400000).toISOString(),
  needsReply: true,
  tags: [],
  tone: null,
  toneCalibrated: false,
  ...extra,
});
const daily = Array.from({ length: 30 }, (_, i) => ({ date: day(i - 29), count: i + 1 }));
const oneEvent = daily.map((d, i) => ({ ...d, count: i === 0 ? 1 : 0 }));
let volume = daily;
let handled = new Set<string>();
let calls: { method: string; url: URL; body?: unknown }[] = [];
let rows = [event('a')];
beforeEach(() => {
  reset();
  volume = daily;
  handled = new Set();
  calls = [];
  rows = [event('a')];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const url = new URL(request.url);
      calls.push({ method: 'GET', url });
      const list = rows.filter(
        (e) => !url.searchParams.has('exclude_activity_tags') || !handled.has(e.id),
      );
      return HttpResponse.json({
        events: url.searchParams.get('include')?.includes('actor')
          ? list.map((e) => ({ ...e, tags: handled.has(e.id) ? ['handled'] : e.tags }))
          : [],
        total: list.length,
        limit: 25,
        daily: volume,
      });
    }),
    http.post('/v1/activity/:id/tags', async ({ request, params }) => {
      calls.push({ method: 'POST', url: new URL(request.url), body: await request.json() });
      handled.add(String(params.id));
      return HttpResponse.json({ tag: 'handled' });
    }),
    http.delete('/v1/activity/:id/tags/handled', ({ request, params }) => {
      calls.push({ method: 'DELETE', url: new URL(request.url) });
      handled.delete(String(params.id));
      return HttpResponse.json({ removed: true });
    }),
  );
});
it('defaults to unanswered, with exact job filters and unbounded old questions', async () => {
  mountAt('/activity');
  expect(await screen.findByRole('button', { name: 'Needs a reply 1' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await screen.findByText('Question a');
  const list = calls.find((c) => c.url.searchParams.get('sort') === 'oldest')?.url.searchParams;
  expect(list?.get('needs_reply')).toBe('true');
  expect(list?.get('exclude_activity_tags')).toBe('handled');
  expect(list?.has('since')).toBe(false);
  expect(list?.get('team')).toBe('false');
  expect(screen.queryByLabelText('Since')).toBeNull();
  expect(screen.queryByText('Not routed')).toBeNull();
});
it('keeps the currently displayed default tab in a shared date filter', async () => {
  const { user, router } = mountAt('/activity');
  await screen.findByText('Oldest waiting first', { exact: false });
  const handle = await screen.findByRole('slider', { name: 'End date' });
  handle.focus();
  await user.keyboard('{ArrowLeft}');
  await waitFor(() => expect(router.state.location.search).toMatchObject({ until: day(-1) }));
  expect(router.state.location.search).toMatchObject({ view: 'reply' });
});

it('keeps a member and the feed filters across the milestones tab', async () => {
  setAuth({ workflows: true });
  const member = '018f0000-0000-7000-8000-000000000010';
  const milestone = {
    id: '018f0000-0000-7000-8000-000000000011',
    member_id: member,
    kind: 'milestone_completed',
    actor: 'Example',
    evidence: 'reported',
    state: 'succeeded',
    occurred_at: now.toISOString(),
  };
  const reads: URLSearchParams[] = [];
  server.use(
    http.get('/v1/community-actions', ({ request }) => {
      reads.push(new URL(request.url).searchParams);
      return HttpResponse.json({ actions: [milestone], nextCursor: null });
    }),
    http.get('/v1/community-actions/:id', () => HttpResponse.json({ ...milestone, history: [] })),
  );
  const { user, router } = mountAt(`/activity?view=all&member=${member}&source=github&team=true`);
  await user.click(await screen.findByRole('button', { name: 'Milestones & events' }));
  await user.click(await screen.findByRole('button', { name: 'Milestone reached' }));
  expect(reads[0]?.get('member_id')).toBe(member);
  await screen.findByText('Recorded by Example');
  expect(router.state.location.search).toMatchObject({ member, item: milestone.id });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(router.state.location.search.item).toBeUndefined());
  await user.click(await screen.findByRole('button', { name: 'Contributions' }));
  await waitFor(() => expect(router.state.location.search.view).toBe('all'));
  expect(router.state.location.search).toMatchObject({ member, source: 'github', team: true });
  await user.click(await screen.findByRole('button', { name: 'Milestones & events' }));
  await user.click(await screen.findByRole('button', { name: 'Clear member' }));
  await waitFor(() => expect(reads.at(-1)?.has('member_id')).toBe(false));
  expect(router.state.location.search.member).toBeUndefined();
});

it('narrows milestones by the filters chosen on the other tabs', async () => {
  setAuth({ workflows: true });
  const reads: URLSearchParams[] = [];
  server.use(
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
    http.get('/v1/community-actions', ({ request }) => {
      reads.push(new URL(request.url).searchParams);
      return HttpResponse.json({ actions: [], nextCursor: null });
    }),
  );
  const filters = `source=github&segment=seg-1&organisation=domain%3Aacme.io&actor_tag=Champion&since=${day(-9)}&until=${day(-2)}`;
  const { user, router } = mountAt(`/activity?view=all&${filters}&team=only&tone=negative&title=a`);
  await user.click(await screen.findByRole('button', { name: 'Milestones & events' }));
  await screen.findByText('No milestones or events match these filters.');
  const last = () => Object.fromEntries(reads.at(-1) ?? []);
  expect(last()).toEqual({
    record_type: 'member_event',
    source: 'github',
    segment: 'seg-1',
    organisation: 'domain:acme.io',
    actor_tags: 'Champion',
    team: 'true',
    since: new Date(`${day(-9)}T00:00:00`).toISOString(),
    // The last day is included.
    until: new Date(`${day(-1)}T00:00:00`).toISOString(),
  });
  expect(
    screen.getByText('Your filters on tone and title only apply to contributions.'),
  ).toBeVisible();

  await user.click(screen.getByRole('button', { name: 'Remove filter: Organization: acme.io' }));
  await user.click(screen.getByRole('button', { name: 'Remove filter: Champion' }));
  await waitFor(() => expect(last()).not.toHaveProperty('actor_tags'));
  expect(last()).not.toHaveProperty('organisation');
  await user.click(screen.getByRole('button', { name: 'Team only' }));
  await user.click(await screen.findByRole('menuitemradio', { name: 'Everyone' }));
  await waitFor(() => expect(last()).not.toHaveProperty('team'));
  await user.clear(screen.getByLabelText('To'));
  await waitFor(() => expect(last()).not.toHaveProperty('until'));

  // What was changed here holds on the other tabs, and theirs are kept.
  await user.click(screen.getByRole('button', { name: 'Contributions' }));
  await waitFor(() => expect(router.state.location.search.view).toBe('all'));
  expect(router.state.location.search).toEqual({
    view: 'all',
    source: 'github',
    segment: 'seg-1',
    since: day(-9),
    team: true,
    tone: 'negative',
    title: 'a',
  });
});

function mountMilestones(search = '') {
  setAuth({ workflows: true });
  const reads: URLSearchParams[] = [];
  server.use(
    http.get('/v1/community-actions', ({ request }) => {
      reads.push(new URL(request.url).searchParams);
      return HttpResponse.json({ actions: [], nextCursor: null });
    }),
  );
  return { ...mountAt(`/activity?view=milestones${search}`), reads };
}

it('leaves staff out of milestones by default, as the other tabs do', async () => {
  const { reads, user } = mountMilestones();
  await screen.findByText(
    'No milestones or events found for the community. Everyone includes the team. You can connect an events, course or community source in Settings → Sources.',
  );
  expect(Object.fromEntries(reads[0] ?? [])).toEqual({
    record_type: 'member_event',
    team: 'false',
  });
  const community = screen.getByRole('button', { name: 'Community' });
  expect(community).toBeVisible();
  await user.click(community);
  await user.click(await screen.findByRole('menuitemradio', { name: 'Everyone' }));
  await screen.findByText(/No milestones or events yet/);
});

it('names an imported event, a quiz result and an attendance Circle put no time to', async () => {
  setAuth({ workflows: true });
  const at = '2026-11-02T12:00:00.000Z';
  const row = {
    record_type: 'member_event',
    member_id: '018f0000-0000-7000-8000-000000000010',
    evidence: 'confirmed',
    parent_id: null,
    run_id: null,
    occurred_at: at,
    source: 'circle',
    actor: 'Community on Circle',
  };
  const attended = {
    ...row,
    id: '018f0000-0000-7000-8000-000000000021',
    kind: 'event_attended',
    state: 'succeeded',
    title: 'Town hall',
    dated_by: 'received',
  };
  const quiz = (id: number, state: string) => ({
    ...row,
    id: `018f0000-0000-7000-8000-0000000000${id}`,
    kind: 'quiz_taken',
    state,
  });
  server.use(
    http.get('/v1/community-actions', () =>
      HttpResponse.json({
        actions: [attended, quiz(22, 'succeeded'), quiz(23, 'unknown')],
        nextCursor: null,
      }),
    ),
    http.get('/v1/community-actions/:id', () =>
      HttpResponse.json({ ...attended, history: [{ source: 'circle', state: 'succeeded', at }] }),
    ),
  );
  const { user } = mountAt('/activity?view=milestones');
  const anchor = await screen.findByRole('button', { name: 'Attended an event' });
  const entry = anchor.closest('tr') as HTMLElement;
  expect(entry).toHaveTextContent(/Town hall · Confirmed on 2 Nov 2026/);
  expect(entry).toHaveTextContent('Community on Circle');
  expect(screen.getAllByRole('button', { name: 'Course quiz' })).toHaveLength(2);
  expect(screen.getByText('Passed')).toBeVisible();
  await user.click(anchor);
  expect(await screen.findByText(/Circle doesn’t say when this happened/)).toBeVisible();
});

it('opens a course completion only under a member’s milestones and events', async () => {
  setAuth({ workflows: true });
  const course = {
    id: '018f0000-0000-7000-8000-000000000024',
    type: 'contribution',
    record_type: 'contribution',
    kind: 'gradual.course_completed',
    source: 'gradual',
    title: 'Basics',
    at: now.toISOString(),
  };
  server.use(
    http.get('/v1/members/:id/timeline', () =>
      HttpResponse.json({ items: [course], nextCursor: null }),
    ),
    http.get(`/v1/community-actions/${course.id}`, () =>
      HttpResponse.json({
        kind: 'course_completed',
        actor: 'Gradual',
        state: 'succeeded',
        evidence: 'confirmed',
        occurred_at: course.at,
        history: [],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const entry = await screen.findByRole('row', { name: /Basics/ });
  expect(entry).not.toHaveClass('cursor-pointer');
  expect(within(entry).queryByRole('button')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Milestones & events' }));
  const button = await screen.findByRole('button', { name: 'Basics' });
  expect(button.closest('tr')).toHaveClass('cursor-pointer');
  await user.click(button);
  expect(await screen.findByText('Recorded by Gradual')).toBeVisible();
});

it('says that a badge is dated by its receipt, and names the source that left the date out', async () => {
  setAuth({ workflows: true });
  const at = '2026-11-02T12:00:00.000Z';
  const badge = {
    id: '018f0000-0000-7000-8000-000000000031',
    record_type: 'member_event',
    member_id: '018f0000-0000-7000-8000-000000000010',
    kind: 'award_given',
    state: 'succeeded',
    evidence: 'confirmed',
    parent_id: null,
    run_id: null,
    occurred_at: at,
    source: 'gainsight-cc',
    actor: 'Customer community',
    title: 'Superstar',
    dated_by: 'received',
  };
  server.use(
    http.get('/v1/community-actions', () =>
      HttpResponse.json({ actions: [badge], nextCursor: null }),
    ),
    http.get('/v1/community-actions/:id', () =>
      HttpResponse.json({
        ...badge,
        history: [{ source: 'gainsight-cc', state: 'succeeded', at }],
      }),
    ),
  );
  const { user } = mountAt('/activity?view=milestones');
  const anchor = await screen.findByRole('button', { name: 'Award received' });
  expect(anchor.closest('tr')).toHaveTextContent(/Superstar · Confirmed on 2 Nov 2026/);
  await user.click(anchor);
  expect(
    await screen.findByText(/Gainsight Customer Communities doesn’t say when this happened/),
  ).toBeVisible();
});

it('searches for a milestone member within the selected scope', async () => {
  const scopes: (string | null)[] = [];
  server.use(
    http.get('/v1/members', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('query') === 'Alex') scopes.push(query.get('team'));
      return HttpResponse.json({ members: [] });
    }),
  );
  const { user, router } = mountMilestones('&team=only');
  await user.type(await screen.findByRole('combobox', { name: 'Member' }), 'Alex');
  await screen.findByText('No members match');
  expect(scopes).toEqual(['true']);
  // The same search must run again if only the scope changes.
  for (const scope of [{ team: true }, {}] as const) {
    await act(() => router.navigate({ to: '/activity', search: { view: 'milestones', ...scope } }));
    await screen.findByText('No members match');
  }
  expect(scopes).toEqual(['true', 'all', 'false']);
});

it('keeps the milestone date just edited when it crosses the other end', async () => {
  const { router } = mountMilestones('&since=2026-03-01&until=2026-03-07');
  fireEvent.change(await screen.findByLabelText('From'), { target: { value: '2026-03-08' } });
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: 'milestones', since: '2026-03-08' }),
  );
  const to = screen.getByLabelText('To');
  expect(to).toHaveAttribute('max', '9999-12-30');
  fireEvent.change(to, { target: { value: '2026-03-05' } });
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: 'milestones', until: '2026-03-05' }),
  );
});

it('waits for a typed milestone year before changing the range', async () => {
  const { router } = mountMilestones('&since=2026-03-01&until=2026-03-07');
  const to = await screen.findByLabelText('To');
  fireEvent.focus(to);
  fireEvent.keyDown(to, { key: '2' });
  await act(async () => {
    fireEvent.change(to, { target: { value: '0002-03-08' } });
  });
  expect(screen.getByLabelText('From')).toHaveValue('2026-03-01');
  fireEvent.change(to, { target: { value: '2026-03-08' } });
  fireEvent.blur(to);
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      since: '2026-03-01',
      until: '2026-03-08',
    }),
  );
});

it('counts milestone type and outcome among the folded phone filters', async () => {
  const { user, router } = mountMilestones();
  await user.click(await screen.findByRole('button', { name: 'Filters' }));
  await user.selectOptions(await screen.findByLabelText('Action type'), 'award_given');
  await user.selectOptions(screen.getByLabelText('Action outcome'), 'failed');
  await user.click(screen.getByRole('button', { name: 'Filters · 2' }));
  expect(router.state.location.search).toEqual({ view: 'milestones' });
});

it('explains a first contributions filter on a milestone link', async () => {
  mountMilestones('&first=true');
  await screen.findByText('Your filter on first contributions only applies to contributions.');
});

it('labels a shared oldest-first contribution feed with its actual order', async () => {
  mountAt('/activity?view=all&sort=oldest');
  await screen.findByText('Question a');
  expect(calls.some(({ url }) => url.searchParams.get('sort') === 'oldest')).toBe(true);
  expect(screen.getByText('Oldest first')).toBeVisible();
});

it('switches jobs and commits the keyboard brush as inclusive local calendar dates', async () => {
  const { user, router } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'First contributions 1' }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ view: 'first' }));
  expect(calls.some((c) => c.url.searchParams.get('first_contribution') === 'true')).toBe(true);
  const handle = await screen.findByRole('slider', { name: 'End date' });
  handle.focus();
  await user.keyboard('{ArrowLeft}');
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ since: day(-29), until: day(-1) }),
  );
  expect(
    calls.some(
      (c) => c.url.searchParams.get('until') === new Date(`${day(0)}T00:00:00`).toISOString(),
    ),
  ).toBe(true);
});
it('marks a run handled through every activity and can undo after the rows unmount', async () => {
  rows = [event('a'), event('b')];
  const { user } = mountAt('/activity?view=reply');
  await user.click(await screen.findByRole('button', { name: 'Mark handled' }));
  expect(await screen.findByText('Marked handled')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.url.pathname)).toEqual([
    '/v1/activity/a/tags',
    '/v1/activity/b/tags',
  ]);
  expect(
    calls
      .filter((c) => c.method === 'POST')
      .every((c) => JSON.stringify(c.body) === '{"tag":"handled"}'),
  ).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2));
  expect(await screen.findByRole('button', { name: 'show 2' })).toBeVisible();
});
it('restores an optimistic row when tagging fails', async () => {
  server.use(
    http.post('/v1/activity/:id/tags', () =>
      HttpResponse.json({ error: { code: 'FORBIDDEN', message: 'Denied' } }, { status: 403 }),
    ),
  );
  const { user } = mountAt('/activity?view=reply');
  await user.click(await screen.findByRole('button', { name: 'Mark handled' }));
  expect(await screen.findByText('You need write access to mark handled.')).toBeVisible();
  expect(await screen.findByText('Question a')).toBeVisible();
});
it('keeps handled activity on All, and opens only safe source links', async () => {
  const { user } = mountAt('/activity?view=all');
  const open = await screen.findByRole('link', { name: 'Open ↗' });
  expect(open).toHaveAttribute('href', 'https://github.com/org/sdk/issues/a');
  expect(open).toHaveAttribute('rel', 'noopener noreferrer');
  expect(open).toHaveTextContent(/^Open ↗$/);
  await user.click(screen.getByRole('button', { name: 'Mark handled' }));
  expect(await screen.findByText('Marked handled')).toBeVisible();
  expect(screen.getByText('Question a')).toBeVisible();
});
it('collapses only consecutive same-person, same-source, same-type, same-place, same-day events', () => {
  const a = event('a');
  const b = event('b');
  const c = event('c', { memberId: 'other' });
  const d = event('d');
  expect(collapseActivity([a, b, c, d] as ActivityEvent[]).map((run) => run.length)).toEqual([
    2, 1, 1,
  ]);
  for (const extra of [
    { source: 'slack' },
    { type: 'pr' },
    { ref: 'org/other' },
    { occurredAt: new Date(Date.now() - 6 * 86400000).toISOString() },
  ])
    expect(collapseActivity([a, event('b', extra)] as ActivityEvent[])).toHaveLength(2);
});
it('expands a run with the keyboard and opens tab and action explanations on hover and focus', async () => {
  rows = [event('a'), event('b')];
  const { user } = mountAt('/activity?view=reply');
  const expand = await screen.findByRole('button', { name: 'show 2' });
  expand.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('button', { name: 'hide' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await user.hover(screen.getByRole('button', { name: 'First contributions 2' }));
  expect(
    await screen.findByText('Someone outside the team contributing for the first time.'),
  ).toBeVisible();
  await user.unhover(screen.getByRole('button', { name: 'First contributions 2' }));
  const mark = screen.getAllByRole('button', { name: 'Mark handled' })[0] as HTMLElement;
  const matches = mark.matches.bind(mark);
  vi.spyOn(mark, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => mark.focus());
  expect(await screen.findByText(/Tags the thread “handled”/)).toBeVisible();
});
it('has distinct empty, error and loading states', async () => {
  rows = [];
  const view = mountAt('/activity?view=reply');
  expect(await screen.findByText('Nothing is waiting.')).toBeVisible();
  view.unmount();
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
    ),
  );
  const error = mountAt('/activity?view=all');
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load activity.');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.getByText('offline')).not.toBeVisible();
  await error.user.click(screen.getByText('Details'));
  expect(screen.getByText('offline')).toBeVisible();
  error.unmount();
  server.use(http.get('/v1/activity', () => new Promise<never>(() => {})));
  const loading = mountAt('/activity');
  await screen.findByRole('button', { name: 'All' });
  expect(loading.container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(5);
  expect(screen.queryByText('Nothing is waiting.')).toBeNull();
});
it('passes the activity id to send-card only after destination confirmation', async () => {
  let sent: unknown;
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ id: 'slack-1', name: 'Team Slack', kind: 'slack', connector: 'slack' }],
      }),
    ),
    http.get('/v1/connections/slack-1/discover', () =>
      HttpResponse.json({
        targets: [{ id: 'C1', name: 'support', kind: 'channel', selectable: true }],
      }),
    ),
    http.post('/v1/members/:id/send-card', async ({ request }) => {
      sent = await request.json();
      return HttpResponse.json({
        sent: true,
        memberId: 'mem-1',
        channelId: 'C1',
        slackTs: '123.456',
      });
    }),
  );
  const { user } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'Route…' }));
  const dialog = await screen.findByRole('dialog');
  await user.selectOptions(within(dialog).getByLabelText('Channel'), 'C1');
  expect(sent).toBeUndefined();
  await user.click(within(dialog).getByRole('button', { name: 'Send to #support' }));
  await waitFor(() =>
    expect(sent).toMatchObject({
      connection_id: 'slack-1',
      channel_id: 'C1',
      activity_id: 'a',
      idempotency_key: expect.any(String),
    }),
  );
  expect(await screen.findByText('Sent to #support')).toBeVisible();
  expect(screen.getByText('· Sent → #support')).toBeVisible();
});
it('opens every safe source link on a collapsed run', async () => {
  rows = [event('a'), event('b'), event('c', { url: 'javascript:alert(1)' })];
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  const { user } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'Open ↗' }));
  expect(open.mock.calls.map((call) => call[0])).toEqual([
    'https://github.com/org/sdk/issues/a',
    'https://github.com/org/sdk/issues/b',
  ]);
});
it('deep-links a possible duplicate through the member review read', async () => {
  rows = [event('a', { pendingReview: 1 })];
  let read = false;
  server.use(
    http.get('/v1/members/mem-1/review', () => {
      read = true;
      return HttpResponse.json({ memberId: 'mem-1', items: [{ id: 'pair-1' }] });
    }),
  );
  const { user, router } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'possible duplicate' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/review'));
  expect(read).toBe(true);
  expect(router.state.location.search).toMatchObject({ item: 'pair-1' });
});
it('downloads the active job and brush filters, and retains empty job tabs', async () => {
  const { user } = mountAt(`/activity?view=reply&since=${day(-21)}&until=${day(-17)}`);
  const link = await screen.findByRole('link', { name: 'Export CSV' });
  const url = new URL(link.getAttribute('href') ?? '', 'http://localhost');
  expect(url.searchParams.get('needs_reply')).toBe('true');
  expect(url.searchParams.get('exclude_activity_tags')).toBe('handled');
  expect(url.searchParams.get('until')).toBe(new Date(`${day(-16)}T00:00:00`).toISOString());
  rows = [];
  await user.click(screen.getByRole('button', { name: 'All' }));
  expect(await screen.findByText('No activity matches these filters.')).toBeVisible();
  expect(screen.getByRole('button', { name: /Needs a reply/ })).toBeVisible();
});

it('clears filters from shared activity links while keeping the chosen view and ordering', async () => {
  rows = [];
  server.use(http.get('/v1/activity/tone-summary', () => new HttpResponse(null, { status: 503 })));
  const { user, router } = mountAt(
    '/activity?view=all&member=018f0000-0000-7000-8000-000000000010&organisation=domain:acme.io&team=only&exclude_activity_tag=hidden&first=true&sort=oldest',
  );
  await user.click(await screen.findByRole('button', { name: 'Clear filters' }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: 'all', sort: 'oldest' }),
  );
});

it('keeps the selected tab in view when the counts beside it widen the strip', async () => {
  const resized = new Map<Element, () => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(element: Element) {
        resized.set(element, this.callback);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  mountAt('/activity?view=presence&member=018f0000-0000-7000-8000-000000000010');
  const tab = await screen.findByRole('button', { name: 'Presence' });
  const strip = screen.getByRole('group', { name: 'Activity view' });
  const edges = (left: number, right: number) => ({ left, right }) as DOMRect;
  vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(edges(0, 320));
  vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue(edges(283, 370));
  // A count loading resizes its own tab, not the strip around it.
  resized.get(screen.getByRole('button', { name: /^Needs a reply/ }))?.();
  expect(strip.scrollLeft).toBe(66);
});

it('says on a phone that the feed is narrowed to one member', async () => {
  const { user } = mountAt('/activity?view=all&member=018f0000-0000-7000-8000-000000000010');
  const filters = await screen.findByRole('button', { name: 'Filters & actions · Member' });
  await user.click(screen.getByRole('button', { name: 'Remove filter: Member' }));
  await waitFor(() => expect(filters).toHaveTextContent(/^Filters & actions$/));
});

it('gives every server-side job, brush and ordering filter its own cache entry', () => {
  const base = feedKey({ team: false });
  for (const extra of [
    { firstContribution: true },
    { until: new Date(`${day(1)}T00:00:00`).toISOString() },
    { excludeActivityTags: ['handled'] },
    { sort: 'oldest' as const },
  ])
    expect(feedKey({ team: false, ...extra })).not.toEqual(base);
});
it('pages the active job without losing its exclusions or ordering', async () => {
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const url = new URL(request.url);
      calls.push({ method: 'GET', url });
      return HttpResponse.json({
        events: url.searchParams.has('cursor') ? [event('b', { ref: 'other' })] : [event('a')],
        total: 2,
        ...(url.searchParams.get('include')?.includes('actor') && !url.searchParams.has('cursor')
          ? { nextCursor: 'next-events' }
          : {}),
      });
    }),
  );
  const { user } = mountAt('/activity?view=reply');
  await user.click(await screen.findByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Question b')).toBeVisible();
  const page = calls.find((call) => call.url.searchParams.has('cursor'))?.url.searchParams;
  expect(page?.get('cursor')).toBe('next-events');
  expect(page?.get('sort')).toBe('oldest');
  expect(page?.get('exclude_activity_tags')).toBe('handled');
});

// Exercise the rendered rows, not the tab labels.
it('re-enables handling when the handled tag is removed from All', async () => {
  const { user } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'Mark handled' }));
  await screen.findByText('Marked handled');
  const row = screen.getByText('Question a').closest('article') as HTMLElement;
  expect(within(row).getByRole('button', { name: 'Mark handled' })).toBeDisabled();
  await user.click(within(row).getByRole('button', { name: /Remove.*handled/i }));
  await waitFor(() =>
    expect(within(row).getByRole('button', { name: 'Mark handled' })).toBeEnabled(),
  );
  expect(within(row).queryByText(/· handled/)).toBeNull();
});
it.each([
  '/activity?view=all',
  '/activity?view=first',
  '/organisations/domain%3Alattice.com?tab=activity',
])('shows unanswered status inside a row on %s', async (path) => {
  mountAt(path);
  const row = (await screen.findByText('Question a')).closest('article') as HTMLElement;
  expect(within(row).getByText('Needs a reply')).toBeVisible();
});
it.each([
  [5, '5 hours'],
  [1, '1 hour'],
  [24, '1 day'],
  [48, '2 days'],
])('formats a waiting question aged %i hours as %s', async (hours, label) => {
  rows = [event('a', { occurredAt: new Date(Date.now() - Number(hours) * 3600000).toISOString() })];
  mountAt('/activity?view=reply');
  const row = (await screen.findByText('Question a')).closest('article') as HTMLElement;
  expect(within(row).getByText(`open ${label}`)).toBeVisible();
});
it('uses the oldest event age in a collapsed waiting run', async () => {
  const at = new Date();
  at.setHours(12, 0, 0, 0);
  vi.spyOn(Date, 'now').mockReturnValue(at.getTime());
  rows = [
    event('a', { occurredAt: new Date(at.getTime() - 3600000).toISOString() }),
    event('b', { occurredAt: new Date(at.getTime() - 5 * 3600000).toISOString() }),
  ];
  mountAt('/activity?view=reply');
  await screen.findByRole('button', { name: 'show 2' });
  expect(screen.getByText('oldest open 5 hours')).toBeVisible();
});
it('paces a run, follows Retry-After, and resumes only unsent cards after an error', async () => {
  rows = [event('a'), event('b'), event('c')];
  const requests: { activity_id: string; idempotency_key: string }[] = [];
  let cooldown = true;
  let failure = true;
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ id: 'slack-1', name: 'Team Slack', kind: 'slack', connector: 'slack' }],
      }),
    ),
    http.get('/v1/connections/slack-1/discover', () =>
      HttpResponse.json({
        targets: [{ id: 'C1', name: 'support', kind: 'channel', selectable: true }],
      }),
    ),
    http.post('/v1/members/:id/send-card', async ({ request }) => {
      const body = (await request.json()) as (typeof requests)[number];
      requests.push(body);
      if (body.activity_id === 'b' && cooldown) {
        cooldown = false;
        return HttpResponse.json(
          { error: { code: 'RATE_LIMITED', message: 'Wait before sending another card.' } },
          { status: 429, headers: { 'Retry-After': '2' } },
        );
      }
      if (body.activity_id === 'c' && failure) {
        failure = false;
        return HttpResponse.json(
          { error: { code: 'CONNECTOR', message: 'Slack unavailable' } },
          { status: 502 },
        );
      }
      return HttpResponse.json({
        sent: true,
        memberId: 'mem-1',
        channelId: 'C1',
        slackTs: '123.456',
      });
    }),
  );
  const { user } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('button', { name: 'Route…' }));
  const dialog = await screen.findByRole('dialog');
  await user.selectOptions(within(dialog).getByLabelText('Channel'), 'C1');
  // Control only the cooldown clock; network and React timers keep running normally.
  const waits: { ms: number; resume: () => void }[] = [];
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 60000 || ms === 2000) {
      waits.push({ ms, resume: callback });
      return schedule(() => {}, 0);
    }
    return schedule(callback, ms, ...args);
  }) as typeof setTimeout);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send 3 cards to #support' }));
  await waitFor(() => expect(waits).toHaveLength(1));
  expect(requests.map((r) => r.activity_id)).toEqual(['a']);
  expect(within(dialog).getByRole('status')).toHaveTextContent('1 of 3 cards sent');
  expect(waits[0]?.ms).toBe(60000);
  await act(async () => waits[0]?.resume());
  await waitFor(() => expect(waits).toHaveLength(2));
  expect(waits[1]?.ms).toBe(2000);
  await act(async () => waits[1]?.resume());
  await waitFor(() => expect(waits).toHaveLength(3));
  expect(within(dialog).getByRole('status')).toHaveTextContent('2 of 3 cards sent');
  await act(async () => waits[2]?.resume());
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Slack unavailable');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send 3 cards to #support' }));
  await screen.findByText('Sent to #support');
  expect(requests.map((r) => r.activity_id)).toEqual(['a', 'b', 'b', 'c', 'c']);
  expect(requests[1]?.idempotency_key).toBe(requests[2]?.idempotency_key);
  expect(requests[3]?.idempotency_key).toBe(requests[4]?.idempotency_key);
});
it('says when the feed is narrowed to an organisation, with its thread tone (F-activity-8)', async () => {
  let tone: URLSearchParams | undefined;
  server.use(
    http.get('/v1/activity/tone-summary', ({ request }) => {
      tone = new URL(request.url).searchParams;
      return HttpResponse.json({ threads: 2, by_label: {}, unclear: 0, negative_threads: [] });
    }),
  );
  const { user, router } = mountAt('/activity?view=all&organisation=domain:example.com');
  expect(await screen.findByText('Organization: example.com')).toBeVisible();
  expect(await screen.findByText('2 judged threads')).toBeVisible();
  expect(tone?.get('organisation')).toBe('domain:example.com');
  expect(calls.some((c) => c.url.searchParams.get('organisation') === 'domain:example.com')).toBe(
    true,
  );
  await user.click(
    screen.getByRole('button', { name: 'Remove filter: Organization: example.com' }),
  );
  await waitFor(() => expect(router.state.location.search.organisation).toBeUndefined());
});
it('counts the same events as the daily strip even when the feed includes future events', async () => {
  rows = [
    event('now'),
    event('later', { occurredAt: new Date(Date.now() + 86400000).toISOString() }),
  ];
  volume = oneEvent;
  mountAt('/activity?view=all');
  expect(await screen.findByText(/^1 contribution in the last 30 days/)).toBeVisible();
  expect(await screen.findByText('Question later')).toBeVisible();
});

it('bounds the header count when an excluded tag is absent from the strip filters', async () => {
  const start = Date.now();
  mountAt('/activity?view=all&exclude_activity_tag=hidden');
  expect(await screen.findByText(/^1 contribution in the last 30 days/)).toBeVisible();
  const count = calls
    .map((c) => c.url.searchParams)
    .find((q) => q.has('since') && q.get('include') === 'totals');
  expect(count?.get('exclude_activity_tags')).toBe('hidden');
  expect(count?.get('until')).toMatch(/001Z$/);
  const end = Date.parse(count?.get('until') ?? '');
  expect(end).toBeGreaterThanOrEqual(start);
  expect(end).toBeLessThanOrEqual(Date.now());
});

it('counts one contribution in the singular (F-activity-3)', async () => {
  volume = oneEvent;
  mountAt('/activity?view=all');
  expect(await screen.findByText(/^1 contribution in the last 30 days/)).toBeVisible();
  const params = calls.map(({ url }) => url.searchParams);
  expect(params.some((q) => q.has('since') && q.get('include') === 'totals')).toBe(false);
  expect(params.find((q) => q.get('include')?.includes('actor'))?.has('is_contribution')).toBe(
    false,
  );
  expect(params.find((q) => q.get('include') === 'daily')?.get('is_contribution')).toBe('true');
});

it('counts the chosen type, even when it is not a contribution', async () => {
  volume = oneEvent;
  mountAt('/activity?view=all&type=join');
  await screen.findByText('Question a');
  expect(await screen.findByText(/^1 event in the last 30 days/)).toBeVisible();
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(({ url }) => !url.searchParams.has('is_contribution'))).toBe(true);
});

it('keeps an explicit false contribution filter in a shared view', async () => {
  volume = oneEvent;
  mountAt('/activity?view=all&is_contribution=false');
  await screen.findByText('Question a');
  expect(await screen.findByText(/^1 other event in the last 30 days/)).toBeVisible();
  const list = calls.find(({ url }) => url.searchParams.get('include')?.includes('actor'));
  expect(list?.url.searchParams.get('is_contribution')).toBe('false');
});
it('applies the displayed threads scope to counts and export, restoring Everyone in the feed', async () => {
  const threads: URLSearchParams[] = [];
  server.use(
    http.get('/v1/activity/threads', ({ request }) => {
      threads.push(new URL(request.url).searchParams);
      return HttpResponse.json({ threads: [], limit: 25 });
    }),
    http.get('/v1/members', () => HttpResponse.json({ members: [], total: 2, limit: 1 })),
  );
  const { user } = mountAt('/activity?view=threads&team=true');
  const exported = () =>
    new URL((screen.getByRole('link', { name: 'Export CSV' }) as HTMLAnchorElement).href)
      .searchParams;
  expect(await screen.findByText('No threads match these filters.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Community' })).toBeVisible();
  expect(await screen.findByText('community only, excludes 2 team')).toBeVisible();
  expect(calls.some((c) => c.url.searchParams.get('include') === 'daily')).toBe(true);
  expect(calls.every((c) => c.url.searchParams.get('team') === 'false')).toBe(true);
  expect(exported().get('team')).toBe('false');
  expect(exported().get('initiated_by_member')).toBe('true');

  await user.click(screen.getByRole('button', { name: 'Filter' }));
  await user.click(screen.getByRole('button', { name: 'Remove filter: Started by the member' }));
  await waitFor(() => expect(threads.at(-1)?.get('initiated_by_member')).toBe('false'));
  expect(exported().get('initiated_by_member')).toBe('false');
  await user.keyboard('{Escape}');

  await user.click(screen.getByRole('button', { name: 'All' }));
  expect(await screen.findByRole('button', { name: 'Everyone' })).toBeVisible();
  expect(exported().has('team')).toBe(false);
  expect(await screen.findByText('includes 2 team')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Busiest threads' }));
  expect(await screen.findByRole('button', { name: 'Community' })).toBeVisible();
  expect(exported().get('team')).toBe('false');
});

it('says where an untitled thread is instead of showing its key', async () => {
  const thread = {
    connectionId: 'c1',
    replies: 3,
    participants: 2,
    lastActivityAt: `${day(0)}T00:00:00Z`,
  };
  server.use(
    http.get('/v1/activity/threads', () =>
      HttpResponse.json({
        threads: [
          { ...thread, source: 'slack', threadRef: 'slack:T1:C1:171.2', ref: '#general' },
          { ...thread, source: 'generic', threadRef: 'generic:event:evt-1' },
          // A live Slack webhook's channel ID, and a group DM named after its members.
          { ...thread, source: 'slack', threadRef: 'slack:T1:C2:171.3', ref: 'C0123ABC' },
          { ...thread, source: 'slack', threadRef: 'slack:T1:G3:171.4', ref: '#mpdm-ada--bob-1' },
          {
            ...thread,
            source: 'discourse',
            threadRef: 'topic:9',
            ref: 'https://forum.example/t/9?u=ada%40example.com',
          },
        ],
        limit: 25,
      }),
    ),
  );
  mountAt('/activity?view=threads');
  expect(await screen.findByText('Thread in #general')).toBeVisible();
  expect(screen.getAllByText(/^Untitled .+ thread$/)).toHaveLength(3);
  expect(screen.getByText('forum.example/t/9')).toBeVisible();
  expect(screen.queryByText(/slack:T1|generic:event|C0123ABC|mpdm|ada/)).toBeNull();
});

it('keeps an old upper bound without adding a later start to the feed or CSV', async () => {
  mountAt('/activity?view=all&until=2020-02-29');
  const link = (await screen.findByRole('link', { name: 'Export CSV' })) as HTMLAnchorElement;
  const feed = () => calls.find((c) => c.url.searchParams.get('include')?.includes('actor'));
  await waitFor(() => expect(feed()).toBeDefined());
  for (const params of [feed()?.url.searchParams, new URL(link.href).searchParams]) {
    expect(params?.get('until')).toBe(new Date('2020-03-01T00:00:00').toISOString());
    expect(params?.has('since')).toBe(false);
  }
});

// QA 2026-12-13 #7: a range older than the strip read "Showing 14 Nov – 14 Nov".
it('says an off-strip range in its own dates and selects no bars', async () => {
  const fmt = (date: string) =>
    new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  mountAt(`/activity?view=all&since=${day(-60)}&until=${day(-45)}`);
  const strip = await screen.findByRole('region', { name: 'Activity volume' });
  expect(
    await within(strip).findByText(`Showing ${fmt(day(-60))} – ${fmt(day(-45))}`),
  ).toBeVisible();
  expect(strip.querySelectorAll('[role="img"] .bg-accent')).toHaveLength(0);
});
it('places since/until on the strip by date, clipping a range that starts before it', () => {
  const fmt = (date: string) =>
    new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  expect(stripRange(daily, undefined, undefined)).toEqual({ range: [0, 29] });
  expect(stripRange(daily, day(-9), day(-2))).toEqual({ range: [20, 27] });
  expect(stripRange(daily, day(-40), day(-10))).toEqual({
    range: [0, 19],
    rangeLabel: `Showing ${fmt(day(-40))} – ${fmt(day(-10))}`,
  });
  expect(stripRange(daily, day(-40), undefined)).toEqual({
    range: [0, 29],
    rangeLabel: `Showing ${fmt(day(-40))} – today`,
  });
  expect(stripRange(daily, day(-60), day(-45))).toMatchObject({ outside: true });
  expect(stripRange(daily, undefined, day(-45))).toEqual({
    range: [0, 29],
    outside: true,
    rangeLabel: `Showing up to ${fmt(day(-45))}`,
  });
});

it('applies the last title edit even if the filter menu closes before the debounce', async () => {
  const { user, router } = mountAt('/activity?view=all&title=old');
  const trigger = await screen.findByRole('button', { name: 'Filter · 1' });
  await user.click(trigger);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Title contains' }), {
    target: { value: ' New topic ' },
  });
  await user.click(trigger);
  expect(screen.queryByRole('searchbox', { name: 'Title contains' })).toBeNull();
  await waitFor(() => expect(router.state.location.search.title).toBe('New topic'));
  await waitFor(() =>
    expect(
      calls.some(
        ({ url }) =>
          url.searchParams.get('title') === 'New topic' &&
          url.searchParams.get('include')?.includes('actor'),
      ),
    ).toBe(true),
  );
});

it('cancels a pending title search when clearing filters', async () => {
  rows = [];
  const { user, router } = mountAt('/activity?view=all&source=github');
  const clear = await screen.findByRole('button', { name: 'Clear filters' });
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Title contains' }), {
    target: { value: 'Discarded' },
  });
  await user.click(clear);
  await waitFor(() => expect(router.state.location.search).toEqual({ view: 'all' }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
  });
  expect(calls.some(({ url }) => url.searchParams.has('title'))).toBe(false);
});

it('does not redraw the feed while a title is being typed', async () => {
  const { user, queryClient } = mountAt('/activity?view=all');
  await screen.findByText('Question a');
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  const box = screen.getByRole('searchbox', { name: 'Title contains' });
  let reads = 0;
  const feeds = queryClient.getQueriesData<{ pages?: { events: ActivityEvent[] }[] }>({
    queryKey: ['activity-feed'],
  });
  const shown = feeds.flatMap(([, data]) => data?.pages?.flatMap((page) => page.events) ?? []);
  expect(shown).not.toEqual([]);
  for (const row of shown)
    Object.defineProperty(row, 'title', {
      get: () => {
        reads += 1;
        return 'Question a';
      },
    });
  fireEvent.change(box, { target: { value: 'Launch' } });
  expect(box).toHaveValue('Launch');
  expect(reads).toBe(0);
});
