import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, MEMBER, recorded, reset, server } from './server.js';

beforeEach(reset);

it.each(['only', 'true', 'community'])(
  'preserves the %s Members scope and filter while previewing segment membership',
  async (scope) => {
    const { user, router } = mountAt(
      `/members?source=github${scope === 'community' ? '' : `&team=${scope}`}`,
    );
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Save as segment' }));
    await screen.findByTestId('preview-count');
    const search = router.state.location.search as { team?: boolean | 'only' };
    expect(search.team).toBe(scope === 'community' ? undefined : scope === 'only' ? 'only' : true);
    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/segments/preview')).toBe(true));
    const body = bodyOf(recorded.find((r) => r.path === '/v1/segments/preview'));
    expect(body).toEqual({
      filter:
        scope === 'true'
          ? { all: [{ field: 'contact.sources', op: 'any_of', value: ['github'] }] }
          : {
              all: [
                { field: 'contact.is_team', op: 'is', value: scope === 'only' },
                { field: 'contact.sources', op: 'any_of', value: ['github'] },
              ],
            },
      team: scope !== 'community',
    });
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('142'));
  },
);

it('announces a failed single-page refresh and retries while retaining the previous rows', async () => {
  const { user, queryClient } = mountAt('/members');
  await screen.findByText('Priya Raghunathan');
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'Unavailable' } }, { status: 503 }),
    ),
  );
  await act(() => queryClient.invalidateQueries({ queryKey: ['members-table'] }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Showing previous results');
  expect(screen.getByText('Priya Raghunathan')).toBeVisible();
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [{ ...MEMBER, name: 'Updated person' }],
        total: 1,
        limit: 25,
      }),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Updated person')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps long source chips within their budget beside a visible tag', async () => {
  const rect = HTMLElement.prototype.getBoundingClientRect;
  const widths: Record<string, number> = { Discourse: 76, 'Stack Overflow': 90, 'CSV import': 70 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.hasAttribute('data-source-list')
      ? 184
      : this.hasAttribute('data-source-measure')
        ? (widths[this.textContent ?? ''] ?? 24)
        : undefined;
    return { ...rect.call(this), ...(width === undefined ? {} : { width, right: width }) };
  });
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [
          {
            ...MEMBER,
            accounts: ['discourse', 'stackoverflow', 'csv'].map((source) => ({
              source,
              handle: source,
            })),
          },
        ],
        total: 1,
        limit: 25,
      }),
    ),
  );
  mountAt('/members');
  const row = (await screen.findByText('Priya Raghunathan')).closest('tr') as HTMLElement;
  expect(within(row).getByRole('link', { name: 'champion' })).toBeVisible();
  expect(
    within(row)
      .getAllByText('+2')
      .find((element) => !element.closest('[aria-hidden="true"]')),
  ).toBeVisible();
  expect(
    within(row)
      .getAllByText('Stack Overflow')
      .every((element) => element.closest('[aria-hidden="true"]')),
  ).toBe(true);
});

it('keeps terminal hints out of the alert and explains database failures in a linked tooltip', async () => {
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json(
        {
          error: {
            code: 'DATABASE',
            message: 'migrations_missing',
            hint: 'The database has not been migrated. Run `ocmgr migrate`.',
          },
        },
        { status: 503 },
      ),
    ),
  );
  const { user } = mountAt('/members');
  const alert = await screen.findByRole('alert');
  expect(alert).not.toHaveTextContent('ocmgr migrate');
  expect(alert).not.toHaveTextContent('migrations_missing');
  await user.hover(within(alert).getByText("The database isn't answering."));
  const tip = await screen.findByRole('dialog');
  expect(tip).toHaveTextContent(
    'Ask your instance owner to check database setup and availability.',
  );
  expect(within(tip).getByRole('link')).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/self-hosting/doctor',
  );
  expect(tip).not.toHaveTextContent('ocmgr migrate');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
});

it('replaces the legacy Members sidebar views with the screen chips', async () => {
  mountAt('/members');
  await screen.findByText('Priya Raghunathan');
  const nav = screen.getByRole('navigation', { name: 'Sections' });
  for (const name of ['Seen in 90 days', 'New this month', 'Not seen in 30 days'])
    expect(within(nav).queryByRole('link', { name })).toBeNull();
  expect(screen.getByRole('radio', { name: /Active 90d/ })).toBeVisible();
});

// QA 2026-12-13 #12: an unknown segment read as "Something went wrong" with a Retry that cannot work.
it('says a segment named in the address is gone, and clears just that filter', async () => {
  const missing = '00000000-0000-4000-8000-00000000dead';
  const notFound = () =>
    HttpResponse.json(
      { error: { code: 'NOT_FOUND', message: `segment ${missing} not found` } },
      { status: 404 },
    );
  server.use(
    http.get('/v1/members', ({ request }) =>
      new URL(request.url).searchParams.get('segment') === missing ? notFound() : undefined,
    ),
    http.get('/v1/segments/:id', ({ params }) => (params.id === missing ? notFound() : undefined)),
  );
  const { user, router } = mountAt(`/members?segment=${missing}&source=github`);
  expect(
    await screen.findByText("This segment isn't in this workspace. It may have been deleted."),
  ).toBeVisible();
  expect(screen.queryByText(/Something went wrong/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Clear segment filter' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ source: 'github' }));
  expect(await screen.findByText('Priya Raghunathan')).toBeVisible();
});
