/**
 * Tracked links (ADR 0046), on the promises the screen makes.
 *
 * 1. **Absent while OCMGR_LINKS is off**: no sidebar item, as Billing.
 * 2. **The list is cards that copy**: the short link, where it goes, clicks.
 * 3. **A custom slug is checked as it is typed**: available, taken with a
 *    suggestion one click away, reserved with the reason; the shuffle goes
 *    back to the server's random slug, which is not sent at all.
 * 4. **Archive asks first**, and the QR dialog downloads both formats.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_KEY } from '../src/api/session-cache.js';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, recorded, reset, STATS, server, setAuth, WORKSPACES } from './server.js';

const HOSTS = [
  { host: 'mtup.to', kind: 'pool' },
  { host: 'goto.community', kind: 'pool' },
  { host: 'go.lattice.dev', kind: 'custom' },
  { host: 'app.ocmgr.test', kind: 'instance' },
];

const LINK = {
  id: '11111111-1111-4111-8111-111111111111',
  host: 'goto.community',
  hostKind: 'pool',
  slug: 'october-issue',
  url: 'https://goto.community/october-issue',
  qrUrl: 'https://goto.community/october-issue/q',
  targetUrl: 'https://lattice.dev/newsletter/2026-10',
  hasIcon: false,
  finalUrl: 'https://lattice.dev/newsletter/2026-10?utm_source=newsletter',
  channel: 'newsletter',
  source: 'newsletter',
  campaign: null,
  content: null,
  utm: {
    source: 'newsletter',
    medium: 'newsletter',
    campaign: null,
    content: 'k3f9qx2',
    term: null,
  },
  utmPolicy: 'append',
  passClickToken: false,
  communityEventId: null,
  note: 'Top of the October issue\nsecond line',
  slugs: [],
  counts: { clicks: 1284, uniqueClicks: 1010, scans: 12, conversions: 0 },
  createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  updatedAt: new Date().toISOString(),
  archivedAt: null,
};

function linksOn(enabled = true) {
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({ ...STATS, trackedLinks: { enabled, hosts: enabled ? HOSTS : [] } }),
    ),
  );
}

const record = async (request: Request) => {
  const url = new URL(request.url);
  recorded.push({
    method: request.method,
    path: url.pathname,
    search: url.searchParams,
    ...(request.method === 'GET' ? {} : { body: await request.clone().json() }),
  });
};

function linkRoutes(links: Record<string, unknown>[] = [LINK]) {
  server.use(
    http.get('/v1/tracked-links/slug-availability', async ({ request }) => {
      await record(request);
      const url = new URL(request.url);
      const slug = url.searchParams.get('slug') ?? '';
      const host = url.searchParams.get('host');
      if (slug === 'berlin')
        return HttpResponse.json({
          host,
          slug,
          answer: 'taken',
          reason: 'Held by another link on this host, current or retired.',
          suggestions: ['berlin-2026', 'berlin-meetup'],
        });
      if (slug === 'paypal-login')
        return HttpResponse.json({
          host,
          slug,
          answer: 'reserved',
          reason: 'Reserved: it names an account, payment or brand page.',
          suggestions: [],
        });
      return HttpResponse.json({ host, slug, answer: 'available', suggestions: [] });
    }),
    http.get('/v1/tracked-links', async ({ request }) => {
      await record(request);
      return HttpResponse.json({ links, nextCursor: null });
    }),
    http.post('/v1/tracked-links', async ({ request }) => {
      await record(request);
      return HttpResponse.json(
        { ...LINK, id: '22222222-2222-4222-8222-222222222222' },
        { status: 201 },
      );
    }),
    http.post('/v1/tracked-links/:id/archive', async ({ request }) => {
      await record(request);
      return HttpResponse.json({ ...LINK, archivedAt: new Date().toISOString() });
    }),
    http.get('/v1/tracked-links/:id/qr', async ({ request }) => {
      await record(request);
      const format = new URL(request.url).searchParams.get('format');
      return HttpResponse.json({
        id: LINK.id,
        format,
        mime_type: format === 'png' ? 'image/png' : 'image/svg+xml',
        size: 1024,
        color: '#000000',
        encodes: LINK.qrUrl,
        data: format === 'png' ? btoa('png-bytes') : '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    }),
    http.get('/v1/tracked-links/:id', async ({ request }) => {
      await record(request);
      return HttpResponse.json(LINK);
    }),
  );
}

beforeEach(() => {
  reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the sidebar', () => {
  it('has no Links item while tracked links are off', async () => {
    linksOn(false);
    mountAt('/tags');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    await within(nav).findByRole('link', { name: 'Tags' });
    expect(within(nav).queryByRole('link', { name: 'Links' })).toBeNull();
  });

  it('has a Links item when they are on', async () => {
    linksOn();
    linkRoutes();
    mountAt('/tags');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    expect(await within(nav).findByRole('link', { name: 'Links' })).toHaveAttribute(
      'href',
      '/links',
    );
  });
});

it.each(['current screen', 'workspace switch', 'unmount'])(
  'downloads one-time recipient tokens only in the requesting screen (%s)',
  async (boundary) => {
    linksOn();
    linkRoutes();
    setAuth({ workspaces: WORKSPACES });
    const { promise, resolve } = deferredResponse();
    const token = 'synthetic-recipient-token';
    server.use(
      http.post('/v1/tracked-links/:id/recipients', async () => {
        await promise;
        return HttpResponse.json({
          recipients: 1,
          csv: `member_id,url\nmember,https://goto.community/test?r=${token}\n`,
        });
      }),
    );
    const create = vi.fn((_blob: Blob) => 'blob:recipients');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
        static override revokeObjectURL = vi.fn();
      },
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { user, queryClient, reload, unmount } = mountAt(`/links/${LINK.id}`);
    try {
      const segment = await screen.findByLabelText('Segment');
      await user.selectOptions(
        segment,
        await within(segment).findByRole('option', { name: /Champions/ }),
      );
      await user.click(screen.getByRole('button', { name: 'Download CSV' }));
      const [mint] = queryClient.getMutationCache().getAll();
      expect(mint?.state.status).toBe('pending');
      if (boundary === 'workspace switch') {
        setAuth({ activeWorkspaceId: 'ws-2' });
        await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
        expect(reload).toHaveBeenCalledOnce();
      } else if (boundary === 'unmount') unmount();
      resolve();
      await waitFor(() => expect(mint?.state.data).toEqual({ recipients: 1 }));
      if (boundary === 'workspace switch')
        expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
      if (boundary === 'current screen') {
        expect(create).toHaveBeenCalledOnce();
        expect(await create.mock.calls[0]?.[0].text()).toContain(token);
        expect(click).toHaveBeenCalledOnce();
      } else {
        expect(create).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
      }
    } finally {
      resolve();
      vi.unstubAllGlobals();
    }
  },
);

describe('the list', () => {
  it('shows copy feedback when the browser has no clipboard API', async () => {
    linksOn();
    linkRoutes();
    const { user } = mountAt('/links');
    const card = await screen.findByTestId('link-card');
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard);
    await user.click(
      within(card).getByRole('button', { name: 'Copy goto.community/october-issue' }),
    );
    expect(await screen.findByText('Could not copy. Select the text and copy it.')).toBeVisible();
  });

  it('shows each link as a card and copies the short link', async () => {
    linksOn();
    linkRoutes();
    const { user } = mountAt('/links');
    const card = await screen.findByTestId('link-card');
    expect(
      within(card).getByRole('link', { name: 'goto.community/october-issue' }),
    ).toHaveAttribute('href', `/links/${LINK.id}`);
    expect(card).toHaveTextContent('lattice.dev/newsletter/2026-10');
    expect(card).toHaveTextContent('Top of the October issue');
    expect(card).not.toHaveTextContent('second line');
    expect(card).toHaveTextContent('1,284');
    expect(card).toHaveTextContent('Newsletter');
    await user.click(
      within(card).getByRole('button', { name: 'Copy goto.community/october-issue' }),
    );
    expect(await navigator.clipboard.readText()).toBe(LINK.url);
  });

  it("shows the target's stored favicon from this instance, and its letter without one", async () => {
    linksOn();
    linkRoutes([
      { ...LINK, hasIcon: true },
      {
        ...LINK,
        id: '22222222-2222-4222-8222-222222222222',
        slug: 'docs-home',
        url: 'https://goto.community/docs-home',
        targetUrl: 'https://www.docs.example/start',
      },
    ]);
    mountAt('/links');
    const [withIcon, withoutIcon] = await screen.findAllByTestId('link-icon');
    if (!withIcon || !withoutIcon) throw new Error('missing link icons');
    const image = withIcon.querySelector('img');
    if (!image) throw new Error('missing favicon');
    // Our own route, never a third-party favicon service.
    expect(new URL(image.src).origin).toBe(window.location.origin);
    expect(new URL(image.src).pathname).toBe(`/v1/tracked-links/${LINK.id}/icon`);
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(withoutIcon.querySelector('img')).toBeNull();
    expect(withoutIcon).toHaveTextContent('d');
    // A failed load falls back to the letter.
    fireEvent.error(image);
    expect(withIcon.querySelector('img')).toBeNull();
    expect(withIcon).toHaveTextContent('l');
  });

  it('explains links and how to start when there are none', async () => {
    linksOn();
    linkRoutes([]);
    const { user, router } = mountAt('/links');
    const empty = await screen.findByTestId('links-empty');
    expect(
      within(empty).getByRole('heading', { name: 'Know who came from each link you share' }),
    ).toBeVisible();
    expect(within(empty).getByRole('link', { name: 'Read the Links guide' })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/links',
    );
    // The header keeps its add, as an outline beside the page's one primary.
    expect(screen.getByRole('button', { name: 'Create link' })).toBeVisible();
    await user.click(within(empty).getByRole('button', { name: 'Create your first link' }));
    expect(router.state.location.search).toMatchObject({ new: true });
  });

  it('waits for the archive and keeps it reachable with no active links', async () => {
    linksOn();
    const started = deferredResponse();
    const reply = deferredResponse();
    server.use(
      http.get('/v1/tracked-links', async ({ request }) => {
        if (!new URL(request.url).searchParams.has('include_archived'))
          return HttpResponse.json({ links: [], nextCursor: null });
        started.resolve();
        await reply.promise;
        return HttpResponse.json({
          links: [{ ...LINK, archivedAt: LINK.updatedAt }],
          nextCursor: null,
        });
      }),
    );
    const { user } = mountAt('/links');
    await started.promise;
    expect(screen.queryByTestId('links-empty')).toBeNull();
    reply.resolve();
    expect(await screen.findByTestId('links-none')).toHaveTextContent(
      'Every link is archived. Turn on Show archived to see them.',
    );
    await user.click(screen.getByRole('button', { name: 'Show archived' }));
    expect(await screen.findByTestId('link-card')).toHaveTextContent('october-issue');
  });

  it('keeps the search field and no-match line for an empty link search', async () => {
    linksOn();
    server.use(
      http.get('/v1/tracked-links', ({ request }) =>
        HttpResponse.json({
          links: new URL(request.url).searchParams.has('query') ? [] : [LINK],
          nextCursor: null,
        }),
      ),
    );
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    const box = screen.getByRole('searchbox', { name: 'Search links' });
    await user.type(box, 'missing');
    expect(await screen.findByTestId('links-none')).toHaveTextContent('No link matches “missing”.');
    expect(box).toHaveFocus();
    expect(screen.queryByTestId('links-empty')).toBeNull();
  });

  it('keeps editing a link that stops matching the search during a conflict', async () => {
    linksOn();
    linkRoutes();
    let campaign = 'October';
    const sent: unknown[] = [];
    server.use(
      http.get('/v1/tracked-links', ({ request }) => {
        const query = new URL(request.url).searchParams.get('query') ?? '';
        return HttpResponse.json({
          links: campaign.includes(query) ? [{ ...LINK, campaign }] : [],
        });
      }),
      http.get('/v1/tracked-links/:id', () => HttpResponse.json({ ...LINK, campaign })),
      http.patch('/v1/tracked-links/:id', async ({ request }) => {
        sent.push(await request.json());
        if (sent.length === 1) {
          campaign = 'November';
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Review campaign' } },
            { status: 409 },
          );
        }
        campaign = 'December';
        return HttpResponse.json({ ...LINK, campaign });
      }),
    );
    const { user, queryClient } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.type(screen.getByRole('searchbox', { name: 'Search links' }), 'October');
    await waitFor(() =>
      expect(queryClient.getQueryData(['tracked-links', 'October', false])).toBeDefined(),
    );
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit link' }));
    const field = dialog.getByLabelText('Campaign');
    const save = dialog.getByRole('button', { name: 'Save' });
    fireEvent.change(field, { target: { value: 'December' } });
    await user.click(save);
    const reset = await dialog.findByRole('button', { name: /Reset conflicting edits/ });
    expect(field).toHaveValue('December');
    await user.click(reset);
    expect(field).toHaveValue('November');
    fireEvent.change(field, { target: { value: 'December' } });
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit link' })).toBeNull());
    expect(sent).toEqual(
      ['October', 'November'].map((base) => ({
        id: LINK.id,
        campaign: 'December',
        expected: { campaign: base },
      })),
    );
  });

  it('keeps paging available when an empty links page has a continuation', async () => {
    linksOn();
    server.use(
      http.get('/v1/tracked-links', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.has('cursor')
            ? { links: [LINK], nextCursor: null }
            : { links: [], nextCursor: 'next' },
        ),
      ),
    );
    const { user } = mountAt('/links');
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByTestId('link-card')).toHaveTextContent('october-issue');
    expect(screen.queryByTestId('links-empty')).toBeNull();
  });

  it('keeps one line when the archive is empty', async () => {
    linksOn();
    linkRoutes([]);
    mountAt('/links?archived=true');
    expect(await screen.findByTestId('links-none')).toHaveTextContent('No links yet.');
    expect(screen.queryByTestId('links-empty')).toBeNull();
  });

  it('asks before archiving, then archives', async () => {
    linksOn();
    linkRoutes();
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Archive goto.community/october-issue?',
    });
    expect(recorded.some((r) => r.path.endsWith('/archive'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Archive' }));
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.path === `/v1/tracked-links/${LINK.id}/archive`),
      ).toHaveLength(1),
    );
  });

  it('downloads the QR code as SVG and PNG from the QR dialog', async () => {
    linksOn();
    linkRoutes();
    const created = vi.fn((_blob: Blob) => 'blob:qr');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: created });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'QR code' }));
    const dialog = await screen.findByRole('dialog', { name: 'goto.community/october-issue' });
    expect(await within(dialog).findByRole('img', { name: /QR code for/ })).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Download SVG' }));
    await waitFor(() => expect(names).toEqual(['goto.community-october-issue-qr.svg']));
    await user.click(within(dialog).getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(names).toHaveLength(2));
    expect(names[1]).toBe('goto.community-october-issue-qr.png');
    expect(created.mock.calls.map(([blob]) => blob.type)).toEqual(['image/svg+xml', 'image/png']);
    expect(
      recorded.filter((r) => r.path.endsWith('/qr')).map((r) => r.search.get('format')),
    ).toEqual(expect.arrayContaining(['svg', 'png']));
    expect(within(dialog).getByRole('button', { name: 'Copy link' })).toBeVisible();
  });
});

it('discards a draft note and open editor when navigating directly to a cached link', async () => {
  linksOn();
  linkRoutes();
  const other = {
    ...LINK,
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'other',
    url: 'https://goto.community/other',
  };
  server.use(http.get(`/v1/tracked-links/${other.id}`, () => HttpResponse.json(other)));
  const { user, router, queryClient } = mountAt(`/links/${LINK.id}`);
  const note = await screen.findByRole('textbox', { name: 'Note' });
  await user.clear(note);
  await user.type(note, 'First link draft');
  await user.click(screen.getByRole('button', { name: /^Edit$/ }));
  expect(screen.getByRole('dialog')).toBeVisible();
  queryClient.setQueryDefaults(['tracked-link', other.id], { gcTime: Infinity });
  queryClient.setQueryData(['tracked-link', other.id], other);
  await router.navigate({ to: '/links/$id', params: { id: other.id } });
  await screen.findByRole('heading', { name: 'goto.community/other' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue(other.note);
});

describe('the create dialog', () => {
  const open = async () => {
    linksOn();
    linkRoutes();
    const mounted = mountAt('/links?new=true');
    const dialog = await screen.findByRole('dialog', { name: 'New link' });
    // The default domain is goto.community, ahead of the other pool hosts.
    await waitFor(() =>
      expect(within(dialog).getByRole('combobox', { name: 'Domain' })).toHaveValue(
        'goto.community',
      ),
    );
    return { ...mounted, dialog };
  };

  it('lists pool hosts first with goto.community as the default, then custom, then the instance', async () => {
    const { dialog } = await open();
    const options = within(within(dialog).getByRole('combobox', { name: 'Domain' })).getAllByRole(
      'option',
    );
    expect(options.map((o) => o.textContent)).toEqual([
      'goto.community',
      'mtup.to',
      'go.lattice.dev',
      'app.ocmgr.test',
    ]);
  });

  it('says a free custom slug is available and creates the link with it', async () => {
    const { user, dialog } = await open();
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Destination URL' }),
      'https://lattice.dev/rsvp',
    );
    await user.type(within(dialog).getByRole('textbox', { name: 'Slug' }), 'berlin-dec');
    await waitFor(() =>
      expect(within(dialog).getByTestId('slug-status')).toHaveTextContent('Available'),
    );
    expect(
      within(dialog).getByRole('img', { name: 'QR code for https://goto.community/berlin-dec/q' }),
    ).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(recorded.some((r) => r.method === 'POST')).toBe(true));
    const post = recorded.find((r) => r.method === 'POST' && r.path === '/v1/tracked-links');
    expect(bodyOf(post)).toEqual({
      target_url: 'https://lattice.dev/rsvp',
      channel: 'newsletter',
      host: 'goto.community',
      slug: 'berlin-dec',
    });
  });

  it('says a taken slug is taken and offers a suggestion that fills the field', async () => {
    const { user, dialog } = await open();
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Destination URL' }),
      'https://lattice.dev/rsvp',
    );
    const slug = within(dialog).getByRole('textbox', { name: 'Slug' });
    await user.type(slug, 'berlin');
    const status = within(dialog).getByTestId('slug-status');
    await waitFor(() => expect(status).toHaveTextContent('Taken'));
    expect(within(dialog).getByRole('button', { name: 'Create link' })).toBeDisabled();
    expect(within(dialog).queryByRole('img', { name: /QR code for/ })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'berlin-2026' }));
    expect(slug).toHaveValue('berlin-2026');
    await waitFor(() =>
      expect(within(dialog).getByTestId('slug-status')).toHaveTextContent('Available'),
    );
  });

  it('says why a reserved slug is not allowed', async () => {
    const { user, dialog } = await open();
    await user.type(within(dialog).getByRole('textbox', { name: 'Slug' }), 'paypal-login');
    await waitFor(() =>
      expect(within(dialog).getByTestId('slug-status')).toHaveTextContent(
        'Reservedit names an account, payment or brand page.',
      ),
    );
  });

  it('shuffles back to a random slug, which is left to the server', async () => {
    const { user, dialog } = await open();
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Destination URL' }),
      'https://lattice.dev/rsvp',
    );
    const slug = within(dialog).getByRole('textbox', { name: 'Slug' });
    await user.type(slug, 'berlin');
    await waitFor(() =>
      expect(within(dialog).getByTestId('slug-status')).toHaveTextContent('Taken'),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Use a random slug' }));
    expect(slug).toHaveValue('');
    expect(within(dialog).queryByTestId('slug-status')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(recorded.some((r) => r.method === 'POST')).toBe(true));
    const post = recorded.find((r) => r.method === 'POST' && r.path === '/v1/tracked-links');
    expect(bodyOf(post)).not.toHaveProperty('slug');
  });

  it('keeps the instance host on random slugs', async () => {
    const { user, dialog } = await open();
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Domain' }),
      'app.ocmgr.test',
    );
    expect(within(dialog).getByRole('textbox', { name: 'Slug' })).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Use a random slug' })).toBeNull();
  });
});

describe('duplicating a link', () => {
  const SOURCE = {
    ...LINK,
    campaign: 'October issue',
    content: 'Header banner',
    communityEventId: '33333333-3333-4333-8333-333333333333',
    passClickToken: true,
    utm: { ...LINK.utm, term: 'agents' },
  };

  it('lets the new destination determine the event when duplicating to another URL', async () => {
    linksOn();
    linkRoutes([SOURCE]);
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate link' });
    const target = within(dialog).getByRole('textbox', { name: 'Destination URL' });
    await user.clear(target);
    await user.type(target, 'https://lattice.dev/events/new');
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    const created = () =>
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/tracked-links');
    await waitFor(() => expect(created()).toBeDefined());
    expect(bodyOf(created())).toMatchObject({ target_url: 'https://lattice.dev/events/new' });
    expect(bodyOf(created())).not.toHaveProperty('event_id');
  });

  it('opens a new link with the same values and a fresh slug, and keeps what the dialog does not show', async () => {
    linksOn();
    linkRoutes([SOURCE]);
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate link' });
    expect(within(dialog).getByRole('textbox', { name: 'Destination URL' })).toHaveValue(
      SOURCE.targetUrl,
    );
    expect(within(dialog).getByRole('textbox', { name: 'Slug' })).toHaveValue('');
    expect(within(dialog).getByRole('textbox', { name: 'Campaign' })).toHaveValue('October issue');
    // The usual tweak: the same link, another channel.
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Channel' }), 'social');
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/tracked-links')).toBe(
        true,
      ),
    );
    const post = recorded.find((r) => r.method === 'POST' && r.path === '/v1/tracked-links');
    expect(bodyOf(post)).toEqual({
      target_url: SOURCE.targetUrl,
      channel: 'social',
      host: 'goto.community',
      campaign: 'October issue',
      note: SOURCE.note,
      content: 'Header banner',
      utm_term: 'agents',
      event_id: SOURCE.communityEventId,
      utm_policy: 'append',
      pass_click_token: true,
    });
    // Never the old slug, and no source or medium that only followed the old channel.
    expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('keeps a source and medium somebody set by hand', async () => {
    linksOn();
    linkRoutes([
      {
        ...LINK,
        source: 'meetup-badge',
        utm: { ...LINK.utm, source: 'meetup-badge', medium: 'print' },
      },
    ]);
    const { user } = mountAt('/links');
    await screen.findByTestId('link-card');
    await user.click(
      screen.getByRole('button', { name: 'Actions for goto.community/october-issue' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate link' });
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/tracked-links')).toBe(
        true,
      ),
    );
    const post = recorded.find((r) => r.method === 'POST' && r.path === '/v1/tracked-links');
    expect(bodyOf(post)).toMatchObject({ source: 'meetup-badge', utm_medium: 'print' });
  });

  it('is offered on the link page, archived or not', async () => {
    linksOn();
    linkRoutes();
    server.use(
      http.get('/v1/tracked-links/:id', () =>
        HttpResponse.json({ ...LINK, archivedAt: new Date().toISOString() }),
      ),
    );
    const { user } = mountAt(`/links/${LINK.id}`);
    await user.click(await screen.findByRole('button', { name: 'Duplicate' }));
    expect(await screen.findByRole('dialog', { name: 'Duplicate link' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });
});

describe('tracked link edits during a refresh', () => {
  function open(note = LINK.note) {
    linksOn();
    linkRoutes();
    const current = { ...LINK, note };
    const writes: unknown[] = [];
    server.use(
      http.get('/v1/tracked-links/:id', () => HttpResponse.json(current)),
      http.patch('/v1/tracked-links/:id', async ({ request }) => {
        const body = await request.json();
        writes.push(body);
        return HttpResponse.json(Object.assign(current, body));
      }),
    );
    const mounted = mountAt(`/links/${current.id}`);
    const refresh = async () => {
      current.note = 'New team note';
      current.channel = 'docs';
      current.counts = { ...current.counts, clicks: 1285 };
      await act(async () =>
        mounted.queryClient.refetchQueries({ queryKey: ['tracked-link', current.id] }),
      );
      await screen.findByText('1,285');
    };
    return { ...mounted, writes, refresh };
  }

  it('sends only the edited campaign after a note and channel refresh', async () => {
    const { user, writes, refresh } = open();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit link' }));
    await user.type(dialog.getByLabelText('Campaign'), 'Spring');
    await refresh();
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(writes).toEqual([{ id: LINK.id, campaign: 'Spring', expected: { campaign: null } }]),
    );
  });
  it('warns about a concurrent change to the same field and keeps the local edit', async () => {
    const { user, refresh } = open();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit link' }));
    const channel = dialog.getByLabelText('Channel');
    await user.selectOptions(channel, 'social');
    await refresh();
    expect(channel).toHaveValue('social');
    expect(dialog.getByRole('alert')).toHaveTextContent('changed elsewhere');
    await user.selectOptions(channel, 'docs');
    expect(dialog.queryByRole('alert')).toBeNull();
  });
  it('leaves indentation on an untouched note when editing the channel', async () => {
    const { user, writes } = open('  Top line\nSecond line\n');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit link' }));
    await user.selectOptions(dialog.getByLabelText('Channel'), 'docs');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(writes).toEqual([
        { id: LINK.id, channel: 'docs', expected: { channel: 'newsletter' } },
      ]),
    );
  });
  it('keeps an inline note draft through a refresh and cancels to the latest note', async () => {
    const { user, refresh } = open();
    const note = await screen.findByRole('textbox', { name: 'Note' });
    fireEvent.change(note, { target: { value: 'Draft\nsecond line' } });
    await refresh();
    expect(note).toHaveValue('Draft\nsecond line');
    expect(screen.getByRole('alert')).toHaveTextContent(/note changed/i);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(note).toHaveValue('New team note');
    expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull();
  });
});
