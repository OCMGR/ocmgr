import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, ITEMS, MEMBER, maskItem, recorded, reset, server, setAuth } from './server.js';

beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});
afterEach(() => vi.unstubAllGlobals());

function members() {
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [
          {
            ...MEMBER,
            memberId: 'phone-person',
            name: 'Phone Person',
            title: 'Engineer',
            organisation: { id: 'company', name: 'Example' },
            activityCount: 42,
          },
        ],
        total: 1,
        limit: 25,
        sort: 'most_active',
      }),
    ),
  );
}

it('keeps member metadata and the sorted figure in the same row and lends selection actions to the shell', async () => {
  members();
  const { user } = mountAt('/members');
  const name = await screen.findByRole('link', { name: /Phone Person/ });
  const row = name.closest('tr');
  if (!row) throw new Error('Missing member row');
  expect(within(row).getByText('Engineer · Example')).toBeInTheDocument();
  expect(row.querySelector('.daily-member-figure')).toHaveTextContent('42');
  await user.click(screen.getByRole('button', { name: 'Select' }));
  expect(row.closest('table')).toHaveClass('daily-member-selecting');
  await user.click(within(row).getByRole('checkbox', { name: 'Select Phone Person' }));
  const toolbar = await screen.findByRole('toolbar', { name: 'Bulk actions' });
  expect(toolbar.closest('.mobile-bottom-bar')).not.toBeNull();
  expect(within(toolbar).getByRole('button', { name: 'Notify' })).toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: 'Phone navigation' })).toBeNull();
  await user.click(within(toolbar).getByRole('button', { name: 'Tag' }));
  await user.type(screen.getByRole('textbox', { name: 'New tag' }), 'phone-tag');
  await user.click(await screen.findByRole('menuitem', { name: 'Create tag “phone-tag”' }));
  await waitFor(() =>
    expect(
      recorded.some(
        (request) => request.method === 'POST' && request.path === '/v1/tags/phone-tag/members',
      ),
    ).toBe(true),
  );
  await user.click(screen.getByRole('button', { name: 'Done' }));
  expect(await screen.findByRole('navigation', { name: 'Phone navigation' })).toBeInTheDocument();
});

it('keeps date sorting in the phone figure lane', async () => {
  members();
  mountAt('/members?sort=last_seen');
  const name = await screen.findByRole('link', { name: /Phone Person/ });
  expect(name.closest('tr')?.querySelector('.daily-member-figure')).not.toHaveTextContent('42');
});

it('keeps reply, Route, handled and Undo on the existing activity flow', async () => {
  const event = {
    id: 'phone-question',
    memberId: 'mem-1',
    identityId: 'i1',
    actor: 'ada',
    actorName: 'Ada',
    source: 'github',
    type: 'issue',
    ref: 'org/sdk',
    title: 'A long question about getting started with the SDK',
    url: 'https://github.com/org/sdk/issues/1',
    occurredAt: new Date(Date.now() - 3 * 86400000).toISOString(),
    needsReply: true,
    tags: [],
  };
  let handled = false;
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({ events: handled ? [] : [event], total: handled ? 0 : 1, limit: 25 }),
    ),
    http.post('/v1/activity/:id/tags', () => {
      handled = true;
      return HttpResponse.json({ tag: 'handled' });
    }),
    http.delete('/v1/activity/:id/tags/handled', () => {
      handled = false;
      return HttpResponse.json({ removed: true });
    }),
  );
  const { user } = mountAt('/activity?view=reply');
  const title = await screen.findByText(event.title);
  expect(title).toHaveClass('line-clamp-2', 'md:truncate');
  const row = title.closest('article');
  if (!row) throw new Error('Missing activity row');
  expect(within(row).getByText('GitHub · org/sdk')).toBeInTheDocument();
  expect(within(row).getByRole('link', { name: /Reply in GitHub/ })).toHaveAttribute(
    'href',
    event.url,
  );
  await user.click(within(row).getByRole('button', { name: 'Route…' }));
  const sheet = screen.getByRole('dialog');
  expect(sheet).toHaveClass('mobile-overlay-panel');
  expect(within(sheet).getByText('Send to a colleague')).toBeInTheDocument();
  expect(within(sheet).getByText(`Ada · ${event.title}`)).toBeInTheDocument();
  await user.keyboard('{Escape}');
  await user.click(within(row).getByRole('button', { name: 'Mark handled' }));
  expect(await screen.findByText('Marked handled')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByText(event.title)).toBeInTheDocument();
});

