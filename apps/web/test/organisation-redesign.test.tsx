import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, SINKS, server, setAuth } from './server.js';

const company = {
  id: 'org-a',
  key: 'domain:acme.com',
  name: 'Acme',
  kind: 'email_domain',
  domain: 'acme.com',
  githubLogin: 'acme',
  members: 8,
  peopleTotal: 8,
  teamExcluded: 2,
  growth12w: 3,
  activeMembers90d: 5,
  activeMembersPrev90d: 2,
  activeTrend12w: [0, 1, 0, 2, 1, 2, 2, 3, 3, 3, 4, 5],
  engagement: 'warming',
  sources: { github: 5, slack: 3 },
  tags: ['customer'],
  activity90d: 12,
  aliases: [],
  people: [],
  limit: 1,
  firstSeen: '2024-03-01T00:00:00Z',
  lastSeen: '2026-10-20T00:00:00Z',
};
const person = {
  memberId: 'm1',
  name: 'Sam',
  title: 'Engineer',
  tags: ['champion'],
  activityCount: 10,
  accounts: [{ source: 'github' }],
  lastSeen: '2026-10-20T00:00:00Z',
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/organisations/:id', async ({ request }) => {
      recorded.push({
        path: '/v1/organisations/detail',
        search: new URL(request.url).searchParams,
        method: 'GET',
      });
      return HttpResponse.json(company);
    }),
    http.get('/v1/members', async ({ request }) => {
      const search = new URL(request.url).searchParams;
      recorded.push({ path: '/v1/members', search, method: 'GET' });
      const members =
        search.get('team') === 'all'
          ? [
              person,
              search.has('tag')
                ? { ...person, memberId: 'staff-champion', name: 'Staff Champion' }
                : { ...person, memberId: 'staff-leader', name: 'Staff Leader', tags: [] },
            ]
          : [person];
      return HttpResponse.json({ members, total: members.length, limit: 5 });
    }),
    http.get('/v1/activity', async ({ request }) => {
      recorded.push({
        path: '/v1/activity',
        search: new URL(request.url).searchParams,
        method: 'GET',
      });
      return HttpResponse.json({
        events: [
          {
            id: 'a1',
            memberId: 'm1',
            actorName: 'Sam',
            source: 'github',
            type: 'issue',
            title: 'Retry the import',
            occurredAt: '2026-10-20T00:00:00Z',
          },
        ],
        limit: 5,
      });
    }),
    http.get('/v1/notes', () => HttpResponse.json({ notes: [], limit: 3 })),
    http.get('/v1/tags', () =>
      HttpResponse.json({ tags: [{ id: 'champion', name: 'champion' }], limit: 200 }),
    ),
  );
});

it('shows a just-completed CRM write as synced just now', async () => {
  server.use(
    http.get('/v1/sink-deliveries', () =>
      HttpResponse.json({
        deliveries: [{ status: 'sent', sentAt: new Date().toISOString() }],
        total: 1,
      }),
    ),
  );
  mountAt('/organisations/domain:acme.com');
  expect(await screen.findByText('synced just now')).toBeVisible();
});

