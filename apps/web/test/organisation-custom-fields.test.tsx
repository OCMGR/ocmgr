import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { ORGANISATIONS, reset, server } from './server.js';

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
  );
});
it('keeps edits made while a custom field save is in flight', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received = false;
  server.use(
    http.post('/v1/organisations/:id/custom-fields', async () => {
      received = true;
      await pending;
      return HttpResponse.json({ organisationId: 'org-1' });
    }),
  );
  const { user, queryClient } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  await user.type(await screen.findByLabelText('Organization field'), 'plan');
  await user.type(screen.getByLabelText('Organization field value'), 'Enterprise');
  await user.click(screen.getByRole('button', { name: 'Save field' }));
  await waitFor(() => expect(received).toBe(true));
  await user.clear(screen.getByLabelText('Organization field value'));
  await user.type(screen.getByLabelText('Organization field value'), 'Team');
  release();
  await waitFor(() =>
    expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe('success'),
  );
  expect(screen.getByLabelText('Organization field')).toHaveValue('plan');
  expect(screen.getByLabelText('Organization field value')).toHaveValue('Team');
});

it.each([
  {
    label: 'Alternate organization key',
    route: '/v1/organisations/aliases',
    initial: 'domain:lattice.com',
    next: 'domain:lattice.io',
    button: 'Add alias',
  },
  {
    label: 'Tag this organization',
    route: '/v1/organisations/:id/tags',
    initial: 'customer',
    next: 'partner',
    button: undefined,
  },
])(
  'keeps a newer $label draft when an earlier save returns',
  async ({ label, route, initial, next, button }) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let received = false;
    server.use(
      http.post(route, async () => {
        received = true;
        await pending;
        return HttpResponse.json({ changed: true });
      }),
    );
    const { user, queryClient } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
    await screen.findByTestId('organisation-tags');
    if (button === undefined) {
      await user.click(
        within(screen.getByTestId('organisation-tags')).getByRole('button', { name: '+ tag' }),
      );
    }
    if (button) await user.click(screen.getByRole('button', { name: 'Alias…' }));
    await user.type(screen.getByLabelText(label), initial);
    if (button) {
      await user.click(screen.getByRole('button', { name: button }));
      await user.click(screen.getByRole('button', { name: 'Alias company' }));
    } else await user.keyboard('{Enter}');
    await waitFor(() => expect(received).toBe(true));
    await user.clear(screen.getByLabelText(label));
    await user.type(screen.getByLabelText(label), next);
    release();
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe('success'),
    );
    expect(screen.getByLabelText(label)).toHaveValue(next);
  },
);

it('discards company-specific drafts when navigating to another cached organization', async () => {
  const other = {
    ...ORGANISATIONS[0],
    id: 'org-2',
    key: 'domain:other.dev',
    name: 'Other Company',
    domain: 'other.dev',
    people: [],
    limit: 25,
  };
  server.use(
    http.get('/v1/organisations/:id', ({ params }) =>
      HttpResponse.json(
        params.id === other.key ? other : { ...ORGANISATIONS[0], people: [], limit: 25 },
      ),
    ),
  );
  const { user, router, queryClient } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  await user.type(await screen.findByLabelText('Organization field'), 'plan');
  await user.type(screen.getByLabelText('Organization field value'), 'Enterprise');
  await user.click(screen.getByRole('checkbox', { name: /Share definition with members/ }));
  await user.click(screen.getByRole('button', { name: 'Alias…' }));
  await user.type(screen.getByLabelText('Alternate organization key'), 'domain:lattice.com');
  await user.keyboard('{Escape}');
  await user.click(
    within(screen.getByTestId('organisation-tags')).getByRole('button', { name: '+ tag' }),
  );
  await user.type(screen.getByLabelText('Tag this organization'), 'customer');

  // A cached destination skips the loading frame that otherwise unmounts the editors.
  queryClient.setQueryData(['organisation', other.key, false], other);
  await router.navigate({
    to: '/organisations/$key',
    params: { key: other.key },
    search: { tab: 'about' },
  });
  await screen.findByRole('heading', { name: other.name, level: 1 });
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  expect(screen.getByLabelText('Organization field')).toHaveValue('');
  expect(screen.getByLabelText('Organization field value')).toHaveValue('');
  expect(screen.getByRole('checkbox', { name: /Share definition with members/ })).not.toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Alias…' }));
  expect(screen.getByLabelText('Alternate organization key')).toHaveValue('');
  await user.keyboard('{Escape}');
  expect(screen.queryByLabelText('Tag this organization')).toBeNull();
});

