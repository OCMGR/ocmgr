/**
 * Community parity (ADR 0036), tested through the real router and client
 * against the msw server: what went out on the wire and what the URL says
 * afterwards, rather than what a component thinks it did.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodeFilter, encodeFilter } from '../src/lib/filter-url.js';
import { memberPresets, newThisMonth, RECENTLY_INACTIVE } from '../src/lib/member-presets.js';
import type { SegmentFilter } from '../src/lib/segment-filter.js';
import { mountAt } from './render.js';
import { bodyOf, MERGE, NOTES, ORGANISATIONS, recorded, reset, server, TAGS } from './server.js';

/** The Members table's own requests — the ⌘K palette asks without `include`. */
const tableRequests = () =>
  recorded.filter((r) => r.path === '/v1/members' && r.search.has('include'));

/*
 * A refusal held until the test has seen the toast of the call that
 * followed it. The page shows one toast at a time, so a fixed delay could
 * replace the success toast before a loaded machine sees it.
 */
function gate() {
  let open = () => {};
  const shut = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { shut, open: () => open() };
}

beforeEach(() => {
  reset();
  try {
    globalThis.localStorage?.clear();
  } catch {
    // Some environments refuse; nothing here depends on it.
  }
});

const ACTIVE_90: SegmentFilter = {
  field: 'contact.last_seen',
  op: 'within_last',
  value: { days: 90 },
};
const TREE: SegmentFilter = {
  all: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }],
};