it('shows real presence cohorts and links the quiet visitors to the existing member filter', async () => {
  const filter = { all: [{ field: 'contact.visited_days_30d', op: 'gte', value: 3 }] };
  const cohort = { count: 8, filter, sample: [] };
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json({
        from: '2026-12-01',
        to: '2026-12-09',
        sources: [
          {
            connectionId: 's1',
            enabled: true,
            mode: 'push',
            host: 'forum.example.com',
            lastSuccessAt: new Date().toISOString(),
            lastError: null,
          },
        ],
        people: [],
        perDay: [],
        days: [],
      }),
    ),
  );
  server.use(
    http.get('/v1/presence/summary', () =>
      HttpResponse.json({
        from: '2026-12-01',
        to: '2026-12-09',
        people: 66,
        averageDay: 31,
        stickiness: 0.47,
        stickinessPrevious: 0.43,
        visitedWithoutContributing: 58,
        teamExcluded: 12,
        sources: [
          {
            connectionId: 's1',
            enabled: true,
            mode: 'push',
            host: 'forum.example.com',
            lastSuccessAt: new Date().toISOString(),
            lastError: null,
          },
        ],
        cohorts: { regulars: cohort, lurkers: cohort, notObservedLately: cohort },
      }),
    ),
  );
  mountAt('/activity?view=presence');
  expect(await screen.findByText('47%')).toBeInTheDocument();
  await screen.findByRole('region', { name: 'Lurkers' });
  const link = await screen.findByRole('link', { name: 'See who' });
  expect(link.getAttribute('href')).toContain('/members?filter=');
  expect(
    within(screen.getByRole('region', { name: 'Lurkers' })).getByText('Visit, never post'),
  ).toBeInTheDocument();
});

it('puts member actions in the hero and uses the existing note composer', async () => {
  const { user } = mountAt('/members/mem-1');
  const add = await screen.findByRole('button', { name: 'Add note' });
  expect(add.closest('.daily-member-hero')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Member actions' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: /Linked accounts/ })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Recent activity' })).toBeInTheDocument();
  await waitFor(() =>
    expect(document.querySelector('.daily-contribution > :first-child')).toHaveClass('font-mono'),
  );
  await user.click(add);
  expect(await screen.findByRole('textbox', { name: /note/i })).toBeInTheDocument();
  expect(screen.getByLabelText('Key facts')).toBeInTheDocument();
});

it('keeps review decisions in one phone bar and records the existing skip action', async () => {
  const { user } = mountAt('/review');
  const skip = await screen.findByRole('button', { name: 'Skip' });
  expect(skip.closest('.mobile-bottom-bar')).not.toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Phone navigation' })).toBeNull();
  expect(screen.getByRole('group', { name: 'Review confidence' })).toBeInTheDocument();
  const compare = screen.getByRole('button', { name: 'Compare all fields' });
  await user.click(compare);
  expect(compare).toHaveAttribute('aria-expanded', 'true');
  await user.click(skip);
  await waitFor(() =>
    expect(
      recorded.some(
        (r) =>
          r.method === 'POST' && r.path.startsWith('/v1/review/') && bodyOf(r).decision === 'skip',
      ),
    ).toBe(true),
  );
});

it('keeps review write actions disabled for viewers', async () => {
  setAuth({ role: 'viewer' });
  mountAt('/review');
  expect(await screen.findByRole('button', { name: 'Merge' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Not the same' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled();
});

it('opens the existing near-certain batch lane without a second queue or decision handler', async () => {
  const high = { ...ITEMS[0], id: 'phone-high', score: 0.99 };
  server.use(
    http.get('/v1/review', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const items = [...ITEMS, high].filter(
        (item) =>
          item.score >= Number(query.get('min_score') ?? 0) &&
          item.score < Number(query.get('max_score') ?? 2),
      );
      return HttpResponse.json({ items: items.map(maskItem), total: items.length });
    }),
  );
  const { user } = mountAt('/review');
  const certain = await screen.findByRole('button', { name: 'Near-certain 1' });
  await user.click(certain);
  await user.keyboard('j');
  expect(certain).toHaveAttribute('aria-pressed', 'true');
  const batch = await screen.findByRole('button', { name: /^1 near-certain pair(?!s)/ });
  expect(within(batch).getByText('1 near-certain pair')).toBeVisible();
  await user.click(batch);
  const sheet = screen.getByRole('dialog', { name: 'Near-certain pairs' });
  expect(within(sheet).getByRole('button', { name: 'Merge selected (0)' })).toBeDisabled();
  await user.click(
    within(sheet).getByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  expect(within(sheet).getByRole('button', { name: 'Merge selected (1)' })).toBeEnabled();
});
