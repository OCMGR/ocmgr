import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { keyboardFocus } from './member-focus.js';
import { mountAt } from './render.js';
import { LINKS, MEMBER, recorded, reset, server } from './server.js';

beforeEach(reset);

it('opens manual entry and detailed filters from History and returns to History', async () => {
  let submitted: unknown;
  server.use(
    http.post('/v1/sources/manual/push', async ({ request }) => {
      submitted = await request.json();
      return HttpResponse.json({ accepted: true });
    }),
  );
  const { user, router } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
  await user.type(screen.getByLabelText('Activity type'), 'talk');
  await user.type(screen.getByLabelText('Activity title'), 'Conference talk');
  const date = screen.getByLabelText('Activity date');
  fireEvent.change(date, { target: { value: '10000-01-01T12:00' } });
  expect(screen.getByRole('button', { name: 'Add activity' })).toBeDisabled();
  fireEvent.change(date, { target: { value: '' } });
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await waitFor(() =>
    expect(submitted).toMatchObject({
      member_id: 'mem-1',
      title: 'Conference talk',
    }),
  );
  await user.click(screen.getByRole('link', { name: 'Activity filters' }));
  expect(router.state.location.search.tab).toBe('activity');
  expect(await screen.findByRole('button', { name: 'Type' })).toBeVisible();
  await user.type(screen.getByLabelText('Since'), '2026-10-01');
  await waitFor(() =>
    expect(recorded.some((r) => r.path === '/v1/activity' && r.search.has('since'))).toBe(true),
  );
  await user.click(screen.getByRole('link', { name: 'Back to history' }));
  expect(await screen.findByRole('region', { name: 'Contribution history' })).toBeVisible();
});

it('includes the selected team member in the presence read', async () => {
  server.use(
    http.get('/v1/members/:id', () => HttpResponse.json({ ...MEMBER, team: true })),
    http.get('/v1/presence', ({ request }) =>
      HttpResponse.json({
        days:
          new URL(request.url).searchParams.get('includeTeam') === 'true'
            ? [{ day: new Date().toISOString().slice(0, 10), connectionId: 'c1' }]
            : [],
      }),
    ),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByRole('link', { name: /Seen .* today/ })).toBeVisible();
});

it.each(['contact', 'company'])(
  'reveals CRM-only %s addresses deliberately and clears them on Hide',
  async (objectType) => {
    const reads: boolean[] = [];
    server.use(
      http.get('/v1/members/:id', () =>
        HttpResponse.json({
          ...MEMBER,
          emails: [],
          emailsMasked: [],
          profile: {},
          provenance: [],
          customFields: [],
        }),
      ),
      http.get('/v1/crm', ({ request }) => {
        const revealed = new URL(request.url).searchParams.get('unmask') === 'emails';
        reads.push(revealed);
        return HttpResponse.json({
          records: [
            {
              id: 'crm-only',
              objectType,
              externalId: '9',
              fetchedAt: '2026-10-01T12:00:00Z',
              data: {
                properties: {
                  custom_email: revealed ? 'private@example.test' : 'p***@example.test',
                },
                propertySources: {},
                companyIds: [],
                missingProperties: [],
              },
            },
          ],
        });
      }),
    );
    const { user, queryClient, unmount } = mountAt('/members/mem-1');
    await user.click(await screen.findByText('Show HubSpot fields'));
    expect(await screen.findByText('p***@example.test')).toBeVisible();
    expect(reads).toEqual([false]);
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    expect(await screen.findByText('private@example.test')).toBeVisible();
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('private@example.test');
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    expect(await screen.findByText('p***@example.test')).toBeVisible();
    expect(screen.queryByText('private@example.test')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    expect(await screen.findByText('private@example.test')).toBeVisible();
    expect(reads.filter(Boolean)).toHaveLength(2);
    unmount();
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('private@example.test');
  },
);

it.each([
  [0, 0, 'Off'],
  [10, 0, 'Monthly cap reached'],
])('does not offer enrichment with cap %i and remaining %i', async (cap, remaining, label) => {
  server.use(
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({ providers: [{ provider: 'pdl', hasKey: true, cap, remaining }] }),
    ),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByText(label)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Enrich now' })).toBeNull();
  expect(
    within(screen.getByText(label).parentElement as HTMLElement).getByRole('link', {
      name: 'Manage',
    }),
  ).toHaveAttribute('href', '/settings?section=enrichment');
});

it('uses a provider with available budget even when the first provider is off', async () => {
  server.use(
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({
        providers: [
          { provider: 'pdl', hasKey: true, cap: 0, remaining: 0 },
          { provider: 'apollo', hasKey: true, cap: 10, remaining: 8 },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Enrich now' }));
  expect(screen.getByRole('dialog', { name: 'Enrich this member?' })).toHaveTextContent('apollo');
});

it.each([
  [
    'commit_email',
    'github',
    'commit email',
    'The commit-author address matches a verified profile address; the commit address itself need not be verified.',
  ],
  [
    'verified_email',
    'csv',
    'CSV email match',
    'The imported CSV address matches a verified address on the other account; the CSV address is not verified.',
  ],
  [
    'verified_email',
    'github',
    'verified email',
    'Linked automatically: both accounts share an address the source verified.',
  ],
  [
    'registration_email',
    'github',
    'registration email',
    'Repeated registrations on one connection share an address. This does not verify ownership of the address.',
  ],
])('labels %s with source %s from structured evidence', async (rule, source, label, tip) => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        identities: MEMBER.identities.map((i) => (i.identityId === 'id-b' ? { ...i, source } : i)),
      }),
    ),
    http.get('/v1/members/:id/explain', () =>
      HttpResponse.json({
        links: [
          {
            ...LINKS[0],
            a: 'id-a',
            b: 'id-b',
            method: `deterministic:${rule}`,
            createdBy: { type: 'system' },
            evidence: ['commit email p***@example.test on github equals verified email on slack'],
          },
        ],
      }),
    ),
  );
  mountAt('/members/mem-1');
  const text = await screen.findByText(label);
  keyboardFocus(text.closest('[tabindex]') as HTMLElement);
  expect(await screen.findByText(tip)).toBeVisible();
  expect(screen.getByRole('link', { name: /Learn more/ })).toHaveAttribute(
    'href',
    expect.stringContaining('members/matching'),
  );
});

