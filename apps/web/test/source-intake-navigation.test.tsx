import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { server } from './server.js';
import { INBOUND_FIXTURES, SOURCE_FIXTURES } from './source-fixtures.js';

it('shows the intake log only for Slack exports uploaded in the browser', async () => {
  const source = SOURCE_FIXTURES.find((item) => item.id === 'c-export');
  if (!source) throw new Error('Slack export fixture missing');
  const upload = { ...source, id: 'c-upload', browserUpload: true };
  const batch = {
    ...INBOUND_FIXTURES[0],
    id: 'upload-batch',
    connectionId: upload.id,
    eventType: null,
    providerEventId: 'slack-export:batch:hash',
    receivedAt: '2026-01-05T12:00:00Z',
    live: false,
  };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [source, upload] })),
    http.get('/v1/inbound', ({ request }) =>
      HttpResponse.json({
        events: new URL(request.url).searchParams.get('connection') === upload.id ? [batch] : [],
      }),
    ),
    http.get('/v1/inbound/upload-batch', () =>
      HttpResponse.json({ ...batch, redacted: false, payloadVisible: false }),
    ),
  );
  const { router, user } = mountAt('/sources/c-export');
  const sections = await screen.findByRole('navigation', { name: 'Source sections' });
  expect(within(sections).queryByRole('link', { name: 'Intake log' })).toBeNull();
  await act(() => router.navigate({ to: '/sources/$id', params: { id: upload.id } }));
  await user.click(await screen.findByRole('link', { name: 'Intake log' }));
  expect(screen.getByRole('link', { name: 'Runs' })).toBeVisible();
  const log = await screen.findByRole('region', { name: 'Intake log' });
  await user.click(await within(log).findByText(batch.providerEventId));
  const detail = within(await screen.findByRole('region', { name: 'Delivery metadata' }));
  expect(detail.getByRole('button', { name: 'Replay' })).toBeEnabled();
  const expires = new Date('2026-01-19T12:00:00Z').toLocaleDateString('en-GB');
  expect(detail.getByText(expires)).toBeVisible();
  expect(detail.queryByText('Signature')).toBeNull();
});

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

it('does not send a replay again when its delivery is closed and opened while it runs', async () => {
  const original = INBOUND_FIXTURES.find((event) => event.id === 'inbound-error');
  if (!original) throw new Error('generic intake fixtures missing');
  const pending = deferredResponse();
  const replayed: string[] = [];
  server.use(
    http.get('/v1/inbound', () => HttpResponse.json({ events: [original] })),
    http.post('/v1/inbound/:id/replay', async ({ params }) => {
      replayed.push(String(params.id));
      await pending.promise;
      return HttpResponse.json({ inbound_event_id: 'again', duplicate: false });
    }),
  );
  const { user } = mountAt('/sources/c-generic?tab=intake');
  const open = async () => {
    await user.click(await screen.findByRole('button', { name: 'Inspect event inbound-error' }));
    return within(await screen.findByRole('region', { name: 'Delivery metadata' }));
  };
  await user.click((await open()).getByRole('button', { name: 'Replay' }));
  await waitFor(() => expect(replayed).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: 'Close dialog' }));
  try {
    expect((await open()).getByRole('button', { name: 'Replay' })).toBeDisabled();
  } finally {
    pending.resolve();
  }
  expect(await screen.findByText('Replay queued · again')).toBeVisible();
  expect(replayed).toHaveLength(1);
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
