import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { keyboardFocus } from './member-focus.js';
import { mountAt } from './render.js';
import { MEMBER, recorded, reset, server, setAuth } from './server.js';

beforeEach(reset);
const event = (n: number) => ({
  id: `event-${n}`,
  source: 'github',
  type: n % 2 ? 'comment' : 'issue',
  title: n === 1 ? null : `Contribution ${n}`,
  ref: 'Help',
  url: `https://example.test/thread/${n}`,
  occurredAt: '2026-10-01T12:00:00Z',
});
const fail = (code: string, message: string, status = 503) =>
  HttpResponse.json({ error: { code, message } }, { status });

it('shows twenty-five titles, source counts, sent-only routing and earlier history without tabs', async () => {
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const q = new URL(request.url).searchParams;
      return HttpResponse.json({
        events: q.get('limit') === '1' ? [] : Array.from({ length: 28 }, (_, n) => event(n)),
        total: 28,
      });
    }),
    http.get('/v1/routing-deliveries', () =>
      HttpResponse.json({
        deliveries: [
          {
            id: 'sent',
            activityId: 'event-0',
            status: 'sent',
            ruleName: 'Wins',
            destinationName: '#community-wins',
            postedAt: '2026-10-01T12:00:00Z',
          },
          {
            id: 'failed',
            activityId: 'event-1',
            status: 'skipped',
            ruleName: 'Secret failed destination',
          },
        ],
        total: 2,
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const history = await screen.findByRole('region', { name: 'Contribution history' });
  expect(screen.getByText('Last seen')).toBeVisible();
  expect(await within(history).findByText('Contribution 24')).toBeVisible();
  expect(within(history).queryByText('Contribution 25')).toBeNull();
  expect(within(history).getByRole('link', { name: 'In a thread' })).toHaveAttribute(
    'href',
    'https://example.test/thread/1',
  );
  expect(await within(history).findByText('Routed → #community-wins · 1 Oct')).toBeVisible();
  expect(within(history).queryByText(/Secret failed destination/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Overview' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add note' })).toHaveClass('bg-accent');
  await user.click(within(history).getByRole('button', { name: /Show 3 earlier/ }));
  expect(within(history).getByText('Contribution 27')).toBeVisible();
});

