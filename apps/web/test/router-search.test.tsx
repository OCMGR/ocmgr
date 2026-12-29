/**
 * Search parameters a route's validator refuses must never reach its
 * screen. TanStack Router lays validated search over the raw query string,
 * so omission alone is not enough. Numeric values reaching text controls
 * would break `.trim()` or `.split()`; invalid score floors would cause a
 * 400 from the queue.
 */
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodeFilter, encodeFilter } from '../src/lib/filter-url.js';
import { mountAt } from './render.js';
import { recorded, reset } from './server.js';

beforeEach(reset);

const sent = (path: string) =>
  recorded.find((r) => r.path === path && (path !== '/v1/members' || r.search.has('include')))
    ?.search;

describe('bookmarked views', () => {
  it.each([
    [
      '/organisations?open=domain:acme.com&team=true&sort=name',
      '/organisations/domain:acme.com',
      { team: true },
    ],
    [
      '/sources?open=c-generic&tab=intake&intake=018F0000-0000-7000-8000-000000000010',
      '/sources/c-generic',
      { tab: 'intake', intake: '018f0000-0000-7000-8000-000000000010' },
    ],
    [
      '/presence?connection=source-1&days=7&team=true&member=018F0000-0000-7000-8000-000000000010&view=all&tag=test',
      '/activity',
      {
        view: 'presence',
        connection: 'source-1',
        days: 7,
        team: true,
        member: '018f0000-0000-7000-8000-000000000010',
      },
    ],
  ] as const)('keeps the destination’s supported filters from %s', async (url, path, search) => {
    const { router } = mountAt(url);
    await waitFor(() => expect(decodeURIComponent(router.state.location.pathname)).toBe(path));
    expect(router.state.location.search).toEqual(search);
  });
});

describe('/members', () => {
  it('reads ?q=404 as the text 404 rather than crashing the search box', async () => {
    mountAt('/members?q=404');
    expect(await screen.findByRole('searchbox', { name: 'Search members' })).toHaveValue('404');
    await waitFor(() => expect(sent('/v1/members')?.get('query')).toBe('404'));
  });

  it('drops an activity window Date cannot hold and a sort it does not know', async () => {
    // `?seen=1e9` exceeds the range of `Date`, so `toISOString` would throw.
    mountAt('/members?seen=1e9&sort=bogus&tag=%5B1%5D');
    await waitFor(() => expect(sent('/v1/members')).toBeDefined());
    const search = sent('/v1/members');
    expect(search?.has('seen_since')).toBe(false);
    expect(search?.has('tags')).toBe(false);
    expect(search?.get('sort')).toBe('most_active');
    // Nothing kept narrows the list, so it is not offered as a segment.
    expect(screen.queryByRole('button', { name: 'Save as segment' })).toBeNull();
  });
});

describe('/review', () => {
  it('opens the open queue on its first pair when the link names a bogus status, floor and item', async () => {
    mountAt('/review?status=bogus&min=5&item=%5B1%5D');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const search = sent('/v1/review');
    expect(search?.get('status')).toBe('open');
    expect(search?.has('min_score')).toBe(false);
    expect(screen.queryByText(/The item you followed is not in this queue/)).toBeNull();
  });

  it('still keeps a real floor and a real item', async () => {
    mountAt('/review?status=open&min=0.5&item=rev-3');
    await waitFor(() => expect(sent('/v1/review')?.get('min_score')).toBe('0.5'));
  });
});

describe('/settings', () => {
  it('draws the routing form when the hand-off carries values of the wrong type', async () => {
    // `?uncarried=5` must not reach `.split(',')` as a number.
    mountAt('/settings?section=routing&rule=new&uncarried=5&source=%5B%5D&tone=bogus');
    expect(await screen.findByLabelText('Name')).toBeVisible();
    expect(screen.queryByText(/Not carried into this rule:/)).toBeNull();
    // A tone the router refused is not carried as a condition.
    expect(screen.queryByLabelText('Tone')).toBeNull();
  });
});

