import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { deferredResponse, mountAt, watchMutations } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(reset);

it('keeps the correction field bound to the submitted location component', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received: unknown;
  let country = 'IN';
  server.use(
    http.get('/v1/members/mem-1', () =>
      HttpResponse.json({
        ...MEMBER,
        profile: { location_city: 'Bengaluru', location_country: country },
        provenance: [{ field: 'location', value: ['Bengaluru', country], sentence: 'GitHub' }],
      }),
    ),
    http.post('/v1/members/mem-1/fragments', async ({ request }) => {
      received = await request.json();
      await pending;
      country = (received as { value: string }).value;
      return HttpResponse.json({ memberId: 'mem-1' });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(await screen.findByRole('button', { name: 'Correct location' }));
  await user.selectOptions(screen.getByLabelText('Field to correct'), 'location_country');
  await user.clear(screen.getByLabelText('New location'));
  await user.type(screen.getByLabelText('New location'), 'India');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await waitFor(() =>
    expect(received).toEqual({ source: 'manual', field: 'location_country', value: 'India' }),
  );
  try {
    await user.selectOptions(screen.getByLabelText('Field to correct'), 'location_city');
    expect(screen.getByLabelText('Field to correct')).toHaveValue('location_country');
  } finally {
    release();
  }
  expect(await screen.findByText('Bengaluru, India')).toBeVisible();
});

it.each(['correction', 'custom-field', 'activity'])(
  'does not let an old %s receipt close a new member draft',
  async (kind) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let submittedMember: unknown;
    const route =
      kind === 'correction'
        ? '/v1/members/:id/fragments'
        : kind === 'custom-field'
          ? '/v1/members/:id/custom-fields'
          : '/v1/sources/manual/push';
    server.use(
      http.get('/v1/members/:id', ({ params }) =>
        HttpResponse.json({
          ...MEMBER,
          memberId: params.id,
          name: params.id === 'mem-2' ? 'Second person' : MEMBER.name,
        }),
      ),
      http.post(route, async ({ request, params }) => {
        const body = (await request.json()) as { member_id?: string };
        submittedMember = body.member_id ?? params.id;
        await pending;
        return HttpResponse.json({ memberId: 'mem-1', inbound_event_id: 'receipt' });
      }),
    );
    const { user, router, queryClient } = mountAt(
      kind === 'activity' ? '/members/mem-1?tab=activity' : '/members/mem-1',
    );
    const opening =
      kind === 'correction'
        ? 'Correct title'
        : kind === 'custom-field'
          ? 'Edit Plan'
          : '+ Add activity';
    const label =
      kind === 'correction'
        ? 'New title'
        : kind === 'custom-field'
          ? 'Edit Plan'
          : 'Activity title';
    const submit =
      kind === 'correction' ? 'Save correction' : kind === 'custom-field' ? 'Save' : 'Add activity';
    if (kind === 'correction')
      await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.click(await screen.findByRole('button', { name: opening }));
    if (opening === '+ Add activity')
      await user.type(screen.getByLabelText('Activity type'), 'talk');
    await user.clear(screen.getByRole('textbox', { name: label }));
    await user.type(screen.getByRole('textbox', { name: label }), 'First submitted draft');
    await user.click(screen.getByRole('button', { name: submit }));
    await waitFor(() => expect(submittedMember).toBe('mem-1'));
    try {
      await router.navigate({
        to: '/members/$id',
        params: { id: 'mem-2' },
        search: kind === 'activity' ? { tab: 'activity' } : {},
      });
      await screen.findByRole('heading', { name: 'Second person', level: 1 });
      if (kind === 'correction')
        await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
      await user.click(screen.getByRole('button', { name: opening }));
      await user.clear(screen.getByRole('textbox', { name: label }));
      await user.type(screen.getByRole('textbox', { name: label }), 'Second unsent draft');
    } finally {
      release();
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('textbox', { name: label })).toHaveValue('Second unsent draft');
    expect(screen.getByRole('textbox', { name: label })).toBeEnabled();
  },
);

it('assigns a new event id after accepting an otherwise identical activity', async () => {
  const ids: string[] = [];
  server.use(
    http.post('/v1/sources/manual/push', async ({ request }) => {
      ids.push(((await request.json()) as { id: string }).id);
      return HttpResponse.json({ inbound_event_id: 'receipt' });
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=activity');
  for (let n = 0; n < 2; n++) {
    await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
    await user.type(screen.getByLabelText('Activity type'), 'talk');
    await user.type(screen.getByLabelText('Activity title'), 'Same title');
    await user.click(screen.getByRole('button', { name: 'Add activity' }));
    await screen.findByText('Activity accepted. It will appear when processing finishes.');
  }
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
});

it.each(['correction', 'custom-field', 'activity'])(
  'keeps the submitted %s draft fixed while awaiting its receipt',
  async (kind) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let received: unknown;
    const route =
      kind === 'correction'
        ? '/v1/members/:id/fragments'
        : kind === 'custom-field'
          ? '/v1/members/:id/custom-fields'
          : '/v1/sources/manual/push';
    server.use(
      http.post(route, async ({ request }) => {
        received = await request.json();
        await pending;
        return HttpResponse.json({ memberId: 'mem-1', inbound_event_id: 'receipt' });
      }),
    );
    const { user } = mountAt(
      kind === 'activity' ? '/members/mem-1?tab=activity' : '/members/mem-1',
    );
    const opening =
      kind === 'correction'
        ? 'Correct title'
        : kind === 'custom-field'
          ? 'Edit Plan'
          : '+ Add activity';
    const label =
      kind === 'correction'
        ? 'New title'
        : kind === 'custom-field'
          ? 'Edit Plan'
          : 'Activity title';
    const submit =
      kind === 'correction' ? 'Save correction' : kind === 'custom-field' ? 'Save' : 'Add activity';
    if (kind === 'correction')
      await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.click(await screen.findByRole('button', { name: opening }));
    if (opening === '+ Add activity')
      await user.type(screen.getByLabelText('Activity type'), 'talk');
    await user.clear(screen.getByRole('textbox', { name: label }));
    await user.type(screen.getByRole('textbox', { name: label }), 'Submitted value');
    await user.click(screen.getByRole('button', { name: submit }));
    await waitFor(() => expect(received).toBeDefined());
    try {
      expect(screen.getByRole('textbox', { name: label })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      await user.type(screen.getByRole('textbox', { name: label }), ' newer unsent draft');
      expect(screen.getByRole('textbox', { name: label })).toHaveValue('Submitted value');
    } finally {
      release();
    }
    await waitFor(() => expect(screen.queryByRole('textbox', { name: label })).toBeNull());
    expect(received).toMatchObject(
      kind === 'activity' ? { title: 'Submitted value' } : { value: 'Submitted value' },
    );
  },
);

it('reuses the manual event id for an unchanged failed retry and replaces it when the draft changes', async () => {
  const bodies: { id: string; title: string; occurred_at: string }[] = [];
  server.use(
    http.post('/v1/sources/manual/push', async ({ request }) => {
      bodies.push((await request.json()) as (typeof bodies)[number]);
      return HttpResponse.json(
        { error: { code: 'INTERNAL', message: 'Temporary failure' } },
        { status: 500 },
      );
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=activity');
  await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
  await user.type(screen.getByLabelText('Activity type'), 'talk');
  await user.type(screen.getByLabelText('Activity title'), 'Original');
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await screen.findByRole('alert');
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await waitFor(() => expect(bodies).toHaveLength(2));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add activity' })).toBeEnabled());
  expect(bodies[1]?.id).toBe(bodies[0]?.id);
  expect(bodies[1]?.occurred_at).toBe(bodies[0]?.occurred_at);
  await user.type(screen.getByLabelText('Activity title'), ' changed');
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await waitFor(() => expect(bodies).toHaveLength(3));
  expect(bodies[2]?.id).not.toBe(bodies[0]?.id);
});

it('keeps an unsaved custom field while addresses are shown and the member refreshes', async () => {
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await screen.findByText('priya.raghunathan@lattice.com');
  await user.click(screen.getByRole('button', { name: 'Edit Plan' }));
  const box = screen.getByRole('textbox', { name: 'Edit Plan' });
  await user.clear(box);
  await user.type(box, 'Unsaved');
  await queryClient.invalidateQueries({ queryKey: ['member'] });
  await screen.findByText('priya.raghunathan@lattice.com');
  expect(screen.getByRole('textbox', { name: 'Edit Plan' })).toHaveValue('Unsaved');
});

it.each(['custom', 'profile'])(
  'keeps submitted %s addresses out of the shared mutation cache',
  async (kind) => {
    const address = 'private@example.org';
    let submitted = false;
    server.use(
      http.get('/v1/members/:id', () =>
        HttpResponse.json({
          ...MEMBER,
          profile: { bio: 'Bio' },
          provenance: [{ field: 'bio', value: ['Bio'] }],
          customFields: [
            { key: 'contact', name: 'Contact', valueType: 'string', value: 'Contact' },
          ],
        }),
      ),
      http.post(
        kind === 'custom' ? '/v1/members/:id/custom-fields' : '/v1/members/:id/fragments',
        async ({ request }) => {
          submitted = (await request.text()).includes(address);
          return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
        },
      ),
    );
    const { user, queryClient } = mountAt('/members/mem-1');
    const shared = watchMutations(queryClient);
    if (kind === 'profile')
      await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.click(
      await screen.findByRole('button', {
        name: kind === 'custom' ? 'Edit Contact' : 'Correct bio',
      }),
    );
    const input = screen.getByRole('textbox', {
      name: kind === 'custom' ? 'Edit Contact' : 'New bio',
    });
    await user.clear(input);
    await user.type(input, address);
    await user.click(
      screen.getByRole('button', { name: kind === 'custom' ? 'Save' : 'Save correction' }),
    );
    await waitFor(() => expect(submitted).toBe(true));
    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(shared()).not.toContain(address);
  },
);

it('keeps focus and accepts typing while the same member’s revealed read is pending', async () => {
  const hold = deferredResponse();
  const again = deferredResponse();
  let reads = 0;
  server.use(
    http.get('/v1/members/:id', async ({ request }) => {
      const revealed = new URL(request.url).searchParams
        .get('fields')
        ?.split(',')
        .includes('emails');
      if (revealed) {
        reads++;
        if (reads === 2) await hold.promise;
        if (reads === 3) await again.promise;
      }
      return HttpResponse.json({
        ...MEMBER,
        customFields: [
          {
            key: 'contact',
            name: 'Contact',
            valueType: 'string',
            value: revealed ? 'private@example.org' : 'p***@example.org',
          },
        ],
      });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Contact' }));
  const input = screen.getByRole('textbox', { name: 'Edit Contact' });
  await user.clear(input);
  await user.type(input, 'Before');
  try {
    await queryClient.invalidateQueries({ queryKey: ['member'] });
    await waitFor(() => expect(reads).toBe(2));
    expect(input).toHaveFocus();
    await user.keyboard(' and during');
    expect(input).toHaveValue('Before and during');
    hold.resolve();
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    expect(input).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    await waitFor(() => expect(reads).toBe(3));
    expect(screen.queryByText('private@example.org')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Contact' })).toBeNull();
  } finally {
    hold.resolve();
    again.resolve();
  }
});

it('names an ordinary custom field in the save toast', async () => {
  server.use(
    http.post('/v1/members/:id/custom-fields', () => HttpResponse.json({ memberId: 'mem-1' })),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit Plan' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Saved Plan.')).toBeVisible();
});
