import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(() => reset());
it('corrects an observed value with a manual fragment, keeps the old value, and never edits derived company', async () => {
  let body: unknown;
  let title = MEMBER.title;
  server.use(
    http.get('/v1/members/mem-1', () =>
      HttpResponse.json({
        ...MEMBER,
        profile: { ...MEMBER.profile, title },
        provenance: MEMBER.provenance.map((row) =>
          row.field === 'title' ? { ...row, value: [title] } : row,
        ),
      }),
    ),
    http.post('/v1/members/:id/fragments', async ({ request }) => {
      body = await request.json();
      title = (body as { value: string }).value;
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  // The Members table draws this person's title too, so it has to ask again.
  const invalidated = vi.spyOn(queryClient, 'invalidateQueries');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(await screen.findByRole('button', { name: 'Correct title' }));
  expect(screen.queryByRole('button', { name: 'Correct company' })).toBeNull();
  const input = screen.getByLabelText('New title');
  await user.clear(input);
  await user.type(input, 'Principal Engineer');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await screen.findByText('you, just now');
  expect(body).toEqual({ source: 'manual', field: 'title', value: 'Principal Engineer' });
  expect(screen.getByText('Previously: Staff Engineer')).toBeVisible();
  expect(screen.getByText('Principal Engineer')).toBeVisible();
  expect(invalidated).toHaveBeenCalledWith({ queryKey: ['members-table'] });
  title = 'Design lead';
  await act(() => queryClient.refetchQueries({ queryKey: ['member', 'mem-1'] }));
  const panel = within(
    screen.getByRole('heading', { name: 'Profile' }).closest('section') as HTMLElement,
  );
  expect(await panel.findByText(title)).toBeVisible();
  expect(panel.queryByText('you, just now')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Correct title' }));
  expect(screen.getByLabelText('New title')).toHaveValue(title);
});
it('starts the next correction from the saved title while the new profile is loading', async () => {
  const gate = deferredResponse();
  const values: string[] = [];
  server.use(
    http.get('/v1/members/mem-1', async () => {
      if (values.length) await gate.promise;
      return HttpResponse.json(MEMBER);
    }),
    http.post('/v1/members/mem-1/fragments', async ({ request }) => {
      values.push(((await request.json()) as { value: string }).value);
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  try {
    for (const suffix of [' II', ' (acting)']) {
      await user.click(await screen.findByRole('button', { name: 'Correct title' }));
      await user.type(screen.getByLabelText('New title'), suffix);
      await user.click(screen.getByRole('button', { name: 'Save correction' }));
      await screen.findByRole('button', { name: 'Correct title' });
    }
    expect(values).toEqual(['Staff Engineer II', 'Staff Engineer II (acting)']);
  } finally {
    gate.resolve();
  }
});

it.each(['\n', '\r\n'])('preserves line breaks when editing a bio (case %#)', async (sep) => {
  const bio = `First${sep}Second`;
  let body: unknown;
  server.use(
    http.get('/v1/members/mem-1', () =>
      HttpResponse.json({
        ...MEMBER,
        profile: { bio },
        provenance: [{ field: 'bio', value: [bio] }],
      }),
    ),
    http.post('/v1/members/mem-1/fragments', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(screen.getByRole('button', { name: 'Correct bio' }));
  await user.type(screen.getByLabelText('New bio'), ' line');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await waitFor(() =>
    expect(body).toEqual({ field: 'bio', source: 'manual', value: `${bio} line` }),
  );
});

it('pages 450 events without missing or duplicating any, with source, type and since sent to the server', async () => {
  const requests: URLSearchParams[] = [];
  const events = Array.from({ length: 450 }, (_, n) => ({
    id: `event-${n}`,
    type: 'comment',
    source: 'github',
    occurredAt: '2026-09-20T00:00:00Z',
    title: `Contribution ${n}`,
  }));
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const params = new URL(request.url).searchParams;
      requests.push(params);
      const offset = Number(params.get('cursor') ?? '0');
      const list = params.has('source') ? events.slice(0, 1) : events;
      return HttpResponse.json({
        events: list.slice(offset, offset + 200),
        nextCursor: offset + 200 < list.length ? String(offset + 200) : null,
      });
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=activity');
  await screen.findByText('Contribution 199');
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByText('Contribution 399');
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByText('Contribution 449');
  expect(screen.getAllByText(/^Contribution \d+$/)).toHaveLength(450);
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(requests.map((p) => p.get('cursor'))).toEqual([null, '200', '400']);
  expect(requests.every((p) => p.get('member_id') === 'mem-1')).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Source' }));
  await user.click(screen.getByRole('menuitem', { name: 'GitHub' }));
  await waitFor(() => expect(requests.at(-1)?.get('source')).toBe('github'));
  expect(requests.at(-1)?.has('cursor')).toBe(false);
  await waitFor(() => expect(screen.getAllByText(/^Contribution \d+$/)).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: 'Type' }));
  await user.click(screen.getByRole('menuitem', { name: 'Left a comment' }));
  fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2026-09-01' } });
  await waitFor(() => expect(requests.at(-1)?.get('type')).toBe('comment'));
  await waitFor(() =>
    expect(requests.at(-1)?.get('since')).toBe(new Date('2026-09-01T00:00:00').toISOString()),
  );
});

it('edits only the selected observation in a composite location row', async () => {
  let body: unknown;
  let country = 'IN';
  server.use(
    http.get('/v1/members/mem-1', () =>
      HttpResponse.json({
        ...MEMBER,
        profile: { ...MEMBER.profile, location_city: 'Bengaluru', location_country: country },
        provenance: [{ field: 'location', value: ['Bengaluru', country], sentence: 'GitHub' }],
      }),
    ),
    http.post('/v1/members/mem-1/fragments', async ({ request }) => {
      body = await request.json();
      country = (body as { value: string }).value;
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(await screen.findByRole('button', { name: 'Correct location' }));
  expect(screen.getByLabelText('New location')).toHaveValue('Bengaluru');
  fireEvent.change(screen.getByLabelText('New location'), { target: { value: 'Mumbai' } });
  await user.selectOptions(screen.getByLabelText('Field to correct'), 'location_country');
  expect(screen.getByLabelText('New location')).toHaveValue('IN');
  await user.clear(screen.getByLabelText('New location'));
  await user.type(screen.getByLabelText('New location'), 'India');
  await user.selectOptions(screen.getByLabelText('Field to correct'), 'location_city');
  expect(screen.getByLabelText('New location')).toHaveValue('Mumbai');
  await user.selectOptions(screen.getByLabelText('Field to correct'), 'location_country');
  expect(screen.getByLabelText('New location')).toHaveValue('India');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await waitFor(() =>
    expect(body).toEqual({ source: 'manual', field: 'location_country', value: 'India' }),
  );
  expect(await screen.findByText('Bengaluru, India')).toBeVisible();
  expect(screen.getByText('Previously: Bengaluru, IN')).toBeVisible();
  await waitFor(() => expect(screen.getByLabelText('New location')).toHaveValue('Mumbai'));
});

it('keeps an unsaved correction when the profile refreshes while addresses are shown', async () => {
  const reveals = vi.fn();
  server.use(
    http.get('/v1/members/mem-1', ({ request }) => {
      const revealed = new URL(request.url).searchParams
        .get('fields')
        ?.split(',')
        .includes('emails');
      if (revealed) reveals();
      return HttpResponse.json({
        ...MEMBER,
        ...(revealed ? { emails: ['ada@example.com'] } : { emailsMasked: ['a***@example.com'] }),
        profile: { location_city: 'Bengaluru', location_country: 'IN' },
        provenance: [{ field: 'location', value: ['Bengaluru', 'IN'], sentence: 'GitHub' }],
      });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  expect(await screen.findByText('ada@example.com')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Edit profile' }));
  await user.click(screen.getByRole('button', { name: 'Correct location' }));
  fireEvent.change(screen.getByLabelText('New location'), { target: { value: 'Mumbai' } });
  await act(() => queryClient.refetchQueries({ queryKey: ['member', 'mem-1'] }));
  await waitFor(() => expect(reveals).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('ada@example.com')).toBeVisible();
  expect(screen.getByLabelText('New location')).toHaveValue('Mumbai');
  // Hide still discards what was typed while addresses were visible.
  await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
  expect(screen.queryByLabelText('New location')).toBeNull();
});

it('labels fallback profile fields with spaces while corrections retain the observation key', async () => {
  let body: unknown;
  server.use(
    http.get('/v1/members/mem-1', () =>
      HttpResponse.json({
        ...MEMBER,
        provenance: [],
        profile: { location_city: 'Bengaluru' },
      }),
    ),
    http.post('/v1/members/mem-1/fragments', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByText('Location city')).toBeVisible();
  expect(screen.queryByText('location_city')).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(screen.getByRole('button', { name: 'Correct location_city' }));
  await user.clear(screen.getByLabelText('New location_city'));
  await user.type(screen.getByLabelText('New location_city'), 'London');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await waitFor(() =>
    expect(body).toEqual({ source: 'manual', field: 'location_city', value: 'London' }),
  );
});

// A failed read must not claim "Nothing recorded yet": the page has no
// evidence for an empty history.
it('does not call a failed activity read an empty history', async () => {
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'database down' } }, { status: 500 }),
    ),
  );
  mountAt('/members/mem-1?tab=activity');
  expect(
    await screen.findByText('Couldn’t load activity. database down', {}, { timeout: 4000 }),
  ).toBeVisible();
  expect(screen.queryByText('Nothing recorded yet.')).toBeNull();
});