it('counts the same post in history, source totals, calendar and key facts', async () => {
  const summaries: string[] = [];
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ ...MEMBER, activityCount: 3, contributionCount: 1 }),
    ),
    http.get('/v1/activity', ({ request }) => {
      const q = new URL(request.url).searchParams;
      const events =
        q.get('is_contribution') !== 'true'
          ? [event(0), event(2), event(3)]
          : q.get('source') === 'slack'
            ? []
            : [event(0)];
      return HttpResponse.json({ events, total: events.length });
    }),
    http.get('/v1/activity/summary', ({ request }) => {
      const filter = new URL(request.url).searchParams.get('is_contribution');
      summaries.push(String(filter));
      const total = filter === 'true' ? 1 : 3;
      return HttpResponse.json({
        until: '2026-10-01T12:00:00Z',
        sources: [{ source: 'github', total, buckets: [...Array<number>(364).fill(0), total] }],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  const history = within(await screen.findByRole('region', { name: 'Contribution history' }));
  expect(await history.findByText('Contribution 0')).toBeVisible();
  expect(history.queryByText('Contribution 2')).toBeNull();
  expect(await history.findByRole('button', { name: 'GitHub 1' })).toBeVisible();
  expect(history.getAllByText('1 contribution')).toHaveLength(2);
  expect(screen.getByText('Contributions · 12 weeks').nextElementSibling).toHaveTextContent(/^1/);
  expect(summaries).toEqual(['true']);
  await user.click(history.getByRole('link', { name: 'View activity' }));
  expect(await screen.findByText('Contribution 2')).toBeVisible();
});

it('sums the same calendar weeks as the members list, not the last 84 days', async () => {
  // Thursday 1 October 2026: this week began on Monday 28 September, so the
  // window is that Monday to Thursday plus the eleven whole weeks before it.
  const buckets = Array<number>(365).fill(0);
  buckets[365 - 81] = 2; // Monday 13 July, the first day inside
  buckets[365 - 82] = 5; // Sunday 12 July, inside 84 days but not the window
  buckets[365 - 165] = 1; // Monday 20 April, the same start twelve weeks earlier
  buckets[365 - 166] = 9; // Sunday 19 April, before it
  server.use(
    http.get('/v1/activity/summary', () =>
      HttpResponse.json({
        until: '2026-10-01T12:00:00Z',
        sources: [{ source: 'github', total: 7, buckets }],
      }),
    ),
  );
  mountAt('/members/mem-1');
  const value = (await screen.findByText('Contributions · 12 weeks')).nextElementSibling;
  await waitFor(() => expect(value).toHaveTextContent(/^2/));
  // The earlier window stops on the same weekday, so 9 to 12 July are in neither.
  expect(screen.getByText('▲ 1 vs prior')).toBeVisible();
});

it('keeps a join under All without counting it as a contribution', async () => {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ ...MEMBER, activityCount: 1, contributionCount: 0 }),
    ),
    http.get('/v1/activity', () => HttpResponse.json({ events: [], total: 0 })),
    http.get('/v1/members/:id/timeline', () =>
      HttpResponse.json({
        items: [
          {
            ...event(0),
            type: 'contribution',
            record_type: 'contribution',
            kind: 'join',
            title: 'Joined today',
            at: event(0).occurredAt,
          },
        ],
        nextCursor: null,
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByText('Joined today')).toBeVisible();
  expect(screen.queryByRole('group', { name: 'History sources' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Contributions' }));
  expect(await screen.findByText('No contributions recorded.')).toBeVisible();
  expect(screen.getAllByText('0 contributions')).toHaveLength(2);
});

it('keeps the source in the URL and sends it to the history API', async () => {
  const requests: string[] = [];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.get('limit') !== '1') requests.push(q.get('source') ?? 'all');
      return HttpResponse.json({ events: [event(0)], total: 1 });
    }),
  );
  const { user, router } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'GitHub 1' }));
  await waitFor(() => expect(requests.at(-1)).toBe('github'));
  expect(router.state.location.search.source).toBe('github');
  expect(screen.getByRole('button', { name: 'GitHub 1' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByRole('button', { name: 'All' }));
  await waitFor(() => expect(requests.at(-1)).toBe('all'));
});

it('gives the Contributions choice every entry with its time, on a phone too', async () => {
  setAuth({ workflows: true });
  const rows = Array.from({ length: 27 }, (_, n) => event(n));
  server.use(
    http.get('/v1/activity', () => HttpResponse.json({ events: rows, total: 27 })),
    http.get('/v1/members/:id/timeline', () => HttpResponse.json({ items: [], nextCursor: null })),
  );
  const { user } = mountAt('/members/mem-1');
  const choices = within(await screen.findByRole('group', { name: 'History type' }));
  await user.click(choices.getByRole('button', { name: 'Contributions' }));
  const history = screen.getByRole('region', { name: 'Contribution history' });
  const last = await within(history).findByText('Contribution 24');
  // jsdom has no breakpoints, so the classes that hide things on a phone stand in.
  expect(last.closest('.max-md\\:hidden')).toBeNull();
  const time = last.closest('.daily-contribution')?.querySelector('time');
  expect(time).toHaveTextContent(
    new Date(rows[24]?.occurredAt ?? '').toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    }),
  );
  const earlier = within(history).getByRole('button', { name: /Show 2 earlier/ });
  expect(earlier).not.toHaveClass('hidden');
  await user.click(earlier);
  expect(within(history).getByText('Contribution 26')).toBeVisible();
});

it('retries an earlier page without discarding visible history', async () => {
  let failed = true;
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.get('cursor')) {
        return failed
          ? fail('DATABASE', 'offline')
          : HttpResponse.json({ events: [event(10)], total: 11 });
      }
      return HttpResponse.json({
        events: Array.from({ length: 10 }, (_, n) => event(n)),
        nextCursor: 'earlier',
        total: 11,
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: /Show 1 earlier/ }));
  expect(await screen.findByRole('button', { name: "Couldn't load. Retry" })).toBeVisible();
  expect(screen.getByText('Contribution 9')).toBeVisible();
  failed = false;
  await user.click(screen.getByRole('button', { name: "Couldn't load. Retry" }));
  expect(await screen.findByText('Contribution 10')).toBeVisible();
});