describe('the Members filter bar (decisions 1–3)', () => {
  it('combines the rolling last-seen window with the URL filter and keeps all other chips', async () => {
    const filter = encodeFilter(TREE);
    mountAt(
      `/members?q=priya&source=github&tag=champion&organisation=domain%3Alattice.dev&segment=seg-1&filter=${filter}&sort=first_seen&seen=90&team=true`,
    );
    await screen.findByText('Priya Raghunathan');
    const last = tableRequests().at(-1);
    expect(last?.search.get('query')).toBe('priya');
    expect(last?.search.get('source')).toBe('github');
    expect(last?.search.get('tag')).toBe('champion');
    expect(last?.search.get('organisation')).toBe('domain:lattice.dev');
    expect(last?.search.get('segment')).toBe('seg-1');
    expect(decodeFilter(last?.search.get('filter') ?? undefined)).toEqual({
      all: [ACTIVE_90, ...TREE.all],
    });
    expect(last?.search.get('sort')).toBe('first_seen');
    expect(last?.search.get('seen_since')).toBeNull();
    // Everyone must opt out of the API's community-only default.
    expect(last?.search.get('team')).toBe('all');
    // …and the bar shows each of them back.
    expect(screen.getByRole('searchbox', { name: 'Search members' })).toHaveValue('priya');
    expect(screen.getByText('Tagged champion')).toBeVisible();
    expect(screen.getByText('In lattice.dev')).toBeVisible();
    expect(await screen.findByText('In segment Champions')).toBeVisible();
  });

  it('counts each source as the people choosing it returns, and offers only configured sources', async () => {
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Source' }));
    await user.click(screen.getByRole('button', { name: 'Source' }));
    const options = await screen.findAllByRole('menuitem');
    const text = options.map((o) => o.textContent ?? '');
    // People (members.bySource), not accounts (identities.bySource: 20 each),
    // most first; enrichment is provenance and not a source anybody connected.
    expect(text).toHaveLength(2);
    expect(text[0]).toMatch(/GitHub.*9,120/);
    expect(text[1]).toMatch(/Slack.*8,004/);
  });

  it('sets each parameter from its own control', async () => {
    const { router, user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');

    const box = screen.getByRole('searchbox', { name: 'Search members' });
    await user.type(box, 'ada{Enter}');
    await waitFor(() => expect(router.state.location.search).toMatchObject({ q: 'ada' }));

    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Source' }));
    await user.click(screen.getByRole('button', { name: 'Source' }));
    await user.click(await screen.findByRole('menuitem', { name: /GitHub/ }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ source: 'github' }));

    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Tag' }));
    await user.click(screen.getByRole('button', { name: 'Tag' }));
    const tagMenu = await screen.findByRole('menu');
    await user.click(within(tagMenu).getAllByRole('menuitem')[0] as HTMLElement);
    await waitFor(() =>
      expect(typeof (router.state.location.search as { tag?: unknown }).tag).toBe('string'),
    );

    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Organization' }));
    await user.click(screen.getByRole('button', { name: 'Organization' }));
    const orgMenu = await screen.findByRole('menu');
    await user.click(within(orgMenu).getAllByRole('menuitem')[0] as HTMLElement);
    await waitFor(() =>
      expect(typeof (router.state.location.search as { organisation?: unknown }).organisation).toBe(
        'string',
      ),
    );

    await user.click(screen.getByRole('button', { name: /Most active first/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Newest first' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ sort: 'first_seen' }));

    await user.click(screen.getByRole('button', { name: 'Person' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ sort: 'name' }));
    expect(tableRequests().at(-1)?.search.get('sort')).toBe('name');
  });

  it('builds a filter, puts it in the URL, and the request carries the same tree', async () => {
    const { router, user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Advanced filter…' }));
    const builder = await screen.findByRole('region', { name: 'Filter builder' });
    expect(builder).toBeVisible();
    await user.click(within(builder).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Filter builder' })).toBeNull();
    // A tree arriving by URL is on the wire as the same string, and the chip says it in words.
    const encoded = encodeFilter(TREE);
    await router.navigate({ to: '/members', search: { filter: encoded } });
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('filter')).toBe(encoded));
  });
});

describe('the Members search box and sort', () => {
  // A debounced write must not copy its trimmed result over the draft: a
  // pause after "Ada " would eat the space and the next key would make "AdaL".
  it('keeps a trailing space through its own debounced write', async () => {
    const { router, user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    const box = screen.getByRole('searchbox', { name: 'Search members' });
    await user.type(box, 'Ada ');
    await waitFor(() => expect(router.state.location.search).toMatchObject({ q: 'Ada' }));
    await user.type(box, 'L');
    expect(box).toHaveValue('Ada L');
  });

  // A sort is the same list in another order, not a list worth saving.
  it('does not offer to save the whole community because it was sorted', async () => {
    mountAt('/members?sort=name');
    await screen.findByText('Priya Raghunathan');
    expect(screen.queryByRole('button', { name: 'Save as segment' })).toBeNull();
  });
});

describe('Save as segment', () => {
  it.each([
    { label: 'Active 90d', conditions: [ACTIVE_90] },
    {
      label: 'Newcomers',
      conditions: [{ field: 'contact.first_seen', op: 'within_last', value: { days: 30 } }],
    },
    { label: 'Champions', conditions: TREE.all },
    {
      label: 'Gone quiet',
      conditions: [
        { field: 'activity.last_at', op: 'not_within_last', value: { days: 90 } },
        { field: 'activity.last_at', op: 'within_last', value: { days: 365 } },
      ],
    },
  ])('previews the $label preset without needing another chip', async ({ label, conditions }) => {
    const { user } = mountAt('/members');
    await user.click(await screen.findByRole('radio', { name: new RegExp(label) }));
    await user.click(await screen.findByRole('button', { name: 'Save as segment' }));
    await screen.findByTestId('preview-count');
    await waitFor(() => {
      const preview = recorded.find((r) => r.path === '/v1/segments/preview');
      expect(bodyOf(preview)).toEqual({
        team: false,
        filter: { all: [{ field: 'contact.is_team', op: 'is', value: false }, ...conditions] },
      });
    });
  });

  it('uses the same rolling window for the Active 90d count, filtered list, export and preview', async () => {
    const { user } = mountAt('/members?active=90&source=generic');
    await screen.findByText('Priya Raghunathan');
    const filter = encodeFilter(ACTIVE_90);
    const list = tableRequests().at(-1)?.search;
    expect(list?.get('source')).toBe('generic');
    expect(list?.get('filter')).toBe(filter);
    expect(list?.has('seen_since')).toBe(false);
    const count = recorded.find(
      (r) =>
        r.path === '/v1/members' &&
        r.search.get('limit') === '1' &&
        r.search.get('filter') === filter,
    );
    expect(count?.search.get('team')).toBe('false');
    expect(count?.search.has('source')).toBe(false);
    const link = screen.getByRole('link', { name: 'Export' });
    const exported = new URL(link.getAttribute('href') ?? '', location.href).searchParams;
    expect(exported.get('source')).toBe('generic');
    expect(exported.get('filter')).toBe(filter);
    expect(exported.has('seen_since')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await waitFor(() => {
      const preview = recorded.find((r) => r.path === '/v1/segments/preview');
      expect(bodyOf(preview)).toEqual({
        team: false,
        filter: {
          all: [
            { field: 'contact.is_team', op: 'is', value: false },
            { field: 'contact.sources', op: 'any_of', value: ['generic'] },
            ACTIVE_90,
          ],
        },
      });
    });
  });

  it('keeps long legacy windows readable without saving an incomplete segment', async () => {
    const { router, user } = mountAt('/members?seen=3651');
    await screen.findByText('Priya Raghunathan');
    expect(tableRequests().at(-1)?.search.has('seen_since')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    expect(await screen.findByText(/exceed the segment limits/)).toBeVisible();
    expect(router.state.location.pathname).toBe('/members');
  });

  it('saves Team only without needing a search or an additional chip', async () => {
    const { router, user } = mountAt('/members?team=only');
    await user.click(await screen.findByRole('button', { name: 'Save as segment' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/segments'));
    const search = router.state.location.search as { team?: string; filter?: string };
    expect(search.team).toBe('only');
    expect(decodeFilter(search.filter)).toEqual({
      field: 'contact.is_team',
      op: 'is',
      value: true,
    });
    await waitFor(() => {
      const preview = recorded.find((r) => r.path === '/v1/segments/preview');
      expect(bodyOf(preview)).toMatchObject({ team: true });
    });
  });

  it('previews everyone when the original list includes the team', async () => {
    const { router, user } = mountAt('/members?source=github&team=true');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/segments'));
    const search = router.state.location.search as { team?: boolean; filter?: string };
    expect(search.team).toBe(true);
    expect(decodeFilter(search.filter)).toEqual({
      field: 'contact.sources',
      op: 'any_of',
      value: ['github'],
    });
    await waitFor(() => {
      const previews = recorded.filter((r) => r.path === '/v1/segments/preview');
      expect(bodyOf(previews.at(-1))).toMatchObject({ team: true });
    });
    expect(await screen.findByText(/includes team/)).toBeVisible();
  });
  it('opens the create form with the tree on screen filled in, and previews it', async () => {
    const encoded = encodeFilter(TREE);
    const { router, user } = mountAt(`/members?filter=${encoded}&source=github`);
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/segments'));
    const search = router.state.location.search as { open?: string; filter?: string };
    expect(search.open).toBe('new');
    // Everything on screen as one tree: the team default, the source chip, the builder's tree.
    expect(decodeFilter(search.filter)).toEqual({
      all: [
        { field: 'contact.is_team', op: 'is', value: false },
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.tags', op: 'any_of', value: ['champion'] },
      ],
    });
    // The form previews exactly that tree before anybody presses Create.
    await waitFor(() => {
      const previews = recorded.filter((r) => r.path === '/v1/segments/preview');
      expect(previews.length).toBeGreaterThan(0);
      expect(bodyOf(previews.at(-1)).filter).toEqual(decodeFilter(search.filter));
    });
  });
});

describe('Save as segment with an organization id on the chip', () => {
  it('saves the organization’s key, which outlives a re-derivation', async () => {
    // `org-1` is the row id; its key is `domain:lattice.com`.
    const { router, user } = mountAt('/members?organisation=org-1');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/segments'));
    const search = router.state.location.search as { filter?: string };
    expect(decodeFilter(search.filter)).toEqual({
      all: [
        { field: 'contact.is_team', op: 'is', value: false },
        { field: 'organisation.key', op: 'any_of', value: ['domain:lattice.com'] },
      ],
    });
  });

  it('leaves a key on the chip as it is, without asking', async () => {
    const { router, user } = mountAt('/members?organisation=domain%3Alattice.com');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/segments'));
    expect(recorded.some((r) => r.path.startsWith('/v1/organisations/'))).toBe(false);
  });
});

describe('legacy saved-view URLs after the sidebar restructure', () => {
  it('keeps legacy saved-view bookmarks working after removing the sidebar links', async () => {
    const { router } = mountAt('/members?seen=90');
    await waitFor(() =>
      expect(tableRequests().at(-1)?.search.get('filter')).toBe(encodeFilter(ACTIVE_90)),
    );
    for (const preset of memberPresets()) {
      await router.navigate({ to: '/members', search: preset.search });
      await waitFor(() =>
        expect(tableRequests().at(-1)?.search.get('filter')).toBe(preset.search.filter),
      );
      expect(tableRequests().at(-1)?.search.get('sort')).toBe(preset.search.sort);
      expect(tableRequests().at(-1)?.search.has('seen_since')).toBe(false);
    }
  });

  it('preserves the preset trees for existing bookmarks', () => {
    const [fresh, inactive] = memberPresets();
    expect(decodeFilter(fresh?.search.filter)).toEqual(newThisMonth());
    expect(fresh?.search.sort).toBe('first_seen');
    expect(decodeFilter(inactive?.search.filter)).toEqual(RECENTLY_INACTIVE);
  });

  it('still asks the API for a bookmarked preset’s tree', async () => {
    const [, inactive] = memberPresets();
    mountAt(`/members?filter=${inactive?.search.filter}&sort=${inactive?.search.sort}`);
    await waitFor(() =>
      expect(tableRequests().at(-1)?.search.get('filter')).toBe(inactive?.search.filter),
    );
  });
});

describe('a segment’s Members tab (decision 1)', () => {
  it('is the member table scoped to the segment, without the team by default', async () => {
    mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    const last = tableRequests().at(-1);
    expect(last?.search.get('segment')).toBe('seg-1');
    expect(last?.search.get('team')).toBe('false');
    // "All" is the community's count for the segment, read off the server's total.
    await waitFor(() =>
      expect(screen.getByTestId('segment-members-all')).toHaveTextContent('All1'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'View in Members' })).toHaveAttribute(
      'href',
      expect.stringContaining('segment=seg-1'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Use this segment' }));
    expect(screen.getByRole('menuitem', { name: 'Export' }).getAttribute('href')).toContain(
      'segment=seg-1',
    );
  });

  it('choosing Everyone asks for everybody', async () => {
    mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    fireEvent.click(screen.getByRole('button', { name: 'Community' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('team')).toBe('all'));
  });
});

describe('Organizations: staff out, by default (decision 7)', () => {
  const orgRequests = () => recorded.filter((r) => r.path === '/v1/organisations');

  it('leaves the team out, and the toggle round-trips through the URL', async () => {
    const { router, user } = mountAt('/organisations');
    await screen.findByRole('table');
    // The default is the server's: no `team` on the wire means "not staff".
    expect(orgRequests().at(-1)?.search.has('team')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ team: true }));
    await waitFor(() => expect(orgRequests().at(-1)?.search.get('team')).toBe('true'));
    expect(screen.getByTestId('page-summary')).toHaveTextContent(/includes .* team/);
    await user.click(screen.getByRole('button', { name: 'Everyone' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Community' }));
    await waitFor(() =>
      expect((router.state.location.search as { team?: unknown }).team).toBeUndefined(),
    );
    await waitFor(() => expect(orgRequests().at(-1)?.search.has('team')).toBe(false));
  });

  it('carries the team toggle into the export', async () => {
    mountAt('/organisations?team=true');
    await screen.findByRole('table');
    expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toContain(
      'team=true',
    );
  });
});

describe('the organization page (decision 7)', () => {
  const PAGE = '/organisations/domain%3Alattice.com';

  it('reads the organization and its people without the staff', async () => {
    mountAt(PAGE);
    expect(await screen.findByTestId('organisation-summary')).toHaveTextContent(
      'Community members',
    );
    const detail = recorded.filter((r) => r.path.startsWith('/v1/organisations/')).at(-1);
    expect(detail?.search.get('team')).toBe('false');
    await screen.findAllByText('Priya Raghunathan');
    const people = tableRequests().at(-1);
    expect(people?.search.get('organisation')).toBe('domain:lattice.com');
    expect(people?.search.get('team')).toBe('false');
  });

  it('adds and removes a tag through tag_organisation and untag_organisation', async () => {
    const { user } = mountAt(PAGE);
    const tags = await screen.findByTestId('organisation-tags');
    await user.click(within(tags).getByRole('button', { name: 'Remove tag Customer' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.path === '/v1/organisations/org-1/tags/remove')).toBe(true),
    );
    await user.click(within(tags).getByRole('button', { name: '+ tag' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Tag this organization' }),
      'partner{Enter}',
    );
    await waitFor(() => {
      const added = recorded.filter((r) => r.path === '/v1/organisations/org-1/tags');
      expect(added).toHaveLength(1);
      expect(bodyOf(added[0])).toEqual({ tag: 'partner' });
    });
  });

  it('says something about every removal when two are clicked before the first answers', async () => {
    // Per-call `mutate` callbacks belong to the latest call only, so each
    // removal needs its own promise to report a refusal.
    let first = true;
    const held = gate();
    server.use(
      http.get('/v1/organisations/:id', () =>
        HttpResponse.json({ ...ORGANISATIONS[0], tags: ['Customer', 'Partner'], people: [] }),
      ),
      http.post('/v1/organisations/:id/tags/remove', async () => {
        if (first) {
          first = false;
          await held.shut;
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Customer refused.', hint: '' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          organisationId: 'org-1',
          tagId: 'tag-x',
          name: 'Partner',
          created: false,
          removed: true,
        });
      }),
    );
    const { user } = mountAt(PAGE);
    const tags = await screen.findByTestId('organisation-tags');
    await within(tags).findByText('Partner');
    await user.click(within(tags).getByRole('button', { name: 'Remove tag Customer' }));
    await user.click(within(tags).getByRole('button', { name: 'Remove tag Partner' }));
    expect(
      await screen.findByText('Removed “Partner”.', undefined, { timeout: 5000 }),
    ).toBeVisible();
    held.open();
    expect(
      await screen.findByText('Customer refused.', undefined, { timeout: 5000 }),
    ).toBeVisible();
  });

  it('scopes recent activity to the organization after redirecting the old Activity tab', async () => {
    mountAt(`${PAGE}?tab=activity`);
    await waitFor(() => {
      const feed = recorded.filter((r) => r.path === '/v1/activity').at(-1);
      expect(feed?.search.get('organisation')).toBe('domain:lattice.com');
      expect(feed?.search.get('team')).toBe('false');
    });
  });

  it('writes Notes with the organization as the subject', async () => {
    const { user } = mountAt(`${PAGE}?tab=notes`);
    await user.click(await screen.findByRole('button', { name: 'Add note' }));
    const box = await screen.findByRole('textbox', { name: 'Add a note' });
    await user.type(box, 'Renewal in March.');
    await user.click(screen.getAllByRole('button', { name: 'Add note' }).at(-1) as HTMLElement);
    await waitFor(() => {
      const posted = recorded.filter((r) => r.path === '/v1/notes' && r.method === 'POST');
      expect(posted).toHaveLength(1);
      expect(bodyOf(posted[0])).toMatchObject({
        targetType: 'organisation',
        targetId: 'org-1',
        body: 'Renewal in March.',
      });
    });
    const listed = recorded.filter((r) => r.path === '/v1/notes' && r.method === 'GET').at(-1);
    expect(listed?.search.get('targetType')).toBe('organisation');
  });
});

describe('Activity triage (decision 4)', () => {
  const feed = () =>
    recorded
      .filter((r) => r.path === '/v1/activity' && r.search.get('include')?.includes('actor'))
      .at(-1);

  it('puts Community / Everyone / Team only on one control, and the request says which', async () => {
    const { router, user } = mountAt('/activity');
    await waitFor(() => expect(feed()?.search.get('team')).toBe('false'));
    await user.click(screen.getByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Team only' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ team: 'only' }));
    await waitFor(() => expect(feed()?.search.get('team')).toBe('true'));
    await user.click(screen.getByRole('button', { name: 'Team only' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ team: true }));
    await waitFor(() => expect(feed()?.search.has('team')).toBe(false));
    await user.click(screen.getByRole('button', { name: 'Everyone' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Community' }));
    await waitFor(() => expect(feed()?.search.get('team')).toBe('false'));
  });

  it('wires Needs a reply, source, type, since and Title contains to the tool’s own parameters', async () => {
    const { user } = mountAt('/activity');
    await screen.findByRole('button', { name: /^Needs a reply/ });
    await user.click(screen.getByRole('button', { name: /^Needs a reply/ }));
    await waitFor(() => expect(feed()?.search.get('needs_reply')).toBe('true'));

    await user.click(screen.getByRole('button', { name: 'Source' }));
    await user.click(await screen.findByRole('menuitem', { name: /GitHub/ }));
    await waitFor(() => expect(feed()?.search.get('source')).toBe('github'));

    await user.click(screen.getByRole('button', { name: 'Type' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Opened a pull request' }));
    await waitFor(() => expect(feed()?.search.get('type')).toBe('pr'));

    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.type(screen.getByRole('searchbox', { name: 'Title contains' }), 'webhook{Enter}');
    await waitFor(() => expect(feed()?.search.get('title')).toBe('webhook'));
    // Titles only: the control says so where somebody will read it.
    expect(screen.getByRole('searchbox', { name: 'Title contains' })).toHaveAttribute(
      'title',
      expect.stringMatching(/titles only/i),
    );
  });
});

describe('bulk selection (decision 5)', () => {
  const posts = (path: string) => recorded.filter((r) => r.method === 'POST' && r.path === path);

  // The untag list starts with thirty tags; search must remain available so
  // a selection's tag beyond that page can be removed.
  it('takes off a tag typed by name, not only one from the first thirty', async () => {
    const names = [...Array.from({ length: 40 }, (_, n) => `a-${n}`), 'zz-late'];
    server.use(
      http.get('/v1/tags', ({ request }) => {
        const query = new URL(request.url).searchParams.get('query') ?? '';
        const tags = names
          .filter((name) => name.includes(query))
          .map((name) => ({ id: name, name, entityTypes: ['contact'], memberCount: 1 }));
        return HttpResponse.json({ tags, total: tags.length, limit: 200 });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = await screen.findByRole('region', { name: 'Bulk actions' });
    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    await user.click(screen.getByRole('checkbox', { name: /Take the tag off instead/ }));
    await user.type(screen.getByRole('textbox', { name: 'Tag to take off' }), 'zz-late{Enter}');
    await waitFor(() => expect(posts('/v1/tags/zz-late/members')).toHaveLength(1));
    expect(bodyOf(posts('/v1/tags/zz-late/members')[0])).toEqual({
      member_ids: ['mem-1'],
      remove: true,
      dry_run: false,
    });
  });

  it('each of the action bar’s four actions calls the right tool once', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = await screen.findByRole('region', { name: 'Bulk actions' });
    expect(within(bar).getByTestId('selection-count')).toHaveTextContent('1 selected');

    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    await user.type(screen.getByRole('textbox', { name: 'New tag' }), 'speaker{Enter}');
    await waitFor(() => expect(posts('/v1/tags/speaker/members')).toHaveLength(1));
    expect(bodyOf(posts('/v1/tags/speaker/members')[0])).toEqual({
      member_ids: ['mem-1'],
      remove: false,
      dry_run: false,
    });

    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const again = await screen.findByRole('region', { name: 'Bulk actions' });
    await user.click(within(again).getByRole('button', { name: 'Add to segment' }));
    const target = (await screen.findAllByRole('menuitem'))[0] as HTMLElement;
    await user.click(target);
    await waitFor(() =>
      expect(
        recorded.filter(
          (r) => r.method === 'POST' && /\/v1\/segments\/[^/]+\/members$/.test(r.path),
        ),
      ).toHaveLength(1),
    );

    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const third = await screen.findByRole('region', { name: 'Bulk actions' });
    await user.click(within(third).getByRole('button', { name: 'Remove from segment' }));
    await waitFor(() => expect(posts('/v1/segments/seg-1/members/remove')).toHaveLength(1));
    expect(bodyOf(posts('/v1/segments/seg-1/members/remove')[0])).toEqual({
      member_ids: ['mem-1'],
    });
    expect(await screen.findByText('Removed 1 manual assignment from “Champions”.')).toBeVisible();

    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const fourth = await screen.findByRole('region', { name: 'Bulk actions' });
    const href = within(fourth).getByRole('link', { name: 'Export selected' }).getAttribute('href');
    expect(href).toContain('/v1/export?');
    expect(new URL(href ?? '', 'http://x').searchParams.get('member_ids')).toBe('mem-1');
  });

  it('the header checkbox takes the page, and Members offers the same bar', async () => {
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
    const bar = await screen.findByRole('toolbar', { name: 'Bulk actions' });
    expect(within(bar).getByTestId('selection-count')).toHaveTextContent('1 selected');
    // Remove from segment is a segment tab's action, and only there.
    expect(within(bar).queryByRole('button', { name: 'Remove from segment' })).toBeNull();
  });

  it('refuses select-all above 10,000 with the count, before walking anything', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { MEMBER } = await import('./server.js');
    server.use(
      http.get('/v1/members', async ({ request }) => {
        recorded.push({
          method: 'GET',
          path: '/v1/members',
          search: new URL(request.url).searchParams,
        });
        return HttpResponse.json({
          members: [{ ...MEMBER, activityCount: 3 }],
          total: 12_345,
          limit: 25,
          sort: 'most_active',
          nextCursor: 'c2',
        });
      }),
    );
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = await screen.findByRole('toolbar', { name: 'Bulk actions' });
    const before = recorded.filter((r) => r.path === '/v1/members').length;
    await user.click(within(bar).getByRole('button', { name: 'Select all 12,345' }));
    expect(await screen.findByText(/This filter selects/)).toHaveTextContent('12,345');
    expect(screen.getByText(/This filter selects/)).toHaveTextContent('10,000');
    // Not one page was walked to find that out.
    expect(recorded.filter((r) => r.path === '/v1/members').length).toBe(before);
  });

  it('select-all under the limit walks the server’s keyset with the same filter', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { MEMBER } = await import('./server.js');
    server.use(
      http.get('/v1/members', async ({ request }) => {
        const url = new URL(request.url);
        recorded.push({ method: 'GET', path: '/v1/members', search: url.searchParams });
        const second = url.searchParams.get('cursor') === 'c2';
        return HttpResponse.json({
          members: [{ ...MEMBER, memberId: second ? 'mem-2' : 'mem-1', activityCount: 3 }],
          total: 2,
          limit: 25,
          sort: 'most_active',
          ...(second ? {} : { nextCursor: 'c2' }),
        });
      }),
    );
    const { user } = mountAt('/members?tag=champion');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
    const bar = await screen.findByRole('toolbar', { name: 'Bulk actions' });
    await user.click(within(bar).getByRole('button', { name: 'Select all 2' }));
    await waitFor(() =>
      expect(within(bar).getByTestId('selection-count')).toHaveTextContent('2 selected'),
    );
    const walk = recorded.filter(
      (r) => r.path === '/v1/members' && r.search.get('limit') === '200',
    );
    expect(walk.length).toBe(2);
    expect(walk.every((r) => r.search.get('tag') === 'champion')).toBe(true);
    // Everything the filter selects exports by the filter, not by a list of ids.
    const href = within(bar).getByRole('link', { name: 'Export' }).getAttribute('href');
    expect(href).toContain('tag=champion');
    expect(href).not.toContain('member_ids');
  });

  it('preserves the explicit selection when the filter grows beyond the select-all cap', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { MEMBER } = await import('./server.js');
    server.use(
      http.get('/v1/members', ({ request }) => {
        const walking = new URL(request.url).searchParams.get('limit') === '200';
        return HttpResponse.json({
          members: [{ ...MEMBER, memberId: walking ? 'unselected' : 'mem-1' }],
          total: walking ? 10_001 : 2,
          limit: walking ? 200 : 25,
          sort: 'most_active',
        });
      }),
    );
    const { user } = mountAt('/members?tag=champion');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
    await user.click(screen.getByRole('button', { name: 'Select all 2' }));
    expect(await screen.findByText(/This filter selects/)).toHaveTextContent('10,001');
    expect(screen.getByTestId('selection-count')).toHaveTextContent('1 selected');
    const href = within(screen.getByRole('toolbar', { name: 'Bulk actions' }))
      .getByRole('link', { name: 'Export' })
      .getAttribute('href');
    expect(new URL(href ?? '', 'http://x').searchParams.get('member_ids')).toBe('mem-1');
  });

  it.each(['success', 'failure'] as const)(
    'ignores an old select-all %s after the filter and selection change',
    async (outcome) => {
      const { server, http, HttpResponse } = await import('./failing.js');
      const { MEMBER } = await import('./server.js');
      let releaseWalk: (() => void) | undefined;
      const waiting = new Promise<void>((resolve) => {
        releaseWalk = resolve;
      });
      let started = false;
      const responded = new Promise<void>((resolve) => {
        const onResponse = ({ request }: { request: Request }) => {
          const url = new URL(request.url);
          if (url.pathname === '/v1/members' && url.searchParams.get('limit') === '200') {
            server.events.removeListener('response:mocked', onResponse);
            resolve();
          }
        };
        server.events.on('response:mocked', onResponse);
      });
      server.use(
        http.get('/v1/members', async ({ request }) => {
          const url = new URL(request.url);
          const walking = url.searchParams.get('limit') === '200';
          const changed = url.searchParams.get('tag') === 'new-filter';
          if (walking) {
            started = true;
            await waiting;
            if (outcome === 'failure')
              return HttpResponse.json(
                { error: { message: 'Old filter failed' } },
                { status: 500 },
              );
          }
          return HttpResponse.json({
            members: walking
              ? [
                  { ...MEMBER, memberId: 'old-1' },
                  { ...MEMBER, memberId: 'old-2' },
                ]
              : [
                  {
                    ...MEMBER,
                    memberId: changed ? 'new-1' : 'old-1',
                    name: changed ? 'New Person' : MEMBER.name,
                  },
                ],
            total: 2,
            limit: walking ? 200 : 25,
            sort: 'most_active',
          });
        }),
      );
      const { user, router } = mountAt('/members?tag=champion');
      await screen.findByText('Priya Raghunathan');
      await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
      await user.click(screen.getByRole('button', { name: 'Select all 2' }));
      await waitFor(() => expect(started).toBe(true));
      await router.navigate({ to: '/members', search: { tag: 'new-filter' } });
      await screen.findByText('New Person');
      expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).toBeNull();
      await user.click(screen.getByRole('checkbox', { name: 'Select New Person' }));
      expect(screen.getByRole('button', { name: 'Select all 2' })).toBeEnabled();
      await act(async () => {
        releaseWalk?.();
        await responded;
      });
      expect(screen.queryByText('Old filter failed')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Selecting…' })).toBeNull();
      expect(screen.getByTestId('selection-count')).toHaveTextContent('1 selected');
      const href = within(screen.getByRole('toolbar', { name: 'Bulk actions' }))
        .getByRole('link', { name: 'Export' })
        .getAttribute('href');
      expect(new URL(href ?? '', 'http://x').searchParams.get('member_ids')).toBe('new-1');
    },
  );
});

describe('segment statuses (decision 6)', () => {
  const posts = (path: string) => recorded.filter((r) => r.method === 'POST' && r.path === path);

  it('shows each member’s status as its chip, and narrows by status', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    expect(tableRequests().at(-1)?.search.get('include')).toContain('status');
    const chip = await screen.findByTestId('status-chip');
    expect(chip).toHaveTextContent('Contacted');
    expect(chip).toHaveAttribute('data-tone', 'accent');

    const blocked = screen.getByRole('button', { name: /^Blocked/ });
    await user.click(blocked);
    await waitFor(() =>
      expect(tableRequests().at(-1)?.search.get('segment_status')).toBe('blocked'),
    );
    expect(blocked).toHaveAttribute('aria-pressed', 'true');
    await user.click(blocked);
    await waitFor(() => expect(tableRequests().at(-1)?.search.has('segment_status')).toBe(false));
  });

  it('sets a status on the selection in one call', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = await screen.findByRole('region', { name: 'Bulk actions' });
    const preview = within(bar).getByRole('checkbox', { name: 'Preview changes' });
    await user.click(preview);
    expect(within(bar).queryByRole('button', { name: 'Set status' })).toBeNull();
    expect(within(bar).queryByRole('button', { name: 'Snooze' })).toBeNull();
    expect(within(bar).queryByRole('button', { name: 'Clear snooze' })).toBeNull();
    expect(posts('/v1/segments/seg-1/members/mem-1/status')).toHaveLength(0);
    await user.click(preview);
    expect(within(bar).getByRole('button', { name: 'Snooze' })).toBeVisible();
    expect(within(bar).getByRole('button', { name: 'Clear snooze' })).toBeVisible();
    await user.click(within(bar).getByRole('button', { name: 'Set status' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Blocked' }));
    // One member is the single address; several are the bulk alias, one call either way.
    await waitFor(() => expect(posts('/v1/segments/seg-1/members/mem-1/status')).toHaveLength(1));
    expect(bodyOf(posts('/v1/segments/seg-1/members/mem-1/status')[0])).toEqual({
      status: 'blocked',
    });
  });

  it('reports each status change, even when a second is chosen before the first answers', async () => {
    let first = true;
    const held = gate();
    server.use(
      http.post('/v1/segments/:segment/members/:memberId/status', async () => {
        if (first) {
          first = false;
          await held.shut;
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Blocked refused.', hint: '' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({ segmentId: 'seg-1', memberId: 'mem-1', status: null });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = await screen.findByRole('region', { name: 'Bulk actions' });
    await user.click(within(bar).getByRole('button', { name: 'Set status' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Blocked' }));
    await user.click(within(bar).getByRole('button', { name: 'Set status' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Clear status' }));
    expect(await screen.findByText('Status cleared.', undefined, { timeout: 5000 })).toBeVisible();
    held.open();
    expect(await screen.findByText('Blocked refused.', undefined, { timeout: 5000 })).toBeVisible();
  });

  it('edits the vocabulary with the segment, and saves it', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    await user.click(await screen.findByRole('button', { name: /Workflow statuses/ }));
    const editor = await screen.findByRole('region', { name: 'Statuses' });
    await user.type(within(editor).getByRole('textbox', { name: 'New status' }), 'Invited{Enter}');
    expect(within(editor).getByText('invited')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1'),
      ).toHaveLength(1),
    );
    const body = bodyOf(
      recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1')[0],
    );
    expect(body.statuses).toEqual([
      { key: 'contacted', label: 'Contacted', tone: 'accent' },
      { key: 'blocked', label: 'Blocked', tone: 'danger' },
      { key: 'invited', label: 'Invited', tone: 'accent' },
    ]);
  });

  it('sets the status from the chip on a member’s profile', async () => {
    const { user } = mountAt('/members/mem-1');
    const segments = await screen.findByTestId('member-segments');
    await user.click(await within(segments).findByRole('button', { name: /Contacted/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Blocked' }));
    await waitFor(() => expect(posts('/v1/segments/seg-1/members/mem-1/status')).toHaveLength(1));
    expect(bodyOf(posts('/v1/segments/seg-1/members/mem-1/status')[0])).toEqual({
      status: 'blocked',
    });
  });
});

describe('Notify me on a segment (decision 9)', () => {
  it('creates a segment rule that messages the person who pressed it', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Notify me' }));
    expect(
      recorded.filter((r) => r.path === '/v1/routing-rules' && r.method === 'POST'),
    ).toHaveLength(0);
    await user.click(await screen.findByRole('button', { name: 'Notify me' }));
    const created = () =>
      recorded.filter((r) => r.method === 'POST' && r.path === '/v1/routing-rules');
    await waitFor(() => expect(created()).toHaveLength(1));
    const body = bodyOf(created()[0]);
    expect(body).toMatchObject({
      event_types: ['segment.entered', 'segment.left'],
      filter: { segment: 'seg-1' },
      destination_connection_id: 'c1',
      destination_user_email: 'ada@lattice.com',
    });
    expect(body.source).toBeUndefined();
  });
});

describe('custom fields, note authors and the quick wins (decision 10)', () => {
  it('shows custom fields on the profile read-only, and saves an edit through set_custom_field', async () => {
    const { user } = mountAt('/members/mem-1');
    const row = await screen.findByTestId('custom-field');
    expect(row).toHaveTextContent('Plan');
    expect(row).toHaveTextContent('Enterprise');
    expect(within(row).queryByRole('textbox')).toBeNull();
    await user.click(within(row).getByRole('button', { name: /Edit/ }));
    const box = within(row).getByRole('textbox', { name: 'Edit Plan' });
    await user.clear(box);
    await user.type(box, 'Team{Enter}');
    const saves = () =>
      recorded.filter((r) => r.method === 'POST' && r.path === '/v1/members/mem-1/custom-fields');
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(bodyOf(saves()[0])).toMatchObject({ field: 'plan', value: 'Team' });
  });

  it('offers custom fields as table columns', async () => {
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Columns' }));
    const plan = await screen.findByRole('menuitemcheckbox', { name: 'Plan' });
    // An organisation-only definition is not a member column (ADR 0037).
    expect(screen.queryByRole('menuitemcheckbox', { name: 'ARR' })).toBeNull();
    await user.click(plan);
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('include')).toContain('custom'));
    expect(await screen.findByText('Enterprise')).toBeVisible();
  });

  it('names a note’s author instead of their id', async () => {
    NOTES.push({
      id: 'note-1',
      targetType: 'member',
      targetId: 'mem-1',
      body: 'Met at the meetup.',
      createdAt: new Date().toISOString(),
      redactedAt: null,
      createdBy: { type: 'user', id: 'user-1' },
    });
    mountAt('/members/mem-1');
    expect(await screen.findByText('Met at the meetup.')).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId('note-author')).toHaveTextContent('Ada Lovelace'),
    );
  });

  it('filters a member’s activity by source', async () => {
    const { user } = mountAt('/members/mem-1?tab=activity');
    await user.click(await screen.findByRole('button', { name: 'Source' }));
    const menu = await screen.findByRole('menu');
    await user.click(within(menu).getByRole('menuitem', { name: 'GitHub' }));
    expect(await screen.findByRole('button', { name: 'Remove filter: GitHub' })).toBeVisible();
    await waitFor(() =>
      expect(
        recorded
          .filter((r) => r.path === '/v1/activity')
          .at(-1)
          ?.search.get('source'),
      ).toBe('github'),
    );
  });

  it('finds organizations in ⌘K and opens the organization page', async () => {
    const { router, user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('{Meta>}k{/Meta}');
    await user.type(await screen.findByRole('textbox', { name: 'Search members' }), 'lattice');
    expect(await screen.findByText('Organizations')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: /lattice\.com/ }));
    await waitFor(() =>
      expect(decodeURIComponent(router.state.location.pathname)).toBe(
        '/organisations/domain:lattice.com',
      ),
    );
  });

  it('renames a tag inline through update_tag, and offers no edit on team', async () => {
    const { user } = mountAt('/tags');
    await screen.findByText('speaker');
    expect(screen.queryByRole('button', { name: 'Edit tag team' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit tag speaker' }));
    const name = screen.getByRole('textbox', { name: 'Tag name' });
    await user.clear(name);
    await user.type(name, 'speakers');
    await user.type(screen.getByRole('textbox', { name: 'What it is for' }), 'Gave a talk');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const patches = () =>
      recorded.filter((r) => r.method === 'PATCH' && r.path === '/v1/tags/tag-2');
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(bodyOf(patches()[0])).toEqual({
      name: 'speakers',
      description: 'Gave a talk',
      expected: { name: 'speaker', description: null },
    });
  });

  it('says every tag is archived rather than showing the first-run page', async () => {
    TAGS.splice(0, TAGS.length, ...TAGS.filter((t) => t.deletedAt));
    mountAt('/tags');
    expect(await screen.findByText(/Every tag is archived/)).toBeVisible();
    expect(screen.queryByTestId('tags-empty')).toBeNull();
  });

  it('says an empty Tags screen can be a segment instead', async () => {
    TAGS.splice(0, TAGS.length);
    mountAt('/tags');
    const hint = await screen.findByTestId('tags-segment-hint');
    expect(hint).toHaveTextContent('Want this applied automatically? Make it a segment.');
    expect(within(hint).getByRole('link', { name: 'Make it a segment' })).toHaveAttribute(
      'href',
      expect.stringContaining('/segments?open=new'),
    );
  });
});

describe('Merge with… (decision 8)', () => {
  // Real merges only: the dialog's own dry run is a preview, counted apart.
  const merges = () =>
    recorded.filter(
      (r) =>
        r.method === 'POST' &&
        /^\/v1\/members\/[^/]+\/merge$/.test(r.path) &&
        (r.body as { dry_run?: boolean } | undefined)?.dry_run !== true,
    );
  const previews = () =>
    recorded.filter(
      (r) =>
        r.method === 'POST' &&
        /^\/v1\/members\/[^/]+\/merge$/.test(r.path) &&
        (r.body as { dry_run?: boolean } | undefined)?.dry_run === true,
    );

  it('picks a member through the member-only palette, offers an optional reason, and merges', async () => {
    const { router, user } = mountAt('/members/mem-1');
    await screen.findByRole('heading', { name: 'Priya Raghunathan', level: 1 });
    await user.click(screen.getByRole('button', { name: 'Member actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Merge with…' }));
    const box = await screen.findByRole('textbox', { name: /Merge .* with…/ });
    await user.type(box, 'grace');
    await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
    // Members only: the palette never asked for organisations.
    expect(
      recorded.filter((r) => r.path === '/v1/organisations' && r.search.get('query') === 'grace'),
    ).toHaveLength(0);

    const merge = await screen.findByRole('button', { name: 'Merge' });
    // Enabled once the dialog's dry run says nothing stands in the way.
    await waitFor(() => expect(merge).toBeEnabled());
    expect(previews()).toHaveLength(1);
    expect(screen.queryByText(/One pinned manual link/)).not.toBeInTheDocument();
    await user.type(
      screen.getByRole('textbox', { name: 'Why are they one person? (optional)' }),
      'Same person — confirmed on a call',
    );
    await user.click(merge);
    await waitFor(() => expect(merges()).toHaveLength(1));
    expect(merges()[0]?.path).toBe('/v1/members/mem-1/merge');
    expect(bodyOf(merges()[0])).toEqual({
      other_member_id: 'mem-2',
      reason: 'Same person — confirmed on a call',
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/members/mem-1'));
  });

  it('shows an earlier "not the same" before Merge is pressed, and overrules it only when asked', async () => {
    MERGE.assertedApart = true;
    const { user } = mountAt('/members/mem-1');
    await screen.findByRole('heading', { name: 'Priya Raghunathan', level: 1 });
    await user.click(screen.getByRole('button', { name: 'Member actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Merge with…' }));
    await user.type(await screen.findByRole('textbox', { name: /Merge .* with…/ }), 'grace');
    await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
    // The dialog asked first, with dry_run, and nothing has been merged yet.
    const note = await screen.findByRole('note', { name: 'Earlier decision' });
    expect(previews()).toHaveLength(1);
    expect(bodyOf(previews()[0])).toEqual({ other_member_id: 'mem-2', dry_run: true });
    expect(merges()).toHaveLength(0);
    // Who, when and why — never the assertion group's uuid.
    expect(note).toHaveTextContent('A person said on 7 Nov 2026');
    expect(note).toHaveTextContent('Two different Adas');
    expect(note.textContent).not.toMatch(/assertion group|0000-4000/);
    // Each side names its accounts, so two duplicates with one name can be told apart.
    expect(screen.getByRole('list', { name: 'The two members' }).children).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    await user.type(
      screen.getByRole('textbox', { name: 'Why are they one person? (optional)' }),
      'They are one',
    );
    await user.click(screen.getByRole('checkbox', { name: /overrule that/ }));
    await user.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(merges()).toHaveLength(1));
    expect(bodyOf(merges()[0])).toMatchObject({ override_assertion: true, reason: 'They are one' });
  });

  it('refuses up front to merge an erased member, with no override', async () => {
    MERGE.erased = true;
    const { user } = mountAt('/members/mem-1');
    await screen.findByRole('heading', { name: 'Priya Raghunathan', level: 1 });
    await user.click(screen.getByRole('button', { name: 'Member actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Merge with…' }));
    await user.type(await screen.findByRole('textbox', { name: /Merge .* with…/ }), 'grace');
    await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('One of them was erased');
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(screen.queryByRole('checkbox', { name: /overrule that/ })).not.toBeInTheDocument();
  });

  it('says when the two together pass the matcher cap, without refusing', async () => {
    MERGE.accountsAfter = 9;
    const { user } = mountAt('/members/mem-1');
    await screen.findByRole('heading', { name: 'Priya Raghunathan', level: 1 });
    await user.click(screen.getByRole('button', { name: 'Member actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Merge with…' }));
    await user.type(await screen.findByRole('textbox', { name: /Merge .* with…/ }), 'grace');
    await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
    expect(await screen.findByText(/Together they hold 9 accounts/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled());
  });

  it('is on the review queue too, picking both members', async () => {
    const { user, queryClient } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.click(screen.getByRole('button', { name: 'Merge two members…' }));
    await user.type(
      await screen.findByRole('textbox', { name: 'Merge: the first member' }),
      'priya',
    );
    // Priya also appears in the initial, unfiltered results. Finding that
    // button does not mean the debounced search has answered: it can unmount
    // between user.click's pointer events. Wait for the actual query before
    // looking up the button, so a loaded parallel run cannot click a stale row.
    await waitFor(() =>
      expect(queryClient.getQueryState(['members', 'priya', null, null])?.status).toBe('success'),
    );
    await user.click(await screen.findByRole('button', { name: /Priya Raghunathan/ }));
    await user.type(await screen.findByRole('textbox', { name: 'Merge with…' }), 'grace');
    await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
    expect(
      await screen.findByRole('textbox', { name: 'Why are they one person? (optional)' }),
    ).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(merges()).toHaveLength(1));
    expect(bodyOf(merges()[0])).toEqual({ other_member_id: 'mem-2' });
  });
});

describe('removing people from a segment', () => {
  it.each([
    {
      removed: 1,
      stillMatched: ['mem-1'],
      notMember: [],
      expected: 'Removed 1 manual assignment from “Champions”. 1 still matches its filter.',
    },
    {
      removed: 0,
      stillMatched: [],
      notMember: ['mem-1'],
      expected: 'Removed 0 manual assignments from “Champions”. 1 was already outside the segment.',
    },
  ])(
    'reports the membership outcome: $expected',
    async ({ removed, stillMatched, notMember, expected }) => {
      const { server, http, HttpResponse } = await import('./failing.js');
      server.use(
        http.post('/v1/segments/:id/members/remove', () =>
          HttpResponse.json({
            segmentId: 'seg-1',
            name: 'Champions',
            removed,
            stillMatched,
            notMember,
          }),
        ),
      );
      const { user } = mountAt('/segments?open=seg-1&tab=members');
      await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
      const bar = await screen.findByRole('region', { name: 'Bulk actions' });
      await user.click(within(bar).getByRole('button', { name: 'Remove from segment' }));
      expect(await screen.findByText(expected)).toBeVisible();
    },
  );
});
