import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_KEY } from '../src/api/session-cache.js';
import { decodeFilter } from '../src/lib/filter-url.js';
import { chipsToFilter } from '../src/lib/member-filter.js';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, MEMBER, recorded, reset, server, setAuth, WORKSPACES } from './server.js';

beforeEach(reset);
const tableRequests = () =>
  recorded.filter((r) => r.path === '/v1/members' && r.search.has('include'));
const posts = (path: string) => recorded.filter((r) => r.method === 'POST' && r.path === path);
it('uses the visible member search for export and segment preview before the debounce', async () => {
  const { user } = mountAt('/members?source=github&q=Old');
  const save = await screen.findByRole('button', { name: 'Save as segment' });
  const input = screen.getByRole('searchbox', { name: 'Search members' });
  const link = screen.getByRole('link', { name: 'Export' }) as HTMLAnchorElement;
  fireEvent.change(input, { target: { value: '' } });
  expect(new URL(link.href).searchParams.has('query')).toBe(false);
  fireEvent.change(input, { target: { value: '  María  ' } });
  expect(new URL(link.href).searchParams.get('query')).toBe('María');
  await user.click(save);
  await waitFor(() => expect(posts('/v1/segments/preview')).toHaveLength(1));
  expect(bodyOf(posts('/v1/segments/preview')[0]).filter).toMatchObject({
    all: expect.arrayContaining([{ field: 'contact.search', op: 'contains', value: 'María' }]),
  });
});

function people(count = 2) {
  server.use(
    http.get('/v1/members', ({ request }) => {
      const search = new URL(request.url).searchParams;
      recorded.push({ method: 'GET', path: '/v1/members', search });
      return HttpResponse.json({
        members: Array.from({ length: count }, (_, index) => ({
          ...MEMBER,
          memberId: `mem-${index + 1}`,
          name: `Person ${index + 1}`,
          segments: ['Champions'],
          activityCount: 12,
        })),
        total: count,
        limit: 25,
        sort: 'most_active',
      });
    }),
  );
}
function slack() {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { id: 'slack-api', kind: 'slack', connector: 'slack', name: 'Slack', status: 'ready' },
        ],
      }),
    ),
  );
}
async function selectAll() {
  await screen.findByText('Person 1');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
  return screen.findByRole('toolbar', { name: 'Bulk actions' });
}

