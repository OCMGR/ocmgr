import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(reset);

it('keeps masked data visible when a read-only reveal is refused', async () => {
  server.use(
    http.get('/v1/members/:id', ({ request }) => {
      const fields = new URL(request.url).searchParams.get('fields')?.split(',') ?? [];
      if (fields.includes('emails'))
        return HttpResponse.json(
          { error: { code: 'FORBIDDEN', message: 'fields=emails needs the write scope' } },
          { status: 403 },
        );
      return HttpResponse.json({
        ...MEMBER,
        emails: ['p***@lattice.com'],
        provenance: [{ field: 'email', value: ['p***@lattice.com'], sentence: 'Slack, verified' }],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByText('p***@lattice.com')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Correct email' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Show addresses' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('write scope');
  expect(screen.getByText('p***@lattice.com')).toBeVisible();
  expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
});

it('keeps the profile reveal control focused through both address reads', async () => {
  const { user } = mountAt('/members/mem-1');
  const button = await screen.findByRole('button', { name: 'Show addresses' });
  button.focus();
  await user.keyboard('{Enter}');
  await screen.findByText('priya.raghunathan@lattice.com');
  expect(screen.getByRole('button', { name: 'Hide addresses' })).toHaveFocus();
  await user.keyboard('{Enter}');
  await screen.findByText('p***@lattice.com');
  expect(screen.getByRole('button', { name: 'Show addresses' })).toHaveFocus();
});

it('drops revealed addresses when navigating away and back, including the shared query cache', async () => {
  const { user, router, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await screen.findByText('priya.raghunathan@lattice.com');
  expect(JSON.stringify(queryClient.getQueriesData({ queryKey: ['member'] }))).not.toContain(
    'priya.raghunathan@lattice.com',
  );
  await router.navigate({ to: '/members' });
  await router.navigate({ to: '/members/$id', params: { id: 'mem-1' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show addresses' })).toBeVisible());
  expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
  expect(screen.getByText('p***@lattice.com')).toBeVisible();
});

it('keeps HubSpot addresses under the same reveal and hide control', async () => {
  server.use(
    http.get('/v1/crm', ({ request }) =>
      HttpResponse.json({
        records: [
          {
            id: 'crm-1',
            objectType: 'contact',
            externalId: '123',
            source: 'hubspot',
            fetchedAt: '2026-10-01T00:00:00Z',
            data: {
              properties: {
                email:
                  new URL(request.url).searchParams.get('unmask') === 'emails'
                    ? 'private@hubspot.com'
                    : 'p***@hubspot.com',
              },
              propertySources: {},
              companyIds: [],
              missingProperties: [],
            },
          },
        ],
      }),
    ),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByText('Show HubSpot fields'));
  expect(await screen.findByText('p***@hubspot.com')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Show addresses' }));
  expect(await screen.findByText('private@hubspot.com')).toBeVisible();
  expect(JSON.stringify(queryClient.getQueriesData({ queryKey: ['crm-facts'] }))).not.toContain(
    'private@hubspot.com',
  );
  await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
  expect(screen.queryByText('private@hubspot.com')).toBeNull();
  expect(await screen.findByText('p***@hubspot.com')).toBeVisible();
  const opener = screen.getByText('View 1 HubSpot field');
  await user.click(opener);
  const details = () => within(screen.getByRole('dialog', { name: 'HubSpot fields' }));
  await user.click(details().getByRole('button', { name: 'Show addresses' }));
  await waitFor(() => expect(details().getByText('private@hubspot.com')).toBeVisible());
  await user.click(details().getByRole('button', { name: 'Hide addresses' }));
  expect(screen.queryByText('private@hubspot.com')).toBeNull();
  expect(await details().findByText('p***@hubspot.com')).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(opener).toHaveFocus();
  expect(JSON.stringify(queryClient.getQueriesData({ queryKey: ['crm-facts'] }))).not.toContain(
    'private@hubspot.com',
  );
});

it('requires reveal before editing masked custom values or profile text', async () => {
  server.use(
    http.get('/v1/members/:id', ({ request }) => {
      const revealed = new URL(request.url).searchParams
        .get('fields')
        ?.split(',')
        .includes('emails');
      const value = revealed ? 'grace.hopper@navy.mil' : 'g***@navy.mil';
      return HttpResponse.json({
        ...MEMBER,
        profile: { bio: `Contact ${value}` },
        provenance: [{ field: 'bio', value: [`Contact ${value}`] }],
        customFields: [{ key: 'contact', name: 'Contact', valueType: 'string', value }],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('Contact g***@navy.mil');
  expect(screen.queryByRole('button', { name: 'Edit Contact' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Correct bio' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Show addresses' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Contact' }));
  expect(screen.getByLabelText('Edit Contact')).toHaveValue('grace.hopper@navy.mil');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(screen.getByRole('button', { name: 'Correct bio' }));
  expect(screen.getByLabelText('New bio')).toHaveValue('Contact grace.hopper@navy.mil');
  await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
  expect(screen.queryByLabelText('New bio')).toBeNull();
  expect(screen.queryByLabelText('Edit Contact')).toBeNull();
});

it('refreshes a revealed profile after saving and after underlying member data changes', async () => {
  let plan = 'Enterprise';
  let address = 'private@example.com';
  server.use(
    http.get('/v1/members/:id', ({ request }) =>
      HttpResponse.json({
        ...MEMBER,
        emails: new URL(request.url).searchParams.get('fields')?.split(',').includes('emails')
          ? [address]
          : ['p***@example.com'],
        provenance: [
          {
            field: 'email',
            value: [
              new URL(request.url).searchParams.get('fields')?.split(',').includes('emails')
                ? address
                : 'p***@example.com',
            ],
          },
        ],
        customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: plan }],
      }),
    ),
    http.post('/v1/members/:id/custom-fields', async ({ request }) => {
      plan = ((await request.json()) as { value: string }).value;
      return HttpResponse.json({ memberId: 'mem-1', field: 'plan', value: plan });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await screen.findByText('private@example.com');
  await user.click(screen.getByRole('button', { name: 'Edit Plan' }));
  await user.clear(screen.getByLabelText('Edit Plan'));
  await user.type(screen.getByLabelText('Edit Plan'), 'Team');
  await user.click(
    within(screen.getByTestId('custom-field')).getByRole('button', { name: 'Save' }),
  );
  await waitFor(() => expect(screen.getByTestId('custom-field')).toHaveTextContent('Team'));
  plan = 'Community';
  await queryClient.invalidateQueries({ queryKey: ['member'] });
  await waitFor(() => expect(screen.getByTestId('custom-field')).toHaveTextContent('Community'));
  address = 'person@example.com';
  // The masked response is identical: refresh must track the read revision,
  // not just a change to the masked value or object identity.
  await queryClient.invalidateQueries({ queryKey: ['member'] });
  expect(await screen.findByText('person@example.com')).toBeVisible();
  expect(JSON.stringify(queryClient.getQueriesData({ queryKey: ['member'] }))).not.toContain(
    'private@example.com',
  );
});

it.each(['profile', 'custom'] as const)(
  'does not restore revealed %s text when its save finishes after Hide',
  async (kind) => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saving = false;
    let reads = 0;
    server.use(
      http.get('/v1/members/:id', ({ request }) => {
        reads++;
        const revealed = new URL(request.url).searchParams
          .get('fields')
          ?.split(',')
          .includes('emails');
        const value = `Contact ${revealed ? 'grace.hopper@navy.mil' : 'g***@navy.mil'}`;
        return HttpResponse.json({
          ...MEMBER,
          profile: { bio: value },
          provenance: [{ field: 'bio', value: [value] }],
          customFields: [
            {
              key: 'contact',
              name: revealed ? 'grace.hopper@navy.mil' : 'g***@navy.mil',
              valueType: 'string',
              value,
            },
          ],
        });
      }),
      http.post(
        kind === 'profile' ? '/v1/members/:id/fragments' : '/v1/members/:id/custom-fields',
        async () => {
          saving = true;
          await pending;
          return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
        },
      ),
    );
    const { user, container } = mountAt('/members/mem-1');
    await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
    await screen.findAllByText('Contact grace.hopper@navy.mil');
    if (kind === 'profile') await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.click(
      screen.getByRole('button', {
        name: kind === 'profile' ? 'Correct bio' : 'Edit grace.hopper@navy.mil',
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: kind === 'profile' ? 'Save correction' : 'Save',
      }),
    );
    await waitFor(() => expect(saving).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    release();
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(3));
    expect(container.textContent).not.toContain('grace.hopper@navy.mil');
  },
);

it('keeps keyboard focus on the sheet reveal control while unmasked HubSpot facts load', async () => {
  let release: () => void = () => {};
  const unmaskedHeld = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get('/v1/crm', async ({ request }) => {
      const unmasked = new URL(request.url).searchParams.get('unmask') === 'emails';
      if (unmasked) await unmaskedHeld;
      return HttpResponse.json({
        records: [
          {
            id: 'crm-1',
            objectType: 'contact',
            externalId: '123',
            source: 'hubspot',
            fetchedAt: '2026-10-01T00:00:00Z',
            data: {
              properties: {
                title: 'Director',
                email: unmasked ? 'private@hubspot.com' : 'p***@hubspot.com',
              },
              propertySources: {},
              companyIds: [],
              missingProperties: [],
            },
          },
        ],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByText('Show HubSpot fields'));
  await user.click(await screen.findByText('View all 2 HubSpot fields'));
  const details = within(screen.getByRole('dialog', { name: 'HubSpot fields' }));
  details.getByRole('button', { name: 'Show addresses' }).focus();
  await user.keyboard('{Enter}');
  const hide = await details.findByRole('button', { name: 'Hide addresses' });
  // While the unmasked read is in flight the masked facts stay on screen.
  expect(details.getByText('p***@hubspot.com')).toBeVisible();
  expect(details.getByText('Director')).toBeVisible();
  expect(hide).toHaveFocus();
  release();
  expect(await details.findByText('private@hubspot.com')).toBeVisible();
  expect(details.getByRole('button', { name: 'Hide addresses' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(await details.findByText('p***@hubspot.com')).toBeVisible();
  expect(details.queryByText('private@hubspot.com')).toBeNull();
  expect(details.getByRole('button', { name: 'Show addresses' })).toHaveFocus();
});
