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

const acme = {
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
  aliases: [],
  people: [],
  peopleTotal: 2,
  limit: 1,
};

it('checks the key shape before asking to confirm', async () => {
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisations/:id', () => HttpResponse.json(acme)),
    http.post('/v1/organisations/aliases', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.io?tab=about');
  await user.click(await screen.findByRole('button', { name: 'Alias…' }));
  const field = await screen.findByRole('combobox', { name: 'Alternate organization key' });
  await user.type(field, 'acme.com');
  await user.click(screen.getByRole('button', { name: 'Add alias' }));
  expect(await screen.findByText('Enter a key like domain:acme.io or github:acme.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Alias company' })).toBeNull();
  await user.clear(field);
  await user.type(field, 'domain:acme.com');
  expect(screen.queryByText('Enter a key like domain:acme.io or github:acme.')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add alias' }));
  await user.click(screen.getByRole('button', { name: 'Alias company' }));
  await waitFor(() =>
    expect(writes).toEqual([{ canonical: 'domain:acme.io', alias: 'domain:acme.com' }]),
  );
});

// QA 2026-12-13 #6: editing after a failed save resent the confirmed old value.
it('asks again after an edit following a failed save, and says why in words', async () => {
  const writes: { alias: string }[] = [];
  server.use(
    http.get('/v1/organisations/:id', () => HttpResponse.json(acme)),
    http.post('/v1/organisations/aliases', async ({ request }) => {
      const body = (await request.json()) as { alias: string };
      writes.push(body);
      if (body.alias === 'domain:acme.co')
        return HttpResponse.json(
          {
            error: {
              code: 'USAGE',
              message: 'alias: already linked to another canonical key',
              hint: 'Check the request against GET /openapi.json.',
            },
          },
          { status: 400 },
        );
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user } = mountAt('/organisations/domain:acme.io?tab=about');
  await user.click(await screen.findByRole('button', { name: 'Alias…' }));
  const field = await screen.findByRole('combobox', { name: 'Alternate organization key' });
  await user.type(field, 'domain:acme.co');
  await user.click(screen.getByRole('button', { name: 'Add alias' }));
  await user.click(screen.getByRole('button', { name: 'Alias company' }));
  expect(
    await screen.findByText('That key is already an alias of another organization.'),
  ).toBeVisible();
  expect(screen.queryByText(/openapi\.json/)).toBeNull();
  await user.type(field, 'm');
  // The edit withdraws the confirmation and the stale error.
  expect(screen.queryByRole('button', { name: 'Alias company' })).toBeNull();
  expect(screen.queryByText('That key is already an alias of another organization.')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add alias' }));
  expect(screen.getByText('domain:acme.com will count as Acme.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Alias company' }));
  await waitFor(() =>
    expect(writes.map((w) => w.alias)).toEqual(['domain:acme.co', 'domain:acme.com']),
  );
});