describe('Members redesign views and scope', () => {
  it('lets the source filter reach a connection beyond the first thirty choices', async () => {
    const connections = Array.from({ length: 40 }, (_, i) => ({
      id: `connection-${i}`,
      kind: 'github',
      name: `GitHub project ${i}`,
      identityCount: 1,
    }));
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections })));
    const { user, router } = mountAt('/members');
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Source' }));
    await user.click(screen.getByRole('button', { name: 'Source' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Show more sources' }));
    await user.click(screen.getByRole('menuitem', { name: /GitHub project 39/ }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ connection: 'connection-39' }),
    );
    expect(screen.getByRole('radio', { name: /^All/ })).toHaveAttribute('aria-checked', 'false');
    await user.click(screen.getByRole('radio', { name: /^All/ }));
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('connection'));
    expect(screen.getByRole('radio', { name: /^All/ })).toHaveAttribute('aria-checked', 'true');
  });

  it.each(['true', 'only'])(
    'offers staff-only organizations in the %s team scope',
    async (team) => {
      server.use(
        http.get('/v1/organisations', ({ request }) =>
          HttpResponse.json({
            organisations:
              new URL(request.url).searchParams.get('team') === 'true'
                ? [
                    {
                      id: 'staff-company',
                      key: 'domain:staff.test',
                      name: 'Staff company',
                      members: 1,
                    },
                  ]
                : [],
          }),
        ),
      );
      const { user, router } = mountAt(`/members?team=${team}`);
      await user.click(await screen.findByRole('button', { name: 'Filter' }));
      await user.click(screen.getByRole('menuitem', { name: 'Organization' }));
      await user.click(screen.getByRole('button', { name: 'Organization' }));
      await user.click(await screen.findByRole('menuitem', { name: /Staff company/ }));
      await waitFor(() =>
        expect(router.state.location.search.organisation).toBe('domain:staff.test'),
      );
    },
  );

  it.each(['true', 'only'])('omits community source counts in team scope %s', async (team) => {
    const { user } = mountAt(`/members?team=${team}`);
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Source' }));
    await user.click(screen.getByRole('button', { name: 'Source' }));
    expect(await screen.findByRole('menuitem', { name: 'GitHub' })).toBeVisible();
  });

  it('lets a tag search reach the exact name after a page of substring matches', async () => {
    server.use(
      http.get('/v1/tags', ({ request }) => {
        const query = new URL(request.url).searchParams;
        if (query.get('query') !== 'speaker') return HttpResponse.json({ tags: [] });
        const tags = query.get('cursor')
          ? [{ id: 'exact', name: 'Speaker', memberCount: 1 }]
          : Array.from({ length: 30 }, (_, i) => ({
              id: String(i),
              name: `Alumni ${i} Speaker`,
              memberCount: 1,
            }));
        return HttpResponse.json({ tags, ...(query.get('cursor') ? {} : { nextCursor: 'more' }) });
      }),
    );
    const { user, router } = mountAt('/members');
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Tag' }));
    await user.click(screen.getByRole('button', { name: 'Tag' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find tag' }), {
      target: { value: 'speaker' },
    });
    await user.click(await screen.findByRole('menuitem', { name: 'Show more tags' }));
    await user.click(
      await within(screen.getByRole('menu')).findByRole('menuitem', { name: 'Speaker' }),
    );
    await waitFor(() => expect(router.state.location.search).toMatchObject({ tag: 'Speaker' }));
  });

  it('recognises a mixed-case Champion tag on a later page and selects its view', async () => {
    server.use(
      http.get('/v1/tags', ({ request }) => {
        const query = new URL(request.url).searchParams;
        if (query.get('query') !== 'champion') return HttpResponse.json({ tags: [] });
        return HttpResponse.json(
          query.get('cursor') === 'more'
            ? { tags: [{ id: 'winner', name: 'Champion' }] }
            : { tags: [{ id: 'former', name: 'Alumni Champion' }], nextCursor: 'more' },
        );
      }),
    );
    mountAt('/members?tag=Champion');
    expect(await screen.findByRole('radio', { name: /Champions/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('counts each view independently, applies its exact filter, and preserves query and scope', async () => {
    const { user, router } = mountAt('/members?team=only&q=priya&source=github');
    await screen.findByText('Priya Raghunathan');
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.path === '/v1/members' && r.search.get('limit') === '1'),
      ).toHaveLength(5),
    );
    expect(tableRequests().at(-1)?.search.get('team')).toBe('true');
    const counts = recorded.filter(
      (r) => r.path === '/v1/members' && r.search.get('limit') === '1',
    );
    expect(
      counts.every(
        (r) => r.search.get('team') === 'true' && !r.search.has('query') && !r.search.has('source'),
      ),
    ).toBe(true);
    await user.click(screen.getByRole('radio', { name: /Newcomers/ }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ q: 'priya', team: 'only' }),
    );
    expect(router.state.location.search).not.toHaveProperty('source');
    expect(decodeFilter(tableRequests().at(-1)?.search.get('filter') ?? undefined)).toEqual({
      all: [{ field: 'contact.first_seen', op: 'within_last', value: { days: 30 } }],
    });
    expect(screen.getByRole('radio', { name: /Newcomers/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Save as segment' })).toBeVisible();
  });

  it('labels the workspace account total separately from a single staff member', async () => {
    people(1);
    mountAt('/members?team=only');
    const summary = await screen.findByTestId('page-summary');
    expect(summary).toHaveTextContent('1 person · team only');
    expect(summary).toHaveTextContent('linked accounts in workspace');
    expect(await screen.findByText('1 person')).toBeVisible();
  });

  it('supports all three scopes and keeps the whole-community header independent of filtered totals', async () => {
    // The workspace stats include 18,415 active members, 18,402 in the
    // community. Of the other 13, only 11 are staff; two are classified bots.
    server.use(
      http.get('/v1/members', ({ request }) => {
        const search = new URL(request.url).searchParams;
        recorded.push({ method: 'GET', path: '/v1/members', search });
        const total =
          search.get('team') === 'true' ? 11 : search.get('team') === 'all' ? 18_415 : 18_402;
        return HttpResponse.json({ members: [MEMBER], total, limit: 25, sort: 'most_active' });
      }),
    );
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    const summary = await screen.findByTestId('page-summary');
    expect(summary).toHaveTextContent('18,402 people');
    expect(summary).toHaveTextContent('community only, excludes 11 team');
    await user.click(screen.getByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('team')).toBe('all'));
    await waitFor(() => {
      const counts = recorded.filter(
        (r) =>
          r.path === '/v1/members' &&
          r.search.get('limit') === '1' &&
          r.search.get('team') === 'all',
      );
      expect(counts).toHaveLength(5);
    });
    expect(screen.getByTestId('page-summary')).toHaveTextContent('18,415 people');
    expect(screen.getByTestId('page-summary')).toHaveTextContent('includes 11 team');
    await user.click(screen.getByRole('button', { name: 'Everyone' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Team only' }));
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('team')).toBe('true'));
    await waitFor(() => expect(screen.getByTestId('page-summary')).toHaveTextContent('11 people'));
    expect(screen.getByRole('radio', { name: /^All/ })).toHaveTextContent('11');
    expect(chipsToFilter({ team: 'only' }, undefined)).toEqual({
      field: 'contact.is_team',
      op: 'is',
      value: true,
    });
  });

  it('selects exact views and provides keyboard navigation and hover/focus tooltips', async () => {
    const { user, router } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    const all = screen.getByRole('radio', { name: /^All/ });
    const activeTrigger = screen.getByRole('radio', { name: /Active 90d/ });
    const matches = activeTrigger.matches.bind(activeTrigger);
    vi.spyOn(activeTrigger, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    act(() => all.focus());
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(router.state.location.search).toMatchObject({ active: 90 }));
    const active = screen.getByRole('radio', { name: /Active 90d/ });
    expect(active).toHaveFocus();
    expect(active).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByRole('dialog')).toHaveTextContent('People seen on any source');
    await user.keyboard('{Escape}');
    await user.hover(screen.getByRole('radio', { name: /Gone quiet/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Active in the past year');
    expect(within(screen.getByRole('dialog')).getByRole('link')).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/members#use-a-saved-view',
    );
    await user.click(screen.getByRole('radio', { name: /Gone quiet/ }));
    await waitFor(() =>
      expect(decodeFilter(tableRequests().at(-1)?.search.get('filter') ?? undefined)).toEqual({
        all: [
          { field: 'activity.last_at', op: 'not_within_last', value: { days: 90 } },
          { field: 'activity.last_at', op: 'within_last', value: { days: 365 } },
        ],
      }),
    );
  });

  it('hides Champions without its tag and opens a saved segment', async () => {
    server.use(http.get('/v1/tags', () => HttpResponse.json({ tags: [] })));
    const { user, router } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    expect(screen.queryByRole('radio', { name: /Champions/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Saved segments' }));
    await user.click(screen.getByRole('menuitemradio', { name: /^Champions/ }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ segment: 'seg-1' }));
    expect(tableRequests().at(-1)?.search.get('segment')).toBe('seg-1');
  });
});

describe('Members redesign table', () => {
  it('uses Labels, distinct sources, no email fields, and an indeterminate page checkbox', async () => {
    people();
    const { user, router } = mountAt('/members');
    await screen.findByText('Person 1');
    expect(screen.getByRole('columnheader', { name: 'Labels' })).toBeVisible();
    expect(tableRequests().at(-1)?.search.get('include')).toContain('tags,segments');
    expect(tableRequests().at(-1)?.search.get('include')).not.toContain('email');
    expect(within(screen.getByRole('table')).queryByText(/@/)).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: 'Select Person 1' }));
    expect(
      screen.getByRole('checkbox', { name: 'Select everyone on this page' }),
    ).toBePartiallyChecked();
    await user.click(
      within(screen.getByRole('table')).getAllByRole('link', {
        name: 'champion',
      })[0] as HTMLElement,
    );
    await waitFor(() => expect(router.state.location.search).toMatchObject({ tag: 'champion' }));
    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull();
  });

  it('opens the first open duplicate, or the accounts tab when it was already decided', async () => {
    const { user, router } = mountAt('/members');
    await user.click(await screen.findByRole('button', { name: '1 possible duplicate' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ item: 'rev-1' }));
    const review = recorded.find((r) => r.path === '/v1/members/mem-1/review');
    expect(review?.search.get('status')).toBe('open');
    expect(review?.search.get('limit')).toBe('1');
    server.use(
      http.get('/v1/members/:id/review', () => HttpResponse.json({ items: [], total: 0 })),
    );
    await router.navigate({ to: '/members' });
    await user.click(await screen.findByRole('button', { name: '1 possible duplicate' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/members/mem-1'));
    expect(router.state.location.search).toMatchObject({ tab: 'accounts' });
  });

  it('shows eight skeleton rows without losing the header and controls', async () => {
    server.use(http.get('/v1/members', () => new Promise(() => {})));
    mountAt('/members');
    expect(await screen.findAllByTestId('member-skeleton')).toHaveLength(8);
    expect(screen.getByRole('searchbox', { name: 'Search members' })).toBeEnabled();
    expect(screen.queryByTestId('page-summary')).toBeNull();
    expect(screen.getByRole('radio', { name: /^All–/ })).toBeVisible();
  });

  it('offers source connection and import in an unfiltered empty workspace', async () => {
    people(0);
    mountAt('/members');
    expect(
      await screen.findByText('No members yet. Connect a source or import a CSV.'),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Connect a source' })).toHaveAttribute(
      'href',
      '/sources/connect',
    );
    expect(screen.getByRole('link', { name: 'Import CSV' })).toHaveAttribute('href', '/import');
  });

  it.each([
    ['DATABASE', "The database isn't answering", 'Retry'],
    ['USAGE', "This filter can't be read", 'Edit filter'],
    ['FORBIDDEN', "You don't have access to this workspace's members", null],
    ['INTERNAL', 'Something went wrong in Datum', 'Retry'],
  ])('renders %s errors in the table', async (code, copy, action) => {
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({ error: { code, message: 'Failed to read members' } }, { status: 400 }),
      ),
    );
    const { user } = mountAt('/members');
    expect(await screen.findByRole('alert')).toHaveTextContent(copy as string);
    if (action) await user.click(screen.getByRole('button', { name: action }));
    if (action === 'Edit filter')
      expect(await screen.findByRole('region', { name: 'Filter builder' })).toBeVisible();
  });
});

describe('Members redesign bulk actions', () => {
  it('tags, creates tags, adds to segments, exports and clears using the existing APIs', async () => {
    people();
    const { user } = mountAt('/members');
    let bar = await selectAll();
    const href = within(bar).getByRole('link', { name: 'Export' }).getAttribute('href') ?? '';
    expect(new URL(href, 'http://test').searchParams.get('member_ids')).toBe('mem-1,mem-2');
    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'champion' }));
    await waitFor(() => expect(posts('/v1/tags/champion/members')).toHaveLength(1));
    expect(bodyOf(posts('/v1/tags/champion/members')[0])).toEqual({
      member_ids: ['mem-1', 'mem-2'],
    });
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull());
    bar = await selectAll();
    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    await user.type(screen.getByRole('textbox', { name: 'New tag' }), 'new-label');
    await user.click(screen.getByRole('menuitem', { name: 'Create tag “new-label”' }));
    await waitFor(() => expect(posts('/v1/tags/new-label/members')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull());
    bar = await selectAll();
    await user.click(within(bar).getByRole('button', { name: 'Add to segment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Champions' }));
    await waitFor(() => expect(posts('/v1/segments/seg-1/members')).toHaveLength(1));
    expect(bodyOf(posts('/v1/segments/seg-1/members')[0])).toEqual({
      member_ids: ['mem-1', 'mem-2'],
    });
    expect(
      await screen.findByText('Added 1 person to “Champions”. 1 already in it.'),
    ).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull());
    bar = await selectAll();
    act(() => within(bar).getByRole('button', { name: 'Clear' }).focus());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull();
  });

  it('starts a fresh tag operation after replacing the selected people', async () => {
    people(3);
    const { user } = mountAt('/members');
    const first = await screen.findByRole('checkbox', { name: 'Select Person 1' });
    await user.click(first);
    const bar = within(await screen.findByRole('toolbar', { name: 'Bulk actions' }));
    await user.click(bar.getByRole('button', { name: 'Tag' }));
    await user.click(screen.getByLabelText('Take the tag off instead'));
    await user.type(screen.getByLabelText('Tag to take off'), 'champion');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('checkbox', { name: 'Select Person 2' }));
    await user.click(first);
    await user.click(bar.getByRole('button', { name: 'Tag' }));
    expect(screen.getByLabelText('Take the tag off instead')).not.toBeChecked();
    expect(screen.getByLabelText('New tag')).toHaveValue('');
  });

  it('requires a new messaging choice after removal and locks it during a bulk send', async () => {
    people();
    const choices = ['North', 'South'].map((name) => ({
      id: name,
      kind: 'slack',
      connector: 'slack',
      status: 'ready',
      name,
    }));
    let connections = choices;
    const held = deferredResponse();
    const sent: string[] = [];
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections })),
      http.post('/v1/members/:id/send-card', async ({ request, params }) => {
        sent.push(((await request.json()) as { connection_id: string }).connection_id);
        await held.promise;
        return HttpResponse.json({ memberId: params.id, channelId: 'D123', sent: true });
      }),
    );
    const { user, queryClient } = mountAt('/members');
    const bar = await selectAll();
    await user.click(within(bar).getByRole('button', { name: 'Notify me' }));
    const picker = () => screen.getByLabelText('Messaging connection');
    await user.selectOptions(picker(), 'South');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(within(bar).getByRole('button', { name: 'Notify me' }));
    expect(picker()).toHaveValue('South');
    const refresh = async (next: typeof choices) => {
      connections = next;
      await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
    };
    await refresh([]);
    expect(await screen.findByText('Connect Slack or Teams to send cards.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send cards' })).toBeDisabled();
    await refresh(choices.slice(0, 1));
    expect(await screen.findByLabelText('Messaging connection')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Send cards' })).toBeDisabled();
    await user.selectOptions(picker(), 'North');
    await refresh(choices);
    expect(await screen.findByLabelText('Messaging connection')).toHaveValue('North');
    try {
      await user.click(screen.getByRole('button', { name: 'Send cards' }));
      await waitFor(() => expect(sent).toEqual(['North']));
      expect(picker()).toBeDisabled();
    } finally {
      held.resolve();
    }
    await waitFor(() => expect(sent).toEqual(['North', 'North']));
  });

  it.each(['Slack', 'Teams'])(
    'confirms before sending %s user_email cards and retains only skipped members',
    async (service) => {
      people();
      const connection = service === 'Teams' ? 'teams-api' : 'slack-api';
      if (service === 'Slack') slack();
      else
        server.use(
          http.get('/v1/connections', () =>
            HttpResponse.json({
              connections: [
                {
                  id: connection,
                  kind: 'generic',
                  connector: 'teams',
                  name: 'Engineering',
                  status: 'ready',
                },
              ],
            }),
          ),
        );
      server.use(
        http.post('/v1/members/:id/send-card', async ({ request, params }) => {
          recorded.push({
            method: 'POST',
            path: new URL(request.url).pathname,
            search: new URLSearchParams(),
            body: await request.json(),
          });
          return HttpResponse.json({
            memberId: params.id,
            channelId: 'D123',
            sent: params.id === 'mem-1',
            ...(params.id === 'mem-2' ? { reason: 'One card per person per minute' } : {}),
          });
        }),
      );
      const { user } = mountAt('/members');
      const bar = await selectAll();
      expect(bar.closest('.mobile-bottom-bar')).toBeNull();
      await user.click(within(bar).getByRole('button', { name: 'Notify me' }));
      expect(recorded.filter((r) => r.path.endsWith('/send-card'))).toHaveLength(0);
      const dialog = screen.getByRole('dialog', {
        name: `Send 2 member cards to your ${service} DMs?`,
      });
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(recorded.filter((r) => r.path.endsWith('/send-card'))).toHaveLength(0);
      await user.click(within(bar).getByRole('button', { name: 'Notify me' }));
      await user.click(screen.getByRole('button', { name: 'Send cards' }));
      expect(
        await screen.findByText('Sent 1 of 2 — 1 skipped: One card per person per minute'),
      ).toBeVisible();
      expect(bodyOf(posts('/v1/members/mem-1/send-card')[0])).toEqual({
        connection_id: connection,
        user_email: 'ada@lattice.com',
      });
      expect(screen.getByRole('checkbox', { name: 'Select Person 1' })).not.toBeChecked();
      expect(screen.getByRole('checkbox', { name: 'Select Person 2' })).toBeChecked();
    },
  );

  it.each(['member', 'export-only', 'over-cap'] as const)(
    'explains Notify me disabled for %s on keyboard focus',
    async (mode) => {
      people(mode === 'over-cap' ? 26 : 2);
      if (mode === 'member') {
        setAuth({ role: 'member' });
        slack();
      } else if (mode === 'export-only')
        server.use(
          http.get('/v1/connections', () =>
            HttpResponse.json({
              connections: [{ id: 'export', kind: 'slack', connector: 'slack-export' }],
            }),
          ),
        );
      else slack();
      mountAt('/members');
      const bar = await selectAll();
      const button = within(bar).getByRole('button', { name: 'Notify me' });
      expect(button).toBeDisabled();
      const trigger = button.closest('[tabindex="0"]') as HTMLElement;
      const matches = trigger.matches.bind(trigger);
      vi.spyOn(trigger, 'matches').mockImplementation(
        (selector) => selector === ':focus-visible' || matches(selector),
      );
      act(() => trigger.focus());
      expect(await screen.findByRole('dialog')).toHaveTextContent(
        mode === 'member'
          ? 'Only a workspace owner'
          : mode === 'export-only'
            ? 'Connect Slack'
            : 'Select 25 or fewer',
      );
    },
  );

  it('keeps selection and reports a failed tag action', async () => {
    people();
    server.use(
      http.post('/v1/tags/:id/members', () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Tag could not be applied' } },
          { status: 409 },
        ),
      ),
    );
    const { user } = mountAt('/members');
    const bar = await selectAll();
    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    await user.click(screen.getByRole('menuitem', { name: 'champion' }));
    expect(await screen.findByText('Tag could not be applied')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Select Person 1' })).toBeChecked();
    expect(within(bar).getByRole('button', { name: 'Tag' })).toBeEnabled();
  });
});