it('confirms a capped enrichment lookup and calls the member API', async () => {
  let lookups = 0;
  server.use(
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({
        month: '2026-10',
        providers: [{ provider: 'pdl', hasKey: true, calls: 0, cap: 10, remaining: 10 }],
      }),
    ),
    http.post('/v1/members/mem-1/enrich', () => {
      lookups += 1;
      return HttpResponse.json({});
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Enrich now' }));
  const dialog = screen.getByRole('dialog', { name: 'Enrich this member?' });
  expect(lookups).toBe(0);
  await user.click(within(dialog).getByRole('button', { name: 'Enrich now' }));
  await waitFor(() => expect(lookups).toBe(1));
  expect(await screen.findByText('Lookup queued')).toBeVisible();
});

it('renders member skeletons while the member read is pending', async () => {
  server.use(http.get('/v1/members/:id', () => new Promise<never>(() => {})));
  mountAt('/members/mem-1');
  expect(await screen.findByRole('status', { name: 'Loading member' })).toBeVisible();
  expect(screen.queryByText('No contributions recorded.')).toBeNull();
});

it.each([
  ['NOT_FOUND', 'missing', 'No member with this id in this workspace.'],
  ['DATABASE', 'offline', "Can't reach the database. Try again."],
  ['CONFLICT', 'member erased', 'This person was erased.'],
])('handles %s without inventing member data', async (code, message, copy) => {
  server.use(http.get('/v1/members/:id', () => fail(code, message)));
  mountAt('/members/mem-1');
  expect(await screen.findByRole('alert')).toHaveTextContent(copy);
  expect(screen.queryByRole('region', { name: 'Contribution history' })).toBeNull();
  if (code === 'DATABASE') expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  if (code === 'CONFLICT')
    expect(screen.queryByRole('link', { name: 'Back to members' })).toBeNull();
});

it('renders empty sections without an email reveal or an organization explanation', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        activityCount: 0,
        contributionCount: 0,
        emails: [],
        emailsMasked: [],
        profile: {},
        provenance: [],
        customFields: [],
        organisations: [],
        segments: [],
        tags: [],
      }),
    ),
    http.get('/v1/activity', () => HttpResponse.json({ events: [], total: 0 })),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByText('No contributions recorded.')).toBeVisible();
  expect(screen.queryByRole('group', { name: 'History sources' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show addresses' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Organization' })).toBeNull();
  expect(
    within(screen.getByTestId('member-segments')).getByText('No segments or tags yet.'),
  ).toBeVisible();
});

