import { fireEvent, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, recorded, reset, server } from './server.js';

beforeEach(() => reset());
// The route binds the whole body as `payload`; wrapping it in `{payload}`
// would introduce an unknown key that the manual schema refuses.
it('pushes manual metadata without requiring admin connection creation', async () => {
  let created = 0;
  const pushes: Record<string, unknown>[] = [];
  server.use(
    http.post('/v1/connections', () => {
      created++;
      return HttpResponse.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
    }),
    http.post('/v1/sources/manual/push', async ({ request }) => {
      pushes.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ inbound_event_id: 'receipt', duplicate: false });
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=activity');
  for (const title of ['Meetup talk', 'Office hours']) {
    await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
    // The type starts empty, with "talk" as a hint, not a value.
    expect(screen.getByLabelText('Activity type')).toHaveValue('');
    expect(screen.getByLabelText('Activity type')).toHaveAttribute('placeholder', 'talk');
    await user.type(screen.getByLabelText('Activity title'), title);
    expect(screen.getByRole('button', { name: 'Add activity' })).toBeDisabled();
    await user.type(screen.getByLabelText('Activity type'), 'talk');
    await user.click(screen.getByRole('button', { name: 'Add activity' }));
    await screen.findByRole('status');
    await waitFor(() => expect(pushes.at(-1)?.title).toBe(title));
  }
  expect(created).toBe(0);
  expect(pushes).toHaveLength(2);
  expect(pushes[0]).toMatchObject({
    member_id: 'mem-1',
    type: 'talk',
    title: 'Meetup talk',
  });
  expect(Object.keys(pushes[0] ?? {}).sort()).toEqual([
    'id',
    'member_id',
    'occurred_at',
    'title',
    'type',
  ]);
});

it('refreshes the daily calendar and key facts after adding activity', async () => {
  let summaries = 0;
  server.use(
    http.get('/v1/activity/summary', () => {
      summaries++;
      return HttpResponse.json({ until: '2026-10-20T12:00:00Z', sources: [] });
    }),
    http.post('/v1/sources/manual/push', () =>
      HttpResponse.json({ inbound_event_id: 'receipt', duplicate: false }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByRole('region', { name: 'Daily contributions' });
  await waitFor(() => expect(summaries).toBe(1));
  await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
  await user.type(screen.getByLabelText('Activity type'), 'talk');
  await user.type(screen.getByLabelText('Activity title'), 'Meetup talk');
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await screen.findByRole('status');
  await waitFor(() => expect(summaries).toBe(2));
  const reads = () =>
    recorded.filter((r) => r.path === '/v1/members/mem-1' && r.method === 'GET').length;
  const initial = reads();
  await waitFor(() => expect(summaries).toBe(3));
  await waitFor(() => expect(reads()).toBeGreaterThan(initial));
});

it('stores a type written in words as one the API accepts', async () => {
  const types: unknown[] = [];
  server.use(
    http.post('/v1/sources/manual/push', async ({ request }) => {
      types.push(((await request.json()) as { type: string }).type);
      return HttpResponse.json({ inbound_event_id: 'receipt', duplicate: false });
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=activity');
  await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
  await user.type(screen.getByLabelText('Activity title'), 'Keynote');
  await user.type(screen.getByLabelText('Activity type'), '42');
  expect(screen.getByText('Use a type that has a letter from A to Z.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add activity' })).toBeDisabled();
  await user.clear(screen.getByLabelText('Activity type'));
  await user.type(screen.getByLabelText('Activity type'), 'Conference talk');
  await user.click(screen.getByRole('button', { name: 'Add activity' }));
  await screen.findByRole('status');
  expect(types).toEqual(['conference_talk']);
});

it.each(['talk__given', 'talk_', ' talk__given ', '\u00a0talk_\u00a0'])(
  'preserves the valid activity type %s',
  async (type) => {
    let sent: unknown;
    server.use(
      http.post('/v1/sources/manual/push', async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ inbound_event_id: 'receipt', duplicate: false });
      }),
    );
    const { user } = mountAt('/members/mem-1?tab=activity');
    await user.click(await screen.findByRole('button', { name: '+ Add activity' }));
    await user.type(screen.getByLabelText('Activity title'), 'Keynote');
    await user.type(screen.getByLabelText('Activity type'), type);
    await user.click(screen.getByRole('button', { name: 'Add activity' }));
    await screen.findByRole('status');
    expect(sent).toMatchObject({ type: type.trim() });
  },
);

it('offers no activity entry on an erased member’s Activity tab', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ ...MEMBER, erasedAt: '2026-11-07T12:00:00.000Z' }),
    ),
  );
  mountAt('/members/mem-1?tab=activity');
  await screen.findByText('Back to history');
  expect(screen.queryByRole('button', { name: '+ Add activity' })).toBeNull();
});

it('discards cancelled activity details, including the date and reference', async () => {
  const { user } = mountAt('/members/mem-1?tab=activity');
  const open = await screen.findByRole('button', { name: '+ Add activity' });
  await user.click(open);
  await user.type(screen.getByLabelText('Activity title'), 'Meetup');
  await user.type(screen.getByLabelText('Activity type'), 'talk');
  fireEvent.change(screen.getByLabelText('Activity date'), {
    target: { value: '2024-04-15T13:37' },
  });
  fireEvent.change(screen.getByLabelText('Activity reference'), {
    target: { value: 'https://example.test/talk' },
  });
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(open);
  for (const name of ['title', 'type', 'date', 'reference'])
    expect(screen.getByLabelText(`Activity ${name}`)).toHaveValue('');
});
