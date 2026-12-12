import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

beforeEach(() => reset());
it('edits alternate company keys through the alias routes', async () => {
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        id: 'o1',
        key: 'domain:acme.io',
        kind: 'email_domain',
        name: 'Acme',
        domain: 'acme.io',
        members: 2,
        growth12w: 0,
        sources: {},
        activity90d: 0,
        tags: [],
        aliases: ['github:acme'],
        people: [],
        peopleTotal: 2,
        limit: 1,
      }),
    ),
    http.post('/v1/organisations/aliases', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ changed: true });
    }),
    http.post('/v1/organisations/aliases/remove', async ({ request }) => {
      writes.push({ remove: await request.json() });
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.io?tab=about');
  await user.click(await screen.findByRole('button', { name: 'Alias…' }));
  await user.type(
    await screen.findByRole('combobox', { name: 'Alternate organization key' }),
    'domain:acme.com',
  );
  await user.click(screen.getByRole('button', { name: 'Add alias' }));
  await user.click(screen.getByRole('button', { name: 'Alias company' }));
  await waitFor(() =>
    expect(writes).toContainEqual({ canonical: 'domain:acme.io', alias: 'domain:acme.com' }),
  );
  await user.click(screen.getByRole('button', { name: 'Remove' }));
  await user.click(screen.getByRole('button', { name: 'Remove alias' }));
  await waitFor(() =>
    expect(writes).toContainEqual({
      remove: { canonical: 'domain:acme.io', alias: 'github:acme' },
    }),
  );
});

// Both alias routes require admin, so a member must not be offered them.
it('shows a member the aliases without the controls that would be refused', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        id: 'o1',
        key: 'domain:acme.io',
        kind: 'email_domain',
        name: 'Acme',
        domain: 'acme.io',
        members: 2,
        growth12w: 0,
        sources: {},
        activity90d: 0,
        tags: [],
        aliases: ['github:acme'],
        people: [],
        peopleTotal: 2,
        limit: 1,
      }),
    ),
  );
  mountAt('/organisations/domain:acme.io?tab=about');
  expect(await screen.findByText('acme')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Alias…' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Alternate organization key' })).toBeNull();
});
