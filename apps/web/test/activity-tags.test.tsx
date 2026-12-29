import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
  );
});

describe('activity labels and audiences', () => {
  it('round-trips activity and actor tags independently with segment scope', async () => {
    mountAt('/activity?segment=seg-1&actor_tag=champion&tag=feedback');
    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/activity')).toBe(true));
    const request = recorded.find((r) => r.path === '/v1/activity');
    expect(request?.search.get('segment')).toBe('seg-1');
    expect(request?.search.get('actor_tags')).toBe('champion');
    expect(request?.search.get('tags')).toBe('feedback');
  });

  it('the segment Activity tab sends the same scope and hands the trigger to routing', async () => {
    const { user, router } = mountAt('/segments?open=seg-1&tab=activity');
    await waitFor(() =>
      expect(
        recorded.some((r) => r.path === '/v1/activity' && r.search.get('segment') === 'seg-1'),
      ).toBe(true),
    );
    await user.click(screen.getByRole('button', { name: 'Send these to Slack…' }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ rule: 'new', segment: 'seg-1' }),
    );
  });

  it('keeps segment scope and the latest toggle when a pending title search applies', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=activity');
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.type(screen.getByRole('searchbox', { name: 'Title contains' }), 'Launch');
    await user.click(screen.getByRole('button', { name: 'Started by the member' }));
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        recorded.some(
          ({ path, search }) =>
            path === '/v1/activity' &&
            search.get('include')?.includes('actor') &&
            search.get('segment') === 'seg-1' &&
            search.get('initiated_by_member') === 'true' &&
            search.get('title') === 'Launch',
        ),
      ).toBe(true),
    );
  });

  it('names the segment on its chip rather than showing its id', async () => {
    mountAt('/activity?segment=seg-1');
    expect(await screen.findByRole('button', { name: /Champions/ })).toBeVisible();
    expect(screen.queryByText('seg-1')).toBeNull();
  });

  // Neither presence nor milestone queries can be scoped to one segment.
  it('only offers views that support a segment on its Activity tab', async () => {
    setAuth({ workflows: true });
    server.use(
      http.get('/v1/activity/tone-summary', () => new HttpResponse(null, { status: 503 })),
    );
    mountAt('/segments?open=seg-1&tab=activity');
    expect(await screen.findByRole('button', { name: 'Busiest threads' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Presence' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Milestones & events' })).toBeNull();
  });

  it('anchors row tags right and bulk tags left, tagging each selected event', async () => {
    const writes: unknown[] = [];
    server.use(
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: ['one', 'two'].map((id) => ({
            id,
            ref: id,
            memberId: 'm1',
            identityId: 'i1',
            actor: 'github:ada',
            source: 'github',
            type: 'issue',
            occurredAt: '2026-09-24T00:00:00Z',
            tags: [],
          })),
          limit: 25,
        }),
      ),
      http.post('/v1/activity/:id/tags', async ({ params, request }) => {
        writes.push({ id: params.id, body: await request.json() });
        return HttpResponse.json({
          eventId: params.id,
          tagId: 'tag',
          name: 'feedback',
          changed: true,
        });
      }),
    );
    const { user } = mountAt('/activity');
    const first = await screen.findByRole('checkbox', { name: 'Select activity one' });
    const row = first.closest('article');
    expect(row).not.toBeNull();
    await user.click(within(row as HTMLElement).getByRole('button', { name: 'Tag' }));
    expect(screen.getByRole('menu')).toHaveClass('fixed');
    expect(screen.getByRole('menu')).not.toHaveClass('left-0');
    await user.keyboard('{Escape}');
    await user.click(first);
    await user.click(screen.getByRole('checkbox', { name: 'Select activity two' }));
    await user.click(
      within(screen.getByRole('region', { name: 'Bulk actions' })).getByRole('button', {
        name: 'Tag',
      }),
    );
    expect(screen.getByRole('menu')).toHaveClass('fixed');
    await user.type(screen.getByRole('combobox', { name: 'Activity tag name' }), 'feedback');
    await user.click(screen.getByRole('button', { name: 'Apply tag' }));
    await waitFor(() =>
      expect(writes).toEqual([
        { id: 'one', body: { tag: 'feedback' } },
        { id: 'two', body: { tag: 'feedback' } },
      ]),
    );
  });

  it('a selection belongs to the filter it was made under', async () => {
    server.use(
      http.get('/v1/activity', ({ request }) => {
        const source = new URL(request.url).searchParams.get('source');
        return HttpResponse.json({
          events: (source === 'slack' ? ['three'] : ['one', 'two']).map((id) => ({
            id,
            ref: id,
            memberId: 'm1',
            identityId: 'i1',
            actor: 'github:ada',
            source: source ?? 'github',
            type: 'issue',
            occurredAt: '2026-09-24T00:00:00Z',
            tags: [],
          })),
          limit: 25,
        });
      }),
    );
    const { user, router } = mountAt('/activity');
    await user.click(await screen.findByRole('checkbox', { name: 'Select activity one' }));
    expect(screen.getByRole('region', { name: 'Bulk actions' })).toHaveTextContent('1 selected');
    // A different filter is a different list: a tick that survived into it
    // would tag a thread nobody can see any more.
    await router.navigate({ to: '/activity', search: { source: 'slack' } });
    await screen.findByRole('checkbox', { name: 'Select activity three' });
    expect(screen.queryByRole('region', { name: 'Bulk actions' })).toBeNull();
  });
});

