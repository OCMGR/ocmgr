import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, expect, it } from 'vitest';
import { useTagOrganisation } from '../src/api/queries/organisations.js';
import { deferredResponse, mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(() => reset());

it('refreshes saved set counts and open membership after an organization tag changes', async () => {
  const id = '018f0000-0000-7000-8000-000000000001';
  const organisationId = '018f0000-0000-7000-8000-000000000002';
  let tagged = false;
  const currentSet = () => ({
    id,
    name: 'Champions',
    description: '',
    filter: { field: 'organisation.tags', op: 'any_of', value: ['champion'] },
    definitionVersion: 1,
    evaluatedAt: '2026-10-24T00:00:00.000Z',
    organisationCount: tagged ? 1 : 0,
  });
  server.use(
    http.get('/v1/organisation-sets', () =>
      HttpResponse.json({ sets: [currentSet()], nextCursor: null }),
    ),
    http.get('/v1/organisation-sets/:id', () =>
      HttpResponse.json({
        set: currentSet(),
        organisations: tagged
          ? [{ organisationId, name: 'Acme', enteredAt: '2026-10-24T00:00:00.000Z' }]
          : [],
        nextCursor: null,
      }),
    ),
    http.post('/v1/organisations/:id/tags', () => {
      tagged = true;
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user, queryClient } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitem', { name: 'Saved sets' }));
  await user.click(await screen.findByRole('button', { name: 'View Champions' }));
  await screen.findByText('No organizations in this set.');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const write = renderHook(useTagOrganisation, { wrapper });
  await act(async () => {
    await write.result.current.mutateAsync({ organisation: organisationId, tag: 'champion' });
  });
  await screen.findByText('Champions · 1 organization');
  await screen.findByRole('link', { name: 'Acme' });
});
it('requires a fresh preview before saving and offers editing saved organization filters', async () => {
  const id = '018f0000-0000-7000-8000-000000000001';
  const filter = { field: 'organisation.members', op: 'gte', value: 3 };
  const set = {
    id,
    name: 'Growing',
    description: '',
    filter,
    definitionVersion: 1,
    evaluatedAt: null,
    organisationCount: 2,
  };
  const saved: unknown[] = [];
  server.use(
    http.get('/v1/organisation-sets', () => HttpResponse.json({ sets: [set], nextCursor: null })),
    http.post('/v1/organisation-sets/preview', () =>
      HttpResponse.json({ count: 2, organisationIds: [], sampled: false }),
    ),
    http.patch('/v1/organisation-sets/:id', async ({ request }) => {
      saved.push(await request.json());
      return HttpResponse.json(set);
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitem', { name: 'Saved sets' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Growing' }));
  const region = within(screen.getByRole('region', { name: 'Organization sets' }));
  expect(region.getByRole('button', { name: 'Save set' })).toBeDisabled();
  await user.click(region.getByRole('button', { name: 'Preview set' }));
  await region.findByText('2 organizations match.');
  expect(region.getByRole('button', { name: 'Save set' })).toBeEnabled();
  const count = region.getByRole('spinbutton');
  await user.clear(count);
  await user.type(count, '5');
  expect(region.getByRole('button', { name: 'Save set' })).toBeDisabled();
  await user.click(region.getByRole('button', { name: 'Preview set' }));
  await region.findByText('2 organizations match.');
  await user.click(region.getByRole('button', { name: 'Save set' }));
  await region.findByText('Organization set saved.');
  expect(saved).toEqual([{ expected: { filter }, filter: { all: [{ ...filter, value: 5 }] } }]);
});

it.each(['Acme', undefined])(
  'reads membership pages, refreshes and archives a saved set (name %s)',
  async (name) => {
    const id = '018f0000-0000-7000-8000-000000000001';
    const organisationId = '018f0000-0000-7000-8000-000000000002';
    const set = {
      id,
      name: 'Growing',
      description: '',
      filter: { field: 'organisation.members', op: 'gte', value: 3 },
      definitionVersion: 1,
      evaluatedAt: null,
      organisationCount: 1,
    };
    let archived = false;
    let refreshes = 0;
    const cursors: (string | null)[] = [];
    server.use(
      http.get('/v1/organisation-sets', () =>
        HttpResponse.json({ sets: archived ? [] : [set], nextCursor: null }),
      ),
      http.get('/v1/organisation-sets/:id', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        return HttpResponse.json({
          set,
          organisations: cursor
            ? []
            : [
                {
                  organisationId,
                  ...(name ? { name } : {}),
                  enteredAt: '2026-10-17T00:00:00.000Z',
                },
              ],
          nextCursor: cursor ? null : organisationId,
        });
      }),
      http.post('/v1/organisation-sets/:id/refresh', () => {
        refreshes++;
        return HttpResponse.json({ set, entered: 0, left: 0 });
      }),
      http.delete('/v1/organisation-sets/:id', () => {
        archived = true;
        return HttpResponse.json({ deleted: true });
      }),
    );
    const { user } = mountAt('/organisations');
    await user.click(await screen.findByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitem', { name: 'Saved sets' }));
    await user.click(await screen.findByRole('button', { name: 'View Growing' }));
    expect(
      await screen.findByRole('link', { name: name ?? 'Unnamed organization' }),
    ).toHaveAttribute('href', `/organisations/${organisationId}`);
    await user.click(screen.getByRole('button', { name: 'More organizations' }));
    await screen.findByText('No organizations in this set.');
    expect(cursors).toContain(organisationId);
    await user.click(screen.getByRole('button', { name: 'Refresh Growing' }));
    await screen.findByText('Organization set refreshed.');
    expect(refreshes).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Archive Growing' }));
    await screen.findByText('No organization sets yet.');
    expect(screen.queryByRole('region', { name: 'Set membership' })).not.toBeInTheDocument();
  },
);

it('keeps the next set and its preview when an earlier save finishes', async () => {
  const hold = deferredResponse();
  const sets = ['North', 'South'].map((name, i) => ({
    id: `018f0000-0000-7000-8000-00000000010${i}`,
    name,
    filter: { field: 'organisation.members', op: 'gte', value: 3 + i },
    organisationCount: 2,
  }));
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisation-sets', () => HttpResponse.json({ sets, nextCursor: null })),
    http.post('/v1/organisation-sets/preview', () =>
      HttpResponse.json({ count: 2, organisationIds: [], sampled: false }),
    ),
    http.patch('/v1/organisation-sets/:id', async ({ params, request }) => {
      writes.push({ id: params.id, body: await request.json() });
      await hold.promise;
      return HttpResponse.json(sets.find((s) => s.id === params.id));
    }),
  );
  const { user, queryClient } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitem', { name: 'Saved sets' }));
  const region = within(await screen.findByRole('region', { name: 'Organization sets' }));
  async function preview() {
    await user.click(region.getByRole('button', { name: 'Preview set' }));
    await region.findByText('2 organizations match.');
  }
  await user.click(await region.findByRole('button', { name: 'Edit North' }));
  await preview();
  const save = region.getByRole('button', { name: 'Save set' });
  try {
    await user.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    await user.click(region.getByRole('button', { name: 'Edit South' }));
    await user.type(region.getByLabelText('Set name'), ' East');
    await preview();
  } finally {
    hold.resolve();
  }
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(region.getByLabelText('Set name')).toHaveValue('South East');
  expect(region.queryByText('Organization set saved.')).toBeNull();
  await user.click(save);
  await waitFor(() =>
    expect(writes[1]).toMatchObject({ id: sets[1]?.id, body: { name: 'South East' } }),
  );
});

it('refreshes an open edit after the set has scrolled off the current page', async () => {
  const id = '018f0000-0000-7000-8000-000000000001';
  const set = {
    id,
    name: 'Growing',
    organisationCount: 2,
    filter: { field: 'organisation.members', op: 'gte', value: 3 },
  };
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisation-sets', ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.has('cursor')
          ? { sets: [] }
          : { sets: [set], nextCursor: 'next' },
      ),
    ),
    http.get('/v1/organisation-sets/:id', () => HttpResponse.json({ set, organisations: [] })),
    http.post('/v1/organisation-sets/preview', () => HttpResponse.json({ count: 2 })),
    http.patch('/v1/organisation-sets/:id', async ({ request }) => {
      writes.push(await request.json());
      if (writes.length === 1) {
        set.name = 'Remote';
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Changed name' } },
          { status: 409 },
        );
      }
      set.name = 'Mine';
      return HttpResponse.json(set);
    }),
  );
  const { user } = mountAt('/organisations');
  const click = async (name: string) => user.click(await screen.findByRole('button', { name }));
  await click('Community');
  await user.click(await screen.findByRole('menuitem', { name: 'Saved sets' }));
  await click('Edit Growing');
  await click('More sets');
  await screen.findByText('No organization sets yet.');
  const name = screen.getByLabelText('Set name');
  await user.clear(name);
  await user.type(name, 'Mine');
  await click('Preview set');
  await screen.findByText('2 organizations match.');
  await click('Save set');
  const reset = await screen.findByRole('button', { name: /Reset conflicting edits/ });
  expect(name).toHaveValue('Mine');
  await user.click(reset);
  expect(name).toHaveValue('Remote');
  await user.clear(name);
  await user.type(name, 'Mine');
  await click('Save set');
  await screen.findByText('Organization set saved.');
  expect(writes).toEqual([
    { name: 'Mine', expected: { name: 'Growing' } },
    { name: 'Mine', expected: { name: 'Remote' } },
  ]);
});
