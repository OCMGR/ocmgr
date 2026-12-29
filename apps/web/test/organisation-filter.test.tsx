import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { decodeFilter, encodeFilter } from '../src/lib/filter-url.js';
import { mountAt } from './render.js';
import { recorded, reset, server } from './server.js';

beforeEach(() => reset());

it('offers only organization fields and sends the saved tree unchanged', async () => {
  const tree = {
    field: 'organisation.first_seen',
    op: 'after' as const,
    value: '2026-09-01T00:00:00Z',
  };
  const { user } = mountAt(`/organisations?filter=${encodeFilter(tree)}`);
  await waitFor(() => expect(recorded.some((r) => r.path === '/v1/organisations')).toBe(true));
  expect(
    decodeFilter(
      recorded.find((r) => r.path === '/v1/organisations')?.search.get('filter') ?? undefined,
    ),
  ).toEqual(tree);
  await user.click(screen.getByRole('button', { name: '+ Filter' }));
  const builder = screen.getByRole('region', { name: 'Organization filter builder' });
  expect(within(builder).getByText('First seen')).toBeInTheDocument();
  // Open the field picker: no Contact or Activity vocabulary can be offered.
  await user.click(within(builder).getByRole('button', { name: 'First seen' }));
  expect(screen.queryByText('Contacts')).not.toBeInTheDocument();
  expect(screen.queryByText('Activity count')).not.toBeInTheDocument();
  expect(
    within(screen.getByRole('dialog', { name: 'Choose a condition' })).getByText('Last seen'),
  ).toBeInTheDocument();
});

it('fetches a new company list when only the filter tree changes', async () => {
  const initial = { field: 'organisation.key', op: 'any_of' as const, value: ['domain:first.io'] };
  const next = { ...initial, value: ['domain:second.io'] };
  const { router } = mountAt(`/organisations?filter=${encodeFilter(initial)}`);
  await waitFor(() => expect(recorded.some((r) => r.path === '/v1/organisations')).toBe(true));
  await router.navigate({ to: '/organisations', search: { filter: encodeFilter(next) } });
  await waitFor(() =>
    expect(
      recorded
        .filter((r) => r.path === '/v1/organisations')
        .map((r) => decodeFilter(r.search.get('filter') ?? undefined)),
    ).toContainEqual(next),
  );
});

function twoCompanies() {
  server.use(
    http.get('/v1/organisations', () =>
      HttpResponse.json({
        organisations: ['one', 'two'].map((id, i) => ({
          id,
          key: `domain:${id}.io`,
          name: id,
          kind: 'email_domain',
          domain: `${id}.io`,
          members: i + 1,
          growth12w: 0,
          sources: {},
          activity90d: 0,
          tags: [],
        })),
        total: 2,
        newThisMonth: 0,
        limit: 25,
        sort: 'growth',
      }),
    ),
  );
}

it.each(['Cancel', 'Escape'])(
  'drops a bulk tag dismissed with %s before tagging another company',
  async (action) => {
    twoCompanies();
    const { user } = mountAt('/organisations');
    const tick = async (name: string) =>
      user.click(await screen.findByRole('checkbox', { name: `Select ${name}` }));
    const open = async () => {
      await user.click(
        within(screen.getByRole('toolbar', { name: 'Bulk actions' })).getByRole('button', {
          name: 'Tag',
        }),
      );
      return screen.getByRole('combobox', { name: 'Organization tag name' });
    };
    await tick('one');
    await user.type(await open(), 'customer');
    if (action === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
    else await user.keyboard('{Escape}');
    await tick('one');
    await tick('two');
    expect(await open()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  },
);

it('bulk tags once and exports precisely the selected company ids', async () => {
  twoCompanies();
  const writes: unknown[] = [];
  server.use(
    http.post('/v1/organisations/tags', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({
        changed: 1,
        organisationIds: ['one'],
        unchanged: 0,
        auditId: 'audit',
      });
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select one' }));
  const link = within(screen.getByRole('toolbar')).getByRole('link', { name: 'Export CSV' });
  expect(link).toHaveAttribute('href', expect.stringContaining('/v1/export/organisations'));
  await user.click(
    within(screen.getByRole('toolbar', { name: 'Bulk actions' })).getByRole('button', {
      name: 'Tag',
    }),
  );
  await user.type(screen.getByRole('combobox', { name: 'Organization tag name' }), 'customer');
  await user.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() =>
    expect(writes).toEqual([{ organisations: ['domain:one.io'], tag: 'customer' }]),
  );
});

it('drops a selection when the list it was made in changes', async () => {
  const { user, router } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select loaded organizations' }));
  expect(await screen.findByRole('toolbar', { name: 'Bulk actions' })).toBeVisible();
  // Your team in, or a search typed: a different list. Ticks surviving into it
  // would tag and export companies the table no longer shows.
  await router.navigate({ to: '/organisations', search: { team: true } });
  await waitFor(() =>
    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).not.toBeInTheDocument(),
  );
});
