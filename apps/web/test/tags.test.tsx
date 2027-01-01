/**
 * The tags screen, tested on the promises it makes.
 *
 * 1. **The list is paginated, and the count is a link to the people.**
 * 2. **A new tag is a form with a description**, and a name that already
 *    exists is said so before the button — the server returns the existing
 *    tag rather than a second one, and the screen says nothing changed.
 * 3. **Archiving asks with the number**, and the row goes.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, server, TAGS } from './server.js';

const requestsTo = (path: string) => recorded.filter((r) => r.path === path);

beforeEach(() => {
  reset();
});

describe('the tags list', () => {
  it('heads the screen with the count and nothing else', async () => {
    mountAt('/tags');
    const summary = await screen.findByTestId('page-summary');
    expect(summary).toHaveTextContent(/^\d+ labels?$/);
    // Whoever is reading this made the labels; they do not need telling what
    // one is, in the header of the screen for making them.
    expect(summary.textContent).not.toContain('your team');
  });

  it('lists every tag with its description and how many people carry it', async () => {
    mountAt('/tags');
    expect(await screen.findByText('champion')).toBeVisible();
    expect(screen.getByText('Answers other people’s questions without being asked')).toBeVisible();
    expect(screen.getByRole('link', { name: '42 members tagged champion' })).toHaveAttribute(
      'href',
      expect.stringContaining('/members?tag=champion'),
    );
    expect(screen.getByText('reserved')).toHaveAttribute(
      'title',
      'Your own team. Left out of every community count.',
    );
    await waitFor(() => expect(requestsTo('/v1/tags')).toHaveLength(1));
  });

  it('is in the sidebar beside segments', async () => {
    mountAt('/segments');
    const nav = await screen.findByRole('navigation');
    expect(within(nav).getByRole('link', { name: 'Tags' })).toHaveAttribute('href', '/tags');
  });
});

describe('creating a tag', () => {
  it('posts the name and description and says it was created', async () => {
    const user = userEvent.setup();
    mountAt('/tags');
    await screen.findByText('champion');
    await user.click(screen.getByRole('button', { name: 'New tag' }));
    await user.type(screen.getByLabelText('Tag name'), 'at risk');
    await user.type(
      screen.getByLabelText('Tag description'),
      'Quiet for a month after being active',
    );
    await user.click(screen.getByRole('button', { name: 'Create tag' }));
    await waitFor(() =>
      expect(requestsTo('/v1/tags').filter((r) => r.method === 'POST')).toHaveLength(1),
    );
    expect(bodyOf(requestsTo('/v1/tags').filter((r) => r.method === 'POST')[0])).toEqual({
      name: 'at risk',
      description: 'Quiet for a month after being active',
    });
    expect(await screen.findByText('Tag created.')).toBeVisible();
    expect(await screen.findByText('at risk')).toBeVisible();
  });

  it('warns that an existing name will not make a second tag', async () => {
    const user = userEvent.setup();
    mountAt('/tags');
    await screen.findByText('champion');
    await user.click(screen.getByRole('button', { name: 'New tag' }));
    await user.type(screen.getByLabelText('Tag name'), 'Champion');
    expect(await screen.findByText(/already exists, on 42 people/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create tag' }));
    expect(await screen.findByText('“champion” already existed; nothing changed.')).toBeVisible();
  });
});

describe('archiving a tag a segment uses', () => {
  // Archiving also stops dependent segments updating; the dialog must say so.
  it('names the segments whose filter uses it', async () => {
    server.use(
      http.get('/v1/segments', () =>
        HttpResponse.json({
          segments: [
            {
              id: 'seg-s',
              name: 'Speakers',
              definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['tag-2'] } },
              memberCount: 7,
            },
            {
              id: 'seg-status',
              name: 'Automatic',
              definition: {},
              memberCount: 2,
              statuses: [
                {
                  key: 'qualified',
                  label: 'Qualified',
                  tone: 'healthy',
                  filter: {
                    not: { field: 'organisation.tags', op: 'any_of', value: ['tag-2'] },
                  },
                },
              ],
            },
            {
              id: 'seg-title',
              name: 'Job title',
              memberCount: 1,
              definition: { filter: { field: 'contact.title', op: 'contains', value: 'speaker' } },
            },
            { id: 'seg-o', name: 'Other', definition: {}, memberCount: 1 },
          ],
          total: 4,
        }),
      ),
    );
    const user = userEvent.setup();
    mountAt('/tags');
    await screen.findByText('speaker');
    await user.click(screen.getByRole('button', { name: 'Archive tag speaker' }));
    const list = await screen.findByTestId('archive-segments');
    expect(list).toHaveTextContent('These segments filter on it and will stop updating');
    expect(within(list).getByRole('link', { name: 'Speakers' })).toBeVisible();
    expect(within(list).getByRole('link', { name: 'Automatic' })).toBeVisible();
    expect(within(list).queryByRole('link', { name: 'Job title' })).toBeNull();
    expect(within(list).queryByRole('link', { name: 'Other' })).toBeNull();
    expect(screen.getByText(/restores the tag, but not who carried it/)).toBeVisible();
  });
});

describe('restoring an archived tag', () => {
  // Re-creating the name restores the tag but not its people.
  it('says the restored tag starts with nobody', async () => {
    const user = userEvent.setup();
    mountAt('/tags');
    await screen.findByText('speaker');
    await user.click(screen.getByRole('button', { name: 'Archive tag speaker' }));
    await user.click(await screen.findByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(screen.queryByText('speaker')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'New tag' }));
    await user.type(screen.getByLabelText('Tag name'), 'Speaker');
    expect(await screen.findByText(/is archived\. Creating it restores the tag/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create tag' }));
    expect(await screen.findByText(/Restored “speaker”\. Nobody carries it yet/)).toBeVisible();
  });
});

describe('archiving a tag', () => {
  it('asks with the number of people who lose it, then removes the row', async () => {
    const user = userEvent.setup();
    mountAt('/tags');
    await screen.findByText('speaker');
    expect(screen.queryByRole('button', { name: 'Archive tag team' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Archive tag speaker' }));
    expect(await screen.findByText(/7 people lose it/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(requestsTo('/v1/tags/tag-2/delete')).toHaveLength(1));
    expect(await screen.findByText('“speaker” archived; 7 members lost it.')).toBeVisible();
    await waitFor(() => expect(screen.queryByText('speaker')).toBeNull());
  });
});

it('pins team first, counts organizations and lists archived tags with their date', async () => {
  const { user } = mountAt('/tags');
  await screen.findByText('champion');
  const rows = within(screen.getByRole('table')).getAllByRole('row');
  expect(rows[1]).toHaveTextContent('team');
  expect(screen.getByRole('link', { name: '12 organizations tagged champion' })).toHaveAttribute(
    'href',
    expect.stringContaining('/organisations?'),
  );
  await user.click(screen.getByRole('button', { name: 'Archived' }));
  expect(await screen.findByText('early adopter')).toBeVisible();
  expect(screen.getByText('12 Sept 2026')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Archive tag early adopter' })).toBeNull();
});

it('links each count by the tag’s own ID when its name looks like a different ID', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const name = 'abcdef12-3456-4789-8123-abcdef123456';
  server.use(
    http.get('/v1/tags', () =>
      HttpResponse.json({
        tags: [{ ...TAGS[0], id, name, memberCount: 1, organisationCount: 1, activity_count: 1 }],
      }),
    ),
  );
  mountAt('/tags');
  const row = await screen.findByRole('row', { name: new RegExp(name) });
  const links = within(row).getAllByRole('link');
  expect(links).toHaveLength(3);
  for (const link of links)
    expect(link).toHaveAttribute('href', expect.stringContaining(`tag=${id}`));
});

it.each(['team', 'champion'])('opens all member assignments for %s', async (tag) => {
  const { user, router } = mountAt('/tags');
  await user.click(await screen.findByRole('link', { name: new RegExp(`members tagged ${tag}$`) }));
  await waitFor(() =>
    expect(
      recorded.some(
        (r) =>
          r.path === '/v1/members' && r.search.get('tag') === tag && r.search.get('team') === 'all',
      ),
    ).toBe(true),
  );
  expect(router.state.location.search).toMatchObject({ tag, team: true });
});

it('opens all sizes and kinds of tagged organizations, including staff-only companies', async () => {
  const { user, router } = mountAt('/tags');
  await user.click(await screen.findByRole('link', { name: '12 organizations tagged champion' }));
  await waitFor(() =>
    expect(
      recorded.some(
        (r) =>
          r.path === '/v1/organisations' &&
          r.search.get('tag') === 'champion' &&
          r.search.get('team') === 'true' &&
          r.search.get('min_members') === '0' &&
          r.search.get('corporate_only') === 'false',
      ),
    ).toBe(true),
  );
  expect(router.state.location.search).toMatchObject({
    tag: 'champion',
    team: true,
    min: 0,
    corporate: false,
  });
});

it('opens the tagged activity feed even when tagged questions need a reply', async () => {
  server.use(
    http.get('/v1/tags', () =>
      HttpResponse.json({ tags: TAGS.map((tag) => ({ ...tag, activity_count: 2 })) }),
    ),
  );
  const { user, router } = mountAt('/tags');
  const row = await screen.findByRole('row', { name: /champion/ });
  await user.click(within(row).getByRole('link', { name: '2' }));
  expect(await screen.findByRole('button', { name: /Needs a reply [1-9]/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  expect(router.state.location.search).toMatchObject({ tag: 'champion', view: 'all' });
  expect(router.state.location.search).not.toHaveProperty('team');
});

it('walks every page, so an archived tag sorted past the first 200 is listed', async () => {
  // The route pages at most 200 and has no "archived only": the Archived tab
  // filters what is read, so reading one page would hide later matches.
  const tag = (i: number, deletedAt?: string) => ({
    id: `t-${i}`,
    name: `tag ${String(i).padStart(3, '0')}`,
    entityTypes: ['member'],
    memberCount: 0,
    organisationCount: 0,
    activity_count: 0,
    createdAt: '2026-01-01T00:00:00Z',
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  });
  server.use(
    http.get('/v1/tags', ({ request }) => {
      const cursor = new URL(request.url).searchParams.get('cursor');
      return cursor === null
        ? HttpResponse.json({
            tags: Array.from({ length: 200 }, (_, i) => tag(i)),
            total: 201,
            limit: 200,
            nextCursor: 'page-2',
          })
        : HttpResponse.json({
            tags: [tag(200, '2026-09-12T00:00:00Z')],
            total: 201,
            limit: 200,
          });
    }),
  );
  const { user } = mountAt('/tags');
  await screen.findByText('tag 000');
  await user.click(screen.getByRole('button', { name: 'Archived' }));
  expect(await screen.findByText('tag 200')).toBeVisible();
  expect(screen.getByTestId('page-summary')).toHaveTextContent('1 label');
});

it('narrows the Members tag picker on the server, so a tag past the first thirty is reachable', async () => {
  const { user, router } = mountAt('/members');
  await user.click(await screen.findByRole('button', { name: 'Filter' }));
  await user.click(screen.getByRole('menuitem', { name: 'Tag' }));
  await user.click(screen.getByRole('button', { name: 'Tag' }));
  await user.type(await screen.findByRole('searchbox', { name: 'Find tag' }), 'speak');
  await waitFor(() =>
    expect(
      requestsTo('/v1/tags').some((r) => r.method === 'GET' && r.search.get('query') === 'speak'),
    ).toBe(true),
  );
  const menu = screen.getByRole('menu');
  await waitFor(() => expect(within(menu).getAllByRole('menuitem')).toHaveLength(1));
  await user.click(within(menu).getByRole('menuitem', { name: /speaker/ }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ tag: 'speaker' }));
});

it('ignores Enter during composition in the phone tag search', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    const { user } = mountAt('/tags');
    const input = await screen.findByLabelText('Search tags');
    await user.type(input, 'proposed');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(screen.queryByRole('dialog', { name: 'New tag' })).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('dialog', { name: 'New tag' })).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});