it('builds a community pre-call brief, unions champions and scopes lists without changing headline counts', async () => {
  const { user, router } = mountAt('/organisations/domain:acme.com');
  await screen.findByText('Retry the import');
  const people = screen.getByRole('table', { name: 'Key people' });
  expect(within(people).getByRole('columnheader', { name: 'Last seen' })).toBeVisible();
  expect(within(people).getAllByRole('link', { name: /Sam/ })).toHaveLength(1);
  expect(within(people).getByText('Engineer')).toBeVisible();
  expect(within(people).getByRole('columnheader', { name: '12 wk' })).toBeVisible();
  expect(screen.getByTestId('organisation-summary')).toHaveTextContent(
    'Community members8Active 90d5New in 12 weeks+3Activity events 90d12First seenMar 2024',
  );
  const reads = recorded.filter((r) => r.path === '/v1/members');
  expect(
    reads.some(
      (r) =>
        r.search.get('limit') === '5' &&
        r.search.get('sort') === 'most_active' &&
        r.search.get('team') === 'false',
    ),
  ).toBe(true);
  expect(reads.some((r) => r.search.get('tag') === 'champion')).toBe(true);
  expect(reads.every((r) => !r.search.get('include')?.includes('email'))).toBe(true);
  const activity = recorded.find((r) => r.path === '/v1/activity');
  expect(activity?.search.get('initiated_by_member')).toBe('true');
  expect(activity?.search.get('include')).toBe('actor,status');
  expect(activity?.search.get('limit')).toBe('5');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  expect(await within(people).findByRole('link', { name: /Staff Leader/ })).toBeVisible();
  expect(await within(people).findByRole('link', { name: /Staff Champion/ })).toBeVisible();
  await waitFor(() =>
    expect(
      recorded
        .filter((r) => r.path === '/v1/activity')
        .at(-1)
        ?.search.has('team'),
    ).toBe(false),
  );
  expect(
    recorded
      .filter((r) => r.path === '/v1/organisations/detail')
      .every((r) => r.search.get('team') === 'false'),
  ).toBe(true);
  expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
    'href',
    expect.stringContaining('organisation=domain%3Aacme.com'),
  );
  expect(screen.getByRole('link', { name: 'All activity →' })).toHaveAttribute(
    'href',
    expect.stringContaining('organisation=domain%3Aacme.com'),
  );
  await user.click(screen.getByRole('link', { name: 'People (2) →' }));
  expect(await screen.findByRole('link', { name: 'Overview' })).toBeVisible();
  expect(router.state.location.search).toMatchObject({ tab: 'people' });
  await user.click(screen.getByRole('link', { name: 'View in Members' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/members'));
  expect(router.state.location.search).toMatchObject({ organisation: company.key, team: true });
});

// QA 2026-12-13 #8: Everyone was component state, lost on reload or Back.
it('keeps Everyone in the URL across the People tab and on reload', async () => {
  const { user, router } = mountAt('/organisations/domain:acme.com');
  await screen.findByText('Retry the import');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ team: true }));
  await user.click(await screen.findByRole('link', { name: /^People \(\d+\) →$/ }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ tab: 'people', team: true }),
  );
  await user.click(await screen.findByRole('link', { name: 'Overview' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ team: true }));
  await user.click(screen.getByRole('button', { name: 'Everyone' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Community' }));
  await waitFor(() => expect(router.state.location.search).toEqual({}));
});
it('opens in the Everyone scope a link names', async () => {
  mountAt('/organisations/domain:acme.com?team=true');
  expect(await screen.findByRole('button', { name: 'Everyone' })).toBeVisible();
  expect(await screen.findByRole('link', { name: /Staff Leader/ })).toBeVisible();
});
it('shows a capped organisation roster on both the overview and the People tab', async () => {
  server.use(
    http.get('/v1/members', ({ request }) => {
      const champions = new URL(request.url).searchParams.has('tag');
      return HttpResponse.json({
        members: [person],
        total: champions ? 1 : 10000,
        totalCapped: !champions,
        ...(!champions ? { nextCursor: 'more' } : {}),
      });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  await user.click(await screen.findByRole('link', { name: 'People (10,000+) →' }));
  expect(await screen.findByText('1 of 10,000+ loaded')).toBeVisible();
  expect(screen.getByText('10,000+')).toBeVisible();
  await user.click(screen.getByRole('checkbox', { name: 'Select Sam' }));
  await user.click(screen.getByRole('button', { name: 'Select all 10,000+' }));
  expect(await screen.findByTestId('select-all-refused')).toHaveTextContent('at least 10,001');
});

it('uses the selected roster total and links to all activity for a staff-only organisation', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...company,
        members: 0,
        peopleTotal: 0,
        activity90d: 0,
        teamExcluded: 9,
      }),
    ),
    http.get('/v1/members', ({ request }) => {
      const search = new URL(request.url).searchParams;
      if (search.get('team') !== 'all') return HttpResponse.json({ members: [], total: 0 });
      if (search.has('tag')) return HttpResponse.json({ members: [person], total: 1 });
      const members = Array.from({ length: 5 }, (_, i) => ({ ...person, memberId: `m${i + 1}` }));
      return HttpResponse.json({ members, total: 9, limit: 5, nextCursor: 'page-two' });
    }),
    http.get('/v1/activity', ({ request }) => {
      if (new URL(request.url).searchParams.has('team')) {
        return HttpResponse.json({ events: [], limit: 5 });
      }
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  expect(await screen.findByRole('link', { name: 'People (0) →' })).toBeVisible();
  expect(await screen.findByText('No activity from Acme yet.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  expect(await screen.findByRole('link', { name: 'People (9) →' })).toBeVisible();
  expect(await screen.findByText('Retry the import')).toBeVisible();
  expect(screen.getByRole('link', { name: 'All activity →' })).toHaveAttribute(
    'href',
    expect.stringContaining('team=true'),
  );
});

it('opens All activity in the selected organisation scope even when a question needs a reply', async () => {
  const event = {
    memberId: 'm1',
    actorName: 'Sam',
    source: 'github',
    type: 'issue',
    occurredAt: new Date().toISOString(),
    tags: [],
  };
  const events = [
    { ...event, id: 'a1', title: 'Answered question', needsReply: false },
    {
      ...event,
      id: 'a2',
      memberId: 'm2',
      actorName: 'Lee',
      title: 'Open question',
      needsReply: true,
    },
  ];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const q = new URL(request.url).searchParams;
      const rows = q.get('needs_reply') === 'true' ? events.filter((e) => e.needsReply) : events;
      return HttpResponse.json({
        events: q.get('include')?.includes('actor') ? rows : [],
        total: rows.length,
        limit: 25,
        daily: [],
      });
    }),
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
  );
  const { user, router } = mountAt('/organisations/domain:acme.com');
  await screen.findByText('Answered question');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  await user.click(screen.getByRole('link', { name: 'All activity →' }));
  expect(await screen.findByRole('button', { name: 'Needs a reply 1' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  expect(await screen.findByText('Answered question')).toBeVisible();
  expect(await screen.findByText('Open question')).toBeVisible();
  expect(router.state.location.search).toMatchObject({
    organisation: 'domain:acme.com',
    team: true,
    view: 'all',
  });
});

it('includes and labels a mixed-case Champion beyond the five activity leaders', async () => {
  server.use(
    http.get('/v1/tags', () => HttpResponse.json({ tags: [{ id: 'winner', name: 'Champion' }] })),
    http.get('/v1/members', ({ request }) =>
      HttpResponse.json({
        members:
          new URL(request.url).searchParams.get('tag') === 'champion'
            ? [{ ...person, memberId: 'm2', name: 'Lee', tags: ['Champion'] }]
            : [{ ...person, tags: ['Former champion'] }],
      }),
    ),
  );
  mountAt('/organisations/domain:acme.com');
  const row = (await screen.findByRole('link', { name: /Lee/ })).closest('tr');
  expect(row).toHaveTextContent('Champion');
  const people = screen.getByRole('table', { name: 'Key people' });
  expect(within(people).getByRole('link', { name: /Sam/ }).closest('tr')).not.toHaveTextContent(
    'champion',
  );
});

it('shows loading skeletons and retryable page errors without an empty brief', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fail = true;
  server.use(
    http.get('/v1/organisations/:id', async () => {
      await pending;
      return fail
        ? HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 })
        : HttpResponse.json(company);
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  expect(await screen.findByRole('status', { name: 'Loading organization' })).toBeVisible();
  release();
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this organization");
  expect(screen.queryByRole('table', { name: 'Key people' })).toBeNull();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('table', { name: 'Key people' })).toBeVisible();
});

it('provides a back link when the company no longer exists', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({ error: { code: 'NOT_FOUND', message: 'missing' } }, { status: 404 }),
    ),
  );
  mountAt('/organisations/domain:missing.com');
  expect(
    await screen.findByText('No organization domain:missing.com in this workspace'),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to Organizations' })).toHaveAttribute(
    'href',
    '/organisations',
  );
});