describe('Members download and incremental states', () => {
  it.each(['navigation', 'workspace switch'])(
    'finishes a requested member download only within its original session after %s',
    async (boundary) => {
      setAuth({ workspaces: WORKSPACES });
      const held = deferredResponse();
      server.use(
        http.get('/v1/export', async () => {
          await held.promise;
          return new HttpResponse('name\nExample member\n', {
            headers: { 'content-type': 'text/csv' },
          });
        }),
      );
      const create = vi.fn(() => 'blob:members');
      vi.stubGlobal(
        'URL',
        class extends URL {
          static override createObjectURL = create;
          static override revokeObjectURL = vi.fn();
        },
      );
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      try {
        const { user, router, queryClient, reload } = mountAt('/members');
        await screen.findByText('Priya Raghunathan');
        await user.click(screen.getByRole('link', { name: 'Export' }));
        const [exporting] = queryClient.getMutationCache().getAll();
        expect(exporting?.state.status).toBe('pending');
        if (boundary === 'workspace switch') {
          setAuth({ activeWorkspaceId: 'ws-2' });
          await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
          expect(reload).toHaveBeenCalledOnce();
        } else {
          await act(() => router.navigate({ to: '/tags' }));
        }
        held.resolve();
        await waitFor(() => expect(exporting?.state.status).toBe('success'));
        expect(click).toHaveBeenCalledTimes(boundary === 'navigation' ? 1 : 0);
        expect(create).toHaveBeenCalledTimes(boundary === 'navigation' ? 1 : 0);
      } finally {
        held.resolve();
        vi.unstubAllGlobals();
      }
    },
  );

  it('downloads the filtered CSV and reports a refusal without leaving Members', async () => {
    let refused = false;
    server.use(
      http.get('/v1/export', ({ request }) => {
        recorded.push({
          method: 'GET',
          path: '/v1/export',
          search: new URL(request.url).searchParams,
        });
        return refused
          ? HttpResponse.json(
              { error: { code: 'FORBIDDEN', message: 'This export needs write access.' } },
              { status: 403 },
            )
          : new HttpResponse('name\nAda\n', { headers: { 'content-type': 'text/csv' } });
      }),
    );
    const create = vi.fn(() => 'blob:members');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
        static override revokeObjectURL = vi.fn();
      },
    );
    try {
      const { user, router } = mountAt('/members?source=github');
      await screen.findByText('Priya Raghunathan');
      await user.click(screen.getByRole('link', { name: 'Export' }));
      await waitFor(() => expect(create).toHaveBeenCalledOnce());
      expect(recorded.find((r) => r.path === '/v1/export')?.search.get('source')).toBe('github');
      expect(recorded.find((r) => r.path === '/v1/export')?.search.get('team')).toBe('false');
      refused = true;
      await user.click(screen.getByRole('link', { name: 'Export' }));
      expect(await screen.findByText('This export needs write access.')).toBeVisible();
      expect(router.state.location.pathname).toBe('/members');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps loaded rows on a pagination error and retries the same cursor', async () => {
    let failed = true;
    server.use(
      http.get('/v1/members', ({ request }) => {
        const search = new URL(request.url).searchParams;
        recorded.push({ method: 'GET', path: '/v1/members', search });
        if (search.has('cursor') && failed)
          return HttpResponse.json(
            { error: { code: 'DATABASE', message: 'Unavailable' } },
            { status: 503 },
          );
        return HttpResponse.json({
          members: [
            {
              ...MEMBER,
              ...(search.has('cursor') ? { memberId: 'mem-2', name: 'Another person' } : {}),
            },
          ],
          total: 2,
          limit: 25,
          sort: 'most_active',
          ...(search.has('cursor') ? {} : { nextCursor: 'next-page' }),
        });
      }),
    );
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText('Priya Raghunathan')).toBeVisible();
    failed = false;
    await user.click(retry);
    expect(await screen.findByText('Another person')).toBeVisible();
    expect(tableRequests().at(-1)?.search.get('cursor')).toBe('next-page');
  });

  it('keeps failed counts unknown and offers a new segment when there are none', async () => {
    server.use(
      http.get('/v1/members', ({ request }) =>
        new URL(request.url).searchParams.get('limit') === '1'
          ? HttpResponse.json(
              { error: { code: 'DATABASE', message: 'Count failed' } },
              { status: 503 },
            )
          : HttpResponse.json({ members: [MEMBER], total: 1, limit: 25 }),
      ),
      http.get('/v1/segments', () => HttpResponse.json({ segments: [], total: 0, limit: 100 })),
    );
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.hover(screen.getByRole('radio', { name: /^All/ }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Count unavailable');
    expect(screen.queryByTestId('page-summary')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Saved segments' }));
    expect(screen.getByText('No saved segments yet.')).toBeVisible();
    await user.keyboard('{ArrowDown}{End}');
    expect(screen.getByRole('menuitem', { name: 'New segment' })).toHaveFocus();
    expect(screen.getByRole('menuitem', { name: 'New segment' })).toHaveAttribute(
      'href',
      '/segments?open=new',
    );
  });
});

describe('capped member view totals', () => {
  it('shows hourly estimates on headers and view chips', async () => {
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({
          members: [MEMBER],
          total: 10000,
          totalCapped: true,
          estimatedTotal: 553214,
          estimatedAt: new Date(2026, 11, 11, 20).toISOString(),
          limit: 25,
          sort: 'last_seen',
        }),
      ),
    );
    mountAt('/members');
    expect((await screen.findAllByText(/About 553,214 · as of 20:00/)).length).toBeGreaterThan(0);
    // The header puts the time after "people", not inside the number.
    expect(
      (
        await screen.findAllByText(
          (_, node) =>
            node?.tagName === 'SPAN' &&
            /^About 553,214 people · as of 20:00 · /.test(node.textContent ?? ''),
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(
      await screen.findByRole('radio', { name: /All\s*About 553,214 · as of 20:00/ }),
    ).toBeInTheDocument();
    // Inside a sentence the number carries no time: "1 of about 553,214 loaded".
    expect(screen.getByText('1 of about 553,214 loaded')).toBeInTheDocument();
    expect(screen.getByText('About 553,214 people')).toBeInTheDocument();
  });
  it('shows a plus when a capped filtered total has no estimate', async () => {
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({
          members: [MEMBER],
          total: 10000,
          totalCapped: true,
          limit: 25,
          sort: 'last_seen',
        }),
      ),
    );
    mountAt('/members?q=person');
    expect((await screen.findAllByText(/10,000\+/)).length).toBeGreaterThan(0);
  });
});
