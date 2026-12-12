import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { server } from './server.js';
import { INBOUND_FIXTURES, SOURCE_FIXTURES } from './source-fixtures.js';

it('clears the inspected delivery when navigating to another source intake', async () => {
  const first = SOURCE_FIXTURES.find((source) => source.id === 'c-generic');
  if (!first) throw new Error('generic source fixture missing');
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [first, { ...first, id: 'c-other', name: 'Other intake' }],
      }),
    ),
    http.get('/v1/inbound', ({ request }) =>
      new URL(request.url).searchParams.get('connection') === 'c-other'
        ? HttpResponse.json({ events: [] })
        : undefined,
    ),
  );
  const { router, user } = mountAt('/sources/c-generic?tab=intake');
  await user.click(await screen.findByRole('button', { name: 'Inspect event inbound-error' }));
  expect(await screen.findByRole('region', { name: 'Delivery metadata' })).toHaveTextContent(
    'inbound-error',
  );
  await act(() =>
    router.navigate({ to: '/sources/$id', params: { id: 'c-other' }, search: { tab: 'intake' } }),
  );
  await screen.findByRole('heading', { name: 'Other intake', level: 1 });
  const log = screen.getByRole('region', { name: 'Intake log' });
  await within(log).findByText('No retained deliveries yet.');
  expect(within(log).queryByRole('region', { name: 'Delivery metadata' })).toBeNull();
  expect(within(log).queryByRole('button', { name: 'Replay' })).toBeNull();
});

it('keeps a late replay result on its original source while the next source can inspect and replay', async () => {
  const first = SOURCE_FIXTURES.find((source) => source.id === 'c-generic');
  const original = INBOUND_FIXTURES.find((event) => event.id === 'inbound-error');
  if (!first || !original) throw new Error('generic intake fixtures missing');
  const second = { ...original, id: 'other-event', connectionId: 'c-other' };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const replayed: string[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [first, { ...first, id: 'c-other', name: 'Other intake' }],
      }),
    ),
    http.get('/v1/inbound', ({ request }) =>
      HttpResponse.json({
        events: [
          new URL(request.url).searchParams.get('connection') === 'c-other' ? second : original,
        ],
      }),
    ),
    http.get('/v1/inbound/other-event', () =>
      HttpResponse.json({
        ...second,
        redacted: false,
        payloadVisible: true,
        payload: { source: 'B' },
      }),
    ),
    http.post('/v1/inbound/:id/replay', async ({ params }) => {
      const id = String(params.id);
      replayed.push(id);
      if (id === original.id) await pending;
      return HttpResponse.json({ inbound_event_id: `${id}-replayed`, duplicate: false });
    }),
  );
  const { router, user, queryClient } = mountAt('/sources/c-generic?tab=intake');
  await user.click(await screen.findByRole('button', { name: 'Inspect event inbound-error' }));
  const metadata = await screen.findByRole('region', { name: 'Delivery metadata' });
  await user.click(within(metadata).getByRole('button', { name: 'Replay' }));
  await waitFor(() => expect(replayed).toEqual(['inbound-error']));
  try {
    await act(() =>
      router.navigate({ to: '/sources/$id', params: { id: 'c-other' }, search: { tab: 'intake' } }),
    );
    await user.click(await screen.findByRole('button', { name: 'Inspect event other-event' }));
    const current = await screen.findByRole('region', { name: 'Delivery metadata' });
    expect(current).toHaveTextContent('other-event');
    expect(within(current).getByRole('button', { name: 'Replay' })).toBeEnabled();
    release();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(current).not.toHaveTextContent('inbound-error-replayed');
    await user.click(within(current).getByRole('button', { name: 'Replay' }));
    expect(await within(current).findByRole('status')).toHaveTextContent('other-event-replayed');
    expect(replayed).toEqual(['inbound-error', 'other-event']);
  } finally {
    release();
  }
});