describe('the Activity tag menus', () => {
  it('offer every tag, not the first page of 200', async () => {
    const tag = (name: string) => ({
      id: `tag-${name}`,
      name,
      entityTypes: ['contact'],
      memberCount: 1,
      createdAt: '2026-09-16T12:00:00.000Z',
    });
    server.use(
      http.get('/v1/tags', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        return cursor === null
          ? HttpResponse.json({ tags: [tag('alpha')], limit: 200, nextCursor: 'page-2' })
          : HttpResponse.json({ tags: [tag('zulu')], limit: 200 });
      }),
    );
    const { user } = mountAt('/activity');
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('button', { name: 'Activity tag' }));
    expect(await screen.findByRole('menuitem', { name: 'zulu' })).toBeVisible();
  });
});

describe('the Activity day filter', () => {
  it('drops a date that is not on the calendar instead of failing to render', async () => {
    // A date's shape alone does not make it valid: `2026-13-40` throws in
    // `toISOString()`, while `2026-02-30` normalises to 2 March.
    for (const since of ['2026-13-40', '2026-02-30']) {
      reset();
      const { unmount } = mountAt(`/activity?since=${since}`);
      await waitFor(() => expect(recorded.some((r) => r.path === '/v1/activity')).toBe(true));
      expect(recorded.find((r) => r.path === '/v1/activity')?.search.has('since')).toBe(false);
      expect(screen.queryByLabelText('Since')).toBeNull();
      unmount();
    }
  });

  it('drops a value its validator refused, and keeps typed numeric text as text', async () => {
    // TanStack lays validated search over the raw query string. Numeric-looking
    // title text must remain text so the title box can call `.trim()` and the
    // feed can search for what somebody typed.
    const { router, user } = mountAt('/activity?title=404&tone=bogus');
    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/activity')).toBe(true));
    const sent = recorded.find((r) => r.path === '/v1/activity')?.search;
    expect(sent?.get('title')).toBe('404');
    expect(sent?.has('tone')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Filter · 1' }));
    expect(screen.getByRole('searchbox', { name: 'Title contains' })).toHaveValue('404');
    expect(router.state.location.search).not.toHaveProperty('tone', 'bogus');
  });

  it('still reads a real day from its local midnight', async () => {
    mountAt('/activity?since=2024-02-29');
    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/activity')).toBe(true));
    expect(recorded.find((r) => r.path === '/v1/activity')?.search.get('since')).toBe(
      new Date(2024, 1, 29).toISOString(),
    );
  });
});