it('keeps the rail usable after history or links fail and retries each region', async () => {
  let failed = true;
  server.use(
    http.get('/v1/activity', () =>
      failed ? fail('DATABASE', 'offline') : HttpResponse.json({ events: [event(0)], total: 1 }),
    ),
    http.get('/v1/members/:id/explain', () => fail('DATABASE', 'links offline')),
  );
  const { user } = mountAt('/members/mem-1');
  const history = await screen.findByRole('region', { name: 'Contribution history' });
  await within(history).findByText(/Couldn't load history/);
  expect(await screen.findByText(/Couldn't load links/)).toBeVisible();
  expect(screen.getByText('priyar', { exact: true })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add note' })).toBeEnabled();
  failed = false;
  await user.click(within(history).getByRole('button', { name: 'Retry' }));
  expect(await within(history).findByText('Contribution 0')).toBeVisible();
});

it('opens documented tooltips on hover and focus, with keyboard access to Explain', async () => {
  const { user, router } = mountAt('/members/mem-1');
  const history = await screen.findByRole('heading', { name: 'History' });
  expect(screen.getByRole('heading', { name: 'Identity' })).toBeVisible();
  await user.hover(within(history).getByText('History'));
  expect(await screen.findByText('Titles and places only, not message text.')).toBeVisible();
  await user.unhover(within(history).getByText('History'));
  const explain = screen.getByRole('button', { name: 'Explain' });
  keyboardFocus(explain);
  expect(
    await screen.findByText("Each link's evidence, method, score and who made it."),
  ).toBeVisible();
  await user.keyboard('{Escape}{Enter}');
  expect(await screen.findByRole('dialog', { name: 'Explain identity' })).toBeVisible();
  expect(router.state.location.search.tab).toBe('accounts');
  await user.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Explain identity' })).toBeNull(),
  );
  expect(explain).toHaveFocus();
});

it('chooses a split account, keeps the reason, and calls the split API', async () => {
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Split an account…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Split this identity out' });
  await user.click(within(dialog).getByRole('radio', { name: 'GitHub · priyar' }));
  const reason = within(dialog).getByRole('textbox');
  await user.clear(reason);
  await user.type(reason, 'Different people confirmed');
  await user.click(within(dialog).getByRole('checkbox', { name: 'And never propose it again' }));
  await user.click(within(dialog).getByRole('button', { name: 'Split it out' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.path.endsWith('/split'))?.body).toMatchObject({
      identity_id: 'id-b',
      reason: 'Different people confirmed',
      never_again: true,
    }),
  );
});

it('shows one anchor when a link stores its endpoints in reverse order', async () => {
  server.use(
    http.get('/v1/members/:id/explain', () =>
      HttpResponse.json({
        memberId: 'mem-1',
        links: [
          {
            linkId: 'link-1',
            a: 'id-b',
            b: 'id-a',
            aLabel: 'github:priyar',
            bLabel: 'slack:priya.r',
            method: 'probabilistic',
            confidence: 0.87,
            pinned: false,
            createdBy: { type: 'system' },
            createdAt: '2026-10-01T12:00:00Z',
            evidence: [],
            signals: [],
            gate: [],
            guards: [],
          },
        ],
        openReviewItems: [],
      }),
    ),
  );
  mountAt('/members/mem-1');
  const evidence = await screen.findByText('probabilistic 0.87');
  const row = evidence.closest('div')?.parentElement as HTMLElement;
  expect(within(row).getByText('GitHub')).toBeVisible();
  expect(row).toHaveTextContent('priyar · probabilistic 0.87');
  expect(screen.getAllByText(/anchor account/)).toHaveLength(1);
});

it('keeps correction and manual-activity carriers off Identity and out of Split (F-members-18)', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        identities: [
          ...MEMBER.identities,
          {
            identityId: 'id-correction',
            source: 'self',
            externalId: 'member:mem-1',
            connectionId: 'conn-manual',
            label: 'self:member:mem-1',
            carrier: true,
          },
          {
            identityId: 'id-talk',
            source: 'generic',
            externalId: 'manual:mem-1',
            connectionId: 'conn-manual-activity',
            label: 'generic:manual:mem-1',
            carrier: true,
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByText('2 accounts', { exact: false })).toBeVisible();
  expect(screen.queryByText(/Added by hand/)).toBeNull();
  expect(screen.queryByText(/Push API/)).toBeNull();
  expect(screen.queryByText('member:mem-1')).toBeNull();
  expect(screen.queryByText('manual:mem-1')).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Split an account…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Split this identity out' });
  const radios = within(dialog).getAllByRole('radio');
  expect(radios).toHaveLength(2);
  expect(within(dialog).queryByRole('radio', { name: /member:mem-1|manual:mem-1/ })).toBeNull();
  expect(radios[0]).toBeChecked();
  expect(radios[0]).toHaveAttribute('value', MEMBER.identities[0]?.identityId);
});

it('focuses the inline note composer and saves without leaving the member', async () => {
  const { user, router } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Add note' }));
  const input = await screen.findByLabelText('Add a note');
  await waitFor(() => expect(input).toHaveFocus());
  await user.type(input, 'Discuss a case study');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'POST' && r.path === '/v1/notes')?.body).toMatchObject(
      { targetType: 'member', targetId: 'mem-1', body: 'Discuss a case study' },
    ),
  );
  expect(router.state.location.pathname).toBe('/members/mem-1');
});

it('confirms Notify me before creating a team DM rule and disables it for non-owners', async () => {
  const view = mountAt('/members/mem-1');
  await view.user.click(await screen.findByRole('button', { name: 'Notify me' }));
  expect(
    recorded.filter((r) => r.method === 'POST' && r.path === '/v1/routing-rules'),
  ).toHaveLength(0);
  await view.user.click(screen.getByRole('button', { name: 'Follow' }));
  expect(await screen.findByRole('button', { name: 'Following' })).toBeDisabled();
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
  ).toMatchObject({ destination_user_email: 'ada@lattice.com', filter: { member: 'mem-1' } });
  view.unmount();
  setAuth({ role: 'member' });
  mountAt('/members/mem-1');
  const button = await screen.findByRole('button', { name: 'Notify me' });
  expect(button).toBeDisabled();
  keyboardFocus(button.closest('[tabindex]') as HTMLElement);
  expect(await screen.findByText('Ask an owner to turn this on.')).toBeVisible();
});