it('writes an organization custom field from About through its REST tool binding', async () => {
  let body: unknown;
  server.use(
    http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ organisationId: 'org-1' });
    }),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  await user.type(await screen.findByLabelText('Organization field'), 'plan');
  await user.type(screen.getByLabelText('Organization field value'), 'Enterprise');
  await user.click(screen.getByRole('button', { name: 'Save field' }));
  await waitFor(() =>
    expect(body).toEqual({ expected: { value: null }, field: 'plan', value: 'Enterprise' }),
  );
});

// An empty value is a clear (null), as on a member's row, not an empty string.
it('clears a field saved with an empty value', async () => {
  let body: unknown;
  server.use(
    http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ organisationId: 'org-1' });
    }),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  await user.type(await screen.findByLabelText('Organization field'), 'plan');
  await user.click(screen.getByRole('button', { name: 'Save field' }));
  await waitFor(() =>
    expect(body).toEqual({ expected: { value: null }, field: 'plan', value: null }),
  );
});

// "Share definition with members" applies to the field being saved. Clear
// must not send `subject: both`, which would promote an existing field.
it("clears a row without the form's share box, which belongs to the form", async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...ORGANISATIONS[0],
        people: [],
        limit: 25,
        customFields: [{ key: 'tier', name: 'Tier', valueType: 'string', value: 'Gold' }],
      }),
    ),
    http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ organisationId: 'org-1' });
    }),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  await user.click(await screen.findByRole('checkbox', { name: /Share definition with members/ }));
  await user.click(screen.getByRole('button', { name: 'Clear Tier' }));
  await waitFor(() =>
    expect(bodies).toEqual([{ expected: { value: 'Gold' }, field: 'tier', value: null }]),
  );
});

it('says so when tagging an organization is refused', async () => {
  server.use(
    http.post('/v1/organisations/:id/tags', () =>
      HttpResponse.json(
        { error: { code: 'PAYMENT_REQUIRED', message: 'This workspace’s plan has lapsed.' } },
        { status: 402 },
      ),
    ),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev');
  const tags = await screen.findByTestId('organisation-tags');
  await user.click(within(tags).getByRole('button', { name: '+ tag' }));
  await user.type(screen.getByRole('textbox', { name: 'Tag this organization' }), 'partner{Enter}');
  expect(await screen.findByText('This workspace’s plan has lapsed.')).toBeVisible();
});

it('keeps line breaks and scopes sharing to the edited field', async () => {
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...ORGANISATIONS[0],
        people: [],
        limit: 25,
        customFields: [{ key: 'tier', name: 'Tier', valueType: 'string', value: 'Core\nTeam' }],
      }),
    ),
    http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ organisationId: 'org-1' });
    }),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  const key = await screen.findByLabelText('Organization field');
  const value = screen.getByLabelText('Organization field value');
  const share = screen.getByLabelText('Share definition with members');
  const save = screen.getByRole('button', { name: 'Save field' });
  // Sharing can be ticked before the key is typed.
  await user.click(share);
  await user.type(key, 'region');
  expect(share).toBeChecked();
  await user.type(value, 'North');
  await user.click(save);
  await waitFor(() => expect(key).toHaveValue(''));
  expect(share).not.toBeChecked();
  await user.click(share);
  await user.click(screen.getByRole('button', { name: 'Edit Tier' }));
  expect(share).not.toBeChecked();
  await user.type(value, ' 3');
  await user.click(save);
  await waitFor(() =>
    expect(writes).toEqual([
      { expected: { value: null }, field: 'region', value: 'North', subject: 'both' },
      { expected: { value: 'Core\nTeam' }, field: 'tier', value: 'Core\nTeam 3' },
    ]),
  );
});

it('keeps a new field draft when someone else saves its first value', async () => {
  let created = false;
  let body: unknown;
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...ORGANISATIONS[0],
        people: [],
        limit: 25,
        customFields: created
          ? [{ key: 'tier', name: 'Tier', valueType: 'string', value: 'Gold' }]
          : [],
      }),
    ),
    http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
      body = await request.json();
      created = true;
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'Changed fields: value.' } },
        { status: 409 },
      );
    }),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.dev?tab=about');
  await user.click(await screen.findByRole('button', { name: 'More details' }));
  const value = await screen.findByLabelText('Organization field value');
  await user.type(value, 'Silver');
  await user.type(screen.getByLabelText('Organization field'), 'tier');
  await user.click(screen.getByRole('button', { name: 'Save field' }));
  const reset = await screen.findByRole('button', { name: 'Reset conflicting edits' });
  expect(body).toEqual({ field: 'tier', value: 'Silver', expected: { value: null } });
  expect(value).toHaveValue('Silver');
  await user.click(reset);
  expect(value).toHaveValue('Gold');
});