describe('literal text on the routes that read text', () => {
  it.each([
    ['/members?q=null', '/v1/members', 'query'],
    ['/organisations?q=null', '/v1/organisations', 'query'],
    ['/activity?view=all&tag=null', '/v1/activity', 'tags'],
    ['/activity?view=all&title=null', '/v1/activity', 'title'],
    ['/activity?view=all&actor_tag=null', '/v1/activity', 'actor_tags'],
  ])('keeps the literal word null in %s', async (url, path, key) => {
    mountAt(url);
    await waitFor(() => expect(sent(path)).toBeDefined());
    expect(sent(path)?.get(key)).toBe('null');
  });

  it.each([
    ['/automations?workflow=null&executor=null', { workflow: 'null', executor: 'null' }],
    ['/attention?service=null&assignee=null', { service: 'null' }],
    ['/outbox?view=attention&service=null&event=null', { service: 'null' }],
  ])('keeps null as a word in the text filters of %s', async (url, search) => {
    const { router } = mountAt(url);
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect(router.state.location.search).toEqual(search);
  });

  it('keeps a whole workflow name of 128 emoji and shortens a longer one', async () => {
    const { router } = mountAt(`/automations?workflow=${encodeURIComponent('🎓'.repeat(129))}`);
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect(router.state.location.search).toEqual({ workflow: '🎓'.repeat(128) });
  });

  it('does not turn a null selection into an organization detail link', async () => {
    const { router } = mountAt('/organisations?open=null&tag=null');
    await waitFor(() => expect(sent('/v1/organisations')).toBeDefined());
    expect(router.state.location.pathname).toBe('/organisations');
    expect(sent('/v1/organisations')?.get('tag')).toBe('null');
  });

  it('/activity?title=404 searches the title "404" and keeps a numeric tag', async () => {
    mountAt('/activity?title=404&tag=2024');
    await waitFor(() => expect(sent('/v1/activity')?.get('title')).toBe('404'));
    expect(sent('/v1/activity')?.get('tags')).toBe('2024');
  });

  /*
   * Keep numeric-looking search text verbatim: JSON parsing would turn
   * `1.0` into `1`, `1e3` into `1000`, and lose digits in long numbers.
   */
  it('keeps numeric-looking text exactly as typed', async () => {
    mountAt('/activity?title=1e3&tag=1.0');
    await waitFor(() => expect(sent('/v1/activity')?.get('title')).toBe('1e3'));
    expect(sent('/v1/activity')?.get('tags')).toBe('1.0');
  });

  it('keeps every digit of a long numeric search', async () => {
    mountAt('/members?q=12345678901234567890');
    await waitFor(() => expect(sent('/v1/members')?.get('query')).toBe('12345678901234567890'));
  });

  it('/organisations keeps ?q=404 and a whole floor', async () => {
    mountAt('/organisations?q=404&min=3');
    await waitFor(() => expect(sent('/v1/organisations')).toBeDefined());
    expect(sent('/v1/organisations')?.get('query')).toBe('404');
    expect(sent('/v1/organisations')?.get('min_members')).toBe('3');
  });

  it('/organisations drops ?min=2.5 rather than sending a floor the API refuses', async () => {
    mountAt('/organisations?min=2.5');
    await waitFor(() => expect(sent('/v1/organisations')).toBeDefined());
    expect(sent('/v1/organisations')?.get('min_members')).toBe('2');
  });
});