it('lets a viewer inspect links without offering split or undo', async () => {
  setAuth({ role: 'viewer' });
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('probabilistic 0.71');
  const segments = within(screen.getByTestId('member-segments'));
  expect(await segments.findByText('Contacted')).toBeVisible();
  expect(segments.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', { name: /Split an account/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Explain' }));
  const dialog = await screen.findByRole('dialog', { name: 'Explain identity' });
  expect(within(dialog).getByText('Linked accounts')).toBeVisible();
  expect(within(dialog).queryByRole('button', { name: /^(Split |Undo )/ })).toBeNull();
});

it('says who put each tag on, and does not guess at a name', async () => {
  const at = '2026-09-20T12:00:00Z';
  const by = {
    named: { type: 'user', name: 'Mira Sen' },
    unnamed: { type: 'user' },
    key: { type: 'api_key' },
    terminal: { type: 'operator' },
    source: { type: 'system' },
  };
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        tags: Object.keys(by),
        tagAssignments: Object.entries(by).map(([name, addedBy]) => ({
          name,
          addedAt: at,
          addedBy,
        })),
      }),
    ),
  );
  mountAt('/members/mem-1');
  const card = await screen.findByTestId('member-segments');
  await within(card).findByText('named');
  for (const words of [
    'by Mira Sen',
    'by a teammate',
    'via API',
    'from the terminal',
    'automatically',
  ])
    expect(card).toHaveTextContent(`added 20 Sept 2026 ${words}`);
});

it('credits two tags that read the same to the people who added them', async () => {
  const masked = 'a***@example.com';
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        tags: [masked, masked],
        tagAssignments: ['Mira Sen', 'Sam Okafor'].map((name) => ({
          name: masked,
          addedAt: '2026-09-20T12:00:00Z',
          addedBy: { type: 'user', name },
        })),
      }),
    ),
  );
  mountAt('/members/mem-1');
  const card = await screen.findByTestId('member-segments');
  await within(card).findByText(/by Mira Sen/);
  // Order matters: each credit belongs to the tag in the same place.
  expect(card.textContent?.match(/by (Mira Sen|Sam Okafor)/g)).toEqual([
    'by Mira Sen',
    'by Sam Okafor',
  ]);
});

it.each([
  [{ location_city: 'Bengaluru', location_country: 'IN' }, 'Bengaluru, IN'],
  [{ location_city: ['Berlin, Germany'], location_country: 'Germany' }, 'Berlin, Germany'],
  [{ location_country: 'Kenya' }, 'Kenya'],
  [{ location_city: 'Columbus', location_country: 'US' }, 'Columbus, US'],
])('shows where somebody is in the phone header (%o)', async (location, place) => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ ...MEMBER, profile: { ...MEMBER.profile, ...location } }),
    ),
  );
  mountAt('/members/mem-1');
  const line = await screen.findByTitle('Staff Engineer at Lattice');
  // jsdom has no breakpoints: the phone's half of the line is the one hidden from `md` up.
  expect(line.querySelector('.md\\:hidden')?.textContent).toBe(
    `Staff Engineer at Lattice · ${place}`,
  );
});

it('shows the location on a phone when it is all that is known', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        organisations: [],
        profile: { name: MEMBER.name, location_city: 'Lisbon' },
      }),
    ),
  );
  mountAt('/members/mem-1');
  const line = await screen.findByTitle('Lisbon');
  expect(line).toHaveClass('md:hidden');
  expect(line).toHaveTextContent(/^Lisbon$/);
});

it('does not describe disconnected accounts as additional anchors', async () => {
  server.use(http.get('/v1/members/:id/explain', () => HttpResponse.json({ links: [] })));
  mountAt('/members/mem-1');
  expect(await screen.findByText('anchor account')).toBeVisible();
  expect(screen.getByText('priyar')).toBeVisible();
});