it('shows posted dates in the expanded delivery log', async () => {
  server.use(
    http.get('/v1/routing-deliveries', () =>
      HttpResponse.json({
        deliveries: [1, 2].map((day) => ({
          id: `d${day}`,
          ruleName: 'Wins',
          destinationName: '#wins',
          status: 'sent',
          postedAt: new Date(2026, 9, day, 12, 30).toISOString(),
        })),
        total: 2,
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const summary = await screen.findByText('Delivery history');
  await user.click(summary);
  const log = summary.closest('details') as HTMLElement;
  await waitFor(() => expect(log.querySelectorAll('time')).toHaveLength(2));
  expect(within(log).getByText('1 Oct 2026, 12:30')).toHaveAttribute(
    'datetime',
    new Date(2026, 9, 1, 12, 30).toISOString(),
  );
  expect(within(log).getByText('2 Oct 2026, 12:30')).toBeVisible();
});

it('puts unsafe-link and no-link explanations in documented keyboard tooltips', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        identities: MEMBER.identities.slice(0, 1),
        identityCount: 1,
        urls: ['ftp://example.test/profile'],
        provenance: [],
        profile: {},
      }),
    ),
    http.get('/v1/members/:id/explain', () => HttpResponse.json({ links: [] })),
  );
  const { user } = mountAt('/members/mem-1');
  const url = await screen.findByText('ftp://example.test/profile');
  expect(screen.queryByText('Not a web address; shown without a link.')).toBeNull();
  keyboardFocus(url.closest('[tabindex]') as HTMLElement);
  expect(await screen.findByText('Not a web address; shown without a link.')).toBeVisible();
  expect(screen.getByRole('link', { name: /Learn more/ })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.getByRole('heading', { name: 'Identity' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Explain' }));
  const dialog = screen.getByRole('dialog', { name: 'Explain identity' });
  expect(within(dialog).queryByText(/Nothing is holding this member/)).toBeNull();
  keyboardFocus(within(dialog).getByText('No links').closest('[tabindex]') as HTMLElement);
  expect(
    await screen.findByText('One account has no identity links and no merge to undo.'),
  ).toBeVisible();
});

it('uses readable compact history verbs and a documented keyboard fallback', async () => {
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({
        events: ['thread_reply', 'post', 'unfamiliar_very_long_event'].map((type, n) => ({
          id: `${n}`,
          source: 'discourse',
          type,
          title: 'A topic',
          occurredAt: '2026-10-01T12:00:00Z',
        })),
        total: 3,
      }),
    ),
  );
  mountAt('/members/mem-1');
  const history = await screen.findByRole('region', { name: 'Contribution history' });
  expect(await within(history).findByText('Replied')).toBeVisible();
  expect(within(history).getByText('Posted topic')).toBeVisible();
  const fallback = within(history).getByText('Unfamiliar very long event');
  keyboardFocus(fallback.closest('[tabindex]') as HTMLElement);
  expect(
    await screen.findByRole('dialog', { name: 'Unfamiliar very long event' }),
  ).toHaveTextContent('Unfamiliar very long event');
});

it('keeps the member activity filter usable when a date exceeds four digits', async () => {
  mountAt('/members/mem-1?tab=activity');
  const since = await screen.findByLabelText('Since');
  fireEvent.change(since, { target: { value: '2026-09-01' } });
  fireEvent.change(since, { target: { value: '10000-09-01' } });
  expect(screen.getByLabelText('Since')).toHaveValue('2026-09-01');
});