describe('operations links', () => {
  it('preserves a valid four-digit year below 0100 and rejects year zero', async () => {
    const { router } = mountAt('/automations?since=0000-01-01&until=0096-02-29');
    await waitFor(() => expect(router.state.matches.at(-1)?.fullPath).toBe('/automations'));
    const search: Record<string, unknown> | undefined = router.state.matches.at(-1)?.search;
    expect(search?.until).toBe('0096-02-29');
    expect(search?.since).toBeUndefined();
  });

  it.each([
    [
      '/automations?since=invalid&until=2026-02-30&state=other&origin=other&workflow=[]&executor={}',
      ['since', 'until', 'state', 'origin', 'workflow', 'executor'],
    ],
    [
      '/attention?area=invalid&kind=invalid&state=invalid&preferences=no&service=[]&assignee={}',
      ['area', 'kind', 'state', 'preferences', 'service', 'assignee'],
    ],
    ['/destinations/webhooks?issues=no', ['issues']],
    ['/activity?since=2026-05-02&until=2026-05-01', ['since', 'until']],
    ['/automations?since=2026-05-02&until=2026-05-01', ['since', 'until']],
    ['/automations?until=9999-12-31', ['until']],
    ['/automations?state=%5B%22failed%22%5D&workflow=%20%20', ['state', 'workflow']],
    ['/attention?area=%5B%22sources%22%5D', ['area']],
    ['/activity?view=%5B%22first%22%5D&tone=%5B%22positive%22%5D', ['view', 'tone']],
  ] as const)('discards invalid filters on %s', async (link, keys) => {
    const { router } = mountAt(link);
    await waitFor(() => expect(router.state.matches.at(-1)?.fullPath).toBe(link.split('?')[0]));
    const search: Record<string, unknown> | undefined = router.state.matches.at(-1)?.search;
    for (const key of keys) expect(search?.[key]).toBeUndefined();
  });
});

it.each([
  ['members', { field: 'contact.company', op: 'contains', value: 'Acme' }],
  ['organisations', { field: 'organisation.members', op: 'gte', value: 3 }],
] as const)('keeps a JSON filter in a shared /%s link', async (page, filter) => {
  mountAt(`/${page}?filter=${encodeURIComponent(JSON.stringify(filter))}`);
  await waitFor(() => expect(sent(`/v1/${page}`)).toBeDefined());
  expect(decodeFilter(sent(`/v1/${page}`)?.get('filter') ?? undefined)).toEqual(filter);
  expect(screen.queryByText(/couldn’t apply the advanced filter/i)).toBeNull();
});

it.each(['%7B%7D', 'null', 'bad&filter=other'])(
  'warns about a discarded filter in ?filter=%s',
  async (filter) => {
    mountAt(`/members?filter=${filter}`);
    await waitFor(() => expect(sent('/v1/members')).toBeDefined());
    expect(sent('/v1/members')?.has('filter')).toBe(false);
    expect(screen.getByText(/couldn’t apply the advanced filter/i)).toBeVisible();
  },
);

it.each([
  ['members', encodeFilter({ field: 'organisation.members', op: 'gte', value: 3 })],
  ['organisations', encodeFilter({ field: 'contact.company', op: 'contains', value: 'Acme' })],
])('ignores a filter from the wrong language on /%s', async (page, filter) => {
  const { user, router } = mountAt(`/${page}?filter=${filter}&team=true`);
  await waitFor(() => expect(sent(`/v1/${page}`)).toBeDefined());
  expect(sent(`/v1/${page}`)?.has('filter')).toBe(false);
  expect(screen.getByText(/couldn’t apply the advanced filter/i)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Save as segment' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Remove invalid filter' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ team: true }));
  expect(screen.queryByText(/couldn’t apply the advanced filter/i)).toBeNull();
});

it('warns when a shared segment draft opens without its filter', async () => {
  mountAt('/segments?open=new&tab=filter&filter=broken');
  expect(await screen.findByText(/couldn’t apply the advanced filter/i)).toBeVisible();
});

describe('an address no screen answers', () => {
  it.each(['/nope', '/settings/nonsense'])('%s says so and offers a way back', async (path) => {
    mountAt(path);
    expect(await screen.findByText('There is no page at this address.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/');
  });
});

it.each([
  ['/members?segment=++', 'segment'],
  ['/members?tag=++', 'tag'],
  ['/organisations?q=++', 'query'],
  ['/activity?title=++', 'title'],
])('keeps a blank filter out of the export link for %s', async (path, key) => {
  mountAt(path);
  const link = await screen.findByRole('link', { name: /^Export( CSV)?$/ });
  expect(new URL(link.getAttribute('href') ?? '', location.href).searchParams.has(key)).toBe(false);
});