it('shows empty people, activity and notes without inventing facts', async () => {
  server.use(
    http.get('/v1/members', () => HttpResponse.json({ members: [], total: 0, limit: 5 })),
    http.get('/v1/activity', () => HttpResponse.json({ events: [], limit: 5 })),
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...company,
        members: 0,
        activeMembers90d: undefined,
        growth12w: 0,
        firstSeen: undefined,
        teamExcluded: 0,
      }),
    ),
  );
  mountAt('/organisations/domain:acme.com');
  expect(await screen.findByText('Nobody here has been active yet.')).toBeVisible();
  expect(await screen.findByText('No activity from Acme yet.')).toBeVisible();
  expect(await screen.findByText('No notes yet.')).toBeVisible();
  expect(screen.queryByText('active 90d')).toBeNull();
});

it('keeps the brief when a region fails, and retries that region', async () => {
  let fail = true;
  server.use(
    http.get('/v1/activity', () =>
      fail
        ? HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 })
        : HttpResponse.json({ events: [], limit: 5 }),
    ),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Couldn’t load activity');
  expect(screen.getByRole('table', { name: 'Key people' })).toBeVisible();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No activity from Acme yet.')).toBeVisible();
});

it.each([
  'acme.com',
  'Community members',
  'Active 90d',
  'New in 12 weeks',
  'Activity events 90d',
  'First seen',
  'Why',
  'Recent activity',
  'Alias…',
  'Not an organization…',
])('opens the %s definition on hover and focus, and closes on Escape', async (label) => {
  const { user } = mountAt('/organisations/domain:acme.com');
  await screen.findByText('Retry the import');
  const trigger =
    label === 'acme.com'
      ? (screen.getAllByText(label).find((e) => e.classList.contains('tip-trigger')) as HTMLElement)
      : screen.getByText(label);
  await user.hover(trigger);
  expect(await screen.findByRole('dialog', { name: label })).toBeVisible();
  await user.keyboard('{Escape}');
  await user.unhover(trigger);
  const matches = trigger.matches.bind(trigger);
  vi.spyOn(trigger, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => trigger.focus());
  expect(screen.getByRole('dialog', { name: label })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog', { name: label })).toBeNull();
});

it('adds a note in the rail, retains a refused draft and sends the organization id', async () => {
  const writes: unknown[] = [];
  let fail = true;
  server.use(
    http.post('/v1/notes', async ({ request }) => {
      writes.push(await request.json());
      return fail
        ? HttpResponse.json(
            { error: { code: 'FORBIDDEN', message: "You can't add notes here" } },
            { status: 403 },
          )
        : HttpResponse.json({ id: 'n1' });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  await screen.findByText('No notes yet.');
  screen.getByRole('button', { name: 'Add note' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('textbox', { name: 'Add a note' })).toHaveFocus();
  await user.type(screen.getByRole('textbox', { name: 'Add a note' }), 'Renewal in November');
  await user.click(screen.getAllByRole('button', { name: 'Add note' }).at(-1) as HTMLElement);
  expect(await screen.findByRole('alert')).toHaveTextContent("You can't add notes here");
  expect(screen.getByRole('textbox', { name: 'Add a note' })).toHaveValue('Renewal in November');
  fail = false;
  await user.click(screen.getAllByRole('button', { name: 'Add note' }).at(-1) as HTMLElement);
  expect(await screen.findByText('Note added')).toBeVisible();
  expect(writes[0]).toMatchObject({
    targetType: 'organisation',
    targetId: 'org-a',
    body: 'Renewal in November',
    mentions: [],
  });
});

it.each(['Cancel', 'Escape'])('clears a discarded exclusion reason on %s', async (action) => {
  const { user } = mountAt('/organisations/domain:acme.com');
  const open = await screen.findByRole('button', { name: 'Not an organization…' });
  await user.click(open);
  await user.type(screen.getByRole('textbox', { name: 'Reason (optional)' }), 'Wrong company');
  if (action === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
  else await user.keyboard('{Escape}');
  await user.click(open);
  expect(screen.getByRole('textbox', { name: 'Reason (optional)' })).toHaveValue('');
});

it('confirms exclusion and downstream clearing, then confirms restoring the CRM record', async () => {
  let excluded = false;
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...company,
        ...(excluded
          ? {
              exclusion: {
                excludedAt: '2026-10-22T10:00:00Z',
                excludedBy: { type: 'user', id: 'u1' },
                reason: 'Agency',
              },
            }
          : {}),
      }),
    ),
    http.post('/v1/organisations/:id/exclude', async ({ params, request }) => {
      writes.push({ id: params.id, body: await request.json() });
      excluded = true;
      return HttpResponse.json({ organisationId: 'org-a' });
    }),
    http.post('/v1/organisations/:id/exclude/remove', ({ params }) => {
      writes.push({ restore: params.id });
      excluded = false;
      return HttpResponse.json({ restored: true });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  await user.click(await screen.findByRole('button', { name: 'Not an organization…' }));
  const dialog = screen.getByRole('dialog', { name: 'Not an organization?' });
  expect(dialog).toHaveTextContent('8 people keep their profiles');
  expect(dialog).toHaveTextContent('their Datum key cleared and headcount set to 0');
  await user.type(screen.getByRole('textbox', { name: 'Reason (optional)' }), 'Agency');
  expect(writes).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Exclude organization' }));
  expect(await screen.findByRole('region', { name: 'Excluded organization' })).toHaveTextContent(
    'Agency',
  );
  expect(writes[0]).toEqual({ id: 'domain:acme.com', body: { reason: 'Agency' } });
  expect(screen.queryByRole('table', { name: 'Key people' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Restore' }));
  expect(screen.getByRole('dialog', { name: 'Restore Acme?' })).toHaveTextContent(
    'Re-create the company record in Accounts → HubSpot',
  );
  expect(writes).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Restore organization' }));
  expect(await screen.findByText('Restored')).toBeVisible();
  expect(writes[1]).toEqual({ restore: 'domain:acme.com' });
});

it('keeps exclusions read-only for members', async () => {
  setAuth({ role: 'member' });
  mountAt('/organisations/domain:acme.com');
  await screen.findByText('Retry the import');
  expect(screen.queryByRole('button', { name: 'Alias…' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Not an organization…' })).toBeNull();
});

it('keeps a rejected exclusion open with its reason and allows retry', async () => {
  server.use(
    http.post('/v1/organisations/:id/exclude', () =>
      HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'Already excluded', hint: 'Refresh this company.' } },
        { status: 409 },
      ),
    ),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  await user.click(await screen.findByRole('button', { name: 'Not an organization…' }));
  await user.type(screen.getByRole('textbox', { name: 'Reason (optional)' }), 'Personal domain');
  await user.click(screen.getByRole('button', { name: 'Exclude organization' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Refresh this company.');
  expect(screen.getByRole('textbox', { name: 'Reason (optional)' })).toHaveValue('Personal domain');
});

it('restores an excluded company directly when there is no downstream sink', async () => {
  let restores = 0;
  server.use(
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...company,
        exclusion: {
          excludedAt: '2026-10-22T00:00:00Z',
          excludedBy: { type: 'user', id: null },
          reason: null,
        },
      }),
    ),
    http.post('/v1/organisations/:id/exclude/remove', () => {
      restores++;
      return HttpResponse.json({ restored: true });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  await user.click(await screen.findByRole('button', { name: 'Restore' }));
  await waitFor(() => expect(restores).toBe(1));
  expect(screen.queryByRole('dialog', { name: 'Restore Acme?' })).toBeNull();
});

it.each(['activity', 'notes', 'about'])(
  'redirects the old %s tab to the pre-call brief',
  async (tab) => {
    const { router } = mountAt(`/organisations/domain:acme.com?tab=${tab}`);
    await screen.findByRole('table', { name: 'Key people' });
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('tab'));
  },
);

it('opens the full note history by keyboard and returns focus on Escape', async () => {
  server.use(
    http.get('/v1/notes', ({ request }) => {
      const limit = Number(new URL(request.url).searchParams.get('limit'));
      return HttpResponse.json({
        notes: [],
        limit,
        ...(limit === 3 ? { nextCursor: 'older' } : {}),
      });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  const all = await screen.findByRole('button', { name: 'All notes' });
  act(() => all.focus());
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('dialog', { name: 'All notes' })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog', { name: 'All notes' })).not.toBeInTheDocument();
  expect(all).toHaveFocus();
});

it.each(['disabled', 'archived'])(
  'discloses exclusion cleanup with only %s copy holders',
  async (state) => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks:
            state === 'archived'
              ? []
              : SINKS.filter((s) => s.subject === 'organisation').map((s) => ({
                  ...s,
                  enabled: false,
                })),
        }),
      ),
    );
    const { user } = mountAt('/organisations/domain:acme.com');
    await user.click(await screen.findByRole('button', { name: 'Not an organization…' }));
    const dialog = screen.getByRole('dialog', { name: 'Not an organization?' });
    expect(dialog).toHaveTextContent(/existing CRM and warehouse copies/i);
    expect(dialog).toHaveTextContent(/disabled and archived/i);
    expect(dialog).toHaveTextContent(/Datum key cleared and headcount set to 0/i);
    expect(within(dialog).getByRole('button', { name: 'Exclude organization' })).toBeEnabled();
  },
);

it.each(['disabled', 'archived'])(
  'discloses alias cleanup with only %s copy holders',
  async (state) => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks:
            state === 'archived'
              ? []
              : SINKS.filter((s) => s.subject === 'organisation').map((s) => ({
                  ...s,
                  enabled: false,
                })),
        }),
      ),
    );
    const { user } = mountAt('/organisations/domain:acme.com');
    await user.click(await screen.findByRole('button', { name: 'Alias…' }));
    await user.type(
      screen.getByRole('combobox', { name: 'Alternate organization key' }),
      'domain:beta.com',
    );
    await user.click(screen.getByRole('button', { name: 'Add alias' }));
    const dialog = screen.getByRole('dialog', { name: 'Alias to Acme' });
    expect(dialog).toHaveTextContent(/existing CRM and warehouse copies/i);
    expect(dialog).toHaveTextContent(/disabled and archived/i);
    expect(dialog).toHaveTextContent(/Datum key cleared and headcount set to 0/i);
    expect(dialog).toHaveTextContent(/canonical company.*updated/i);
  },
);

it('labels lifecycle-only activity as events rather than contributions', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({ ...company, activeMembers90d: 0, activity90d: 12 }),
    ),
  );
  const { user } = mountAt('/organisations/domain:acme.com');
  const label = await screen.findByText('Activity events 90d');
  expect(screen.getByTestId('organisation-summary')).toHaveTextContent('Active 90d0');
  expect(screen.getByTestId('organisation-summary')).toHaveTextContent('Activity events 90d12');
  expect(screen.queryByText('contributions 90d')).toBeNull();
  await user.hover(label);
  const tip = await screen.findByRole('dialog', { name: 'Activity events 90d' });
  expect(tip).toHaveTextContent(/including lifecycle and membership events/i);
  expect(within(tip).getByRole('link', { name: /Learn more/ })).toHaveAttribute(
    'href',
    expect.stringContaining('/docs/members/organisations'),
  );
});