it.each([
  ['user-1', 'Linked by you'],
  ['user-2', 'Linked by a teammate'],
])('credits a hand-made link by %s to the right person', async (creator, label) => {
  server.use(
    http.get('/v1/members/:id/explain', () =>
      HttpResponse.json({
        memberId: 'mem-1',
        identities: MEMBER.identities,
        openReviewItems: [],
        links: [
          {
            linkId: 'link-1',
            a: 'id-a',
            b: 'id-b',
            aLabel: 'slack:priya.r',
            bLabel: 'github:priyar',
            confidence: 1,
            method: 'review',
            pinned: true,
            createdBy: { type: 'user', id: creator },
            createdAt: '2026-09-02T12:00:00.000Z',
            evidence: [],
            signals: [],
            gate: [],
            guards: [],
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('manual');
  await user.click(screen.getByRole('button', { name: 'Explain' }));
  const dialog = await screen.findByRole('dialog', { name: 'Explain identity' });
  // Both accounts touch the one link, and neither says anyone else made it.
  expect(await within(dialog).findAllByText(new RegExp(`^${label} · `))).toHaveLength(2);
  expect(within(dialog).queryAllByText(/^Linked by /)).toHaveLength(2);
});

it('keeps multiple links separate and distinguishes API and import decisions from automatic matches', async () => {
  const link = {
    a: 'id-a',
    aLabel: 'slack:priya.r',
    method: 'manual',
    createdAt: '2026-10-01T12:00:00Z',
    confidence: 1,
    pinned: true,
    evidence: [],
    signals: [],
    gate: [],
    guards: [],
  };
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        identityCount: 3,
        identities: [
          ...MEMBER.identities,
          {
            identityId: 'id-c',
            externalId: '1234',
            source: 'generic',
            connectionName: 'CRM contacts',
          },
        ],
      }),
    ),
    http.get('/v1/members/:id/explain', () =>
      HttpResponse.json({
        links: [
          { ...link, linkId: '1', b: 'id-b', bLabel: 'github:priyar', createdBy: { type: 'api' } },
          {
            ...link,
            linkId: '2',
            b: 'id-c',
            bLabel: 'generic:1234',
            createdBy: { type: 'import' },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const identity = (await screen.findByRole('heading', { name: 'Identity' })).closest(
    'section',
  ) as HTMLElement;
  expect(await within(identity).findByText('API')).toBeVisible();
  expect(within(identity).getByText('import')).toBeVisible();
  expect(within(identity).queryByText(/by hand/)).toBeNull();
  // merge_members pins its link; the API label must still say so.
  await user.hover(within(identity).getByText('API'));
  expect(
    await screen.findByText(
      'An API key or MCP server linked these accounts. This link is pinned. The matcher cannot undo it.',
    ),
  ).toBeVisible();
  await user.unhover(within(identity).getByText('API'));
  await user.click(within(identity).getByRole('button', { name: 'Explain' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Explain identity' }));
  expect(dialog.getByText('2 links')).toBeVisible();
  expect(dialog.getByText(/^Linked via API ·/)).toBeVisible();
  expect(dialog.getByText(/^Linked by import ·/)).toBeVisible();
  expect(dialog.getByText('CRM contacts')).toBeVisible();
  expect(dialog.queryByText(/Merged automatically/)).toBeNull();
});

it('returns to Contributions when Back restores a source', async () => {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/community-actions', () =>
      HttpResponse.json({ actions: [], items: [], nextCursor: null }),
    ),
    http.get('/v1/activity', () => HttpResponse.json({ events: [event(1)], total: 1 })),
  );
  const { user, router } = mountAt('/members/mem-1?source=github');
  const choices = within(await screen.findByRole('group', { name: 'History type' }));
  await user.click(choices.getByRole('button', { name: 'Actions' }));
  await waitFor(() => expect(router.state.location.search.source).toBeUndefined());
  expect(choices.getByRole('button', { name: 'Actions' })).toHaveAttribute('aria-pressed', 'true');
  router.history.back();
  await waitFor(() => expect(router.state.location.search.source).toBe('github'));
  await waitFor(() =>
    expect(choices.getByRole('button', { name: 'Contributions' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );
});
