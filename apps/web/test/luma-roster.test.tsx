import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

const observedAt = '2026-10-31T14:40:00.000Z';
const guest = {
  guestId: 'gst-first',
  userId: 'usr-not-rendered',
  status: 'approved',
  registeredAt: '2026-10-31T14:30:53.062Z',
  checkedInAt: '2026-10-31T14:33:52.498Z',
  joinedAt: null,
  email: 'never-render@example.com',
};
let calls: {
  event: string | null;
  cursor: string | null;
  intent: string | null;
  size?: string | null;
}[];
const discovery = (eventId: string, guests: unknown[], nextCursor: string | null = null) => ({
  connectionId: 'c1',
  kind: 'luma',
  connector: 'luma',
  targets: [],
  details: {
    private: 'never-render-details',
    roster: { eventId, observedAt, guests, nextCursor, hasMore: Boolean(nextCursor) },
  },
});

beforeEach(() => {
  reset();
  calls = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ ...SOURCE_FIXTURES[0], kind: 'luma', connector: 'luma', name: 'Luma' }],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', credentials: ['apiKey'], config: {} }),
    ),
    http.get('/v1/connections/:id/discover', ({ request }) => {
      const query = new URL(request.url).searchParams;
      calls.push({
        event: query.get('resource_id'),
        cursor: query.get('cursor'),
        intent: request.headers.get('X-OCMGR-Evaluation-Intent'),
        size: query.get('page_size'),
      });
      return HttpResponse.json(discovery(query.get('resource_id') ?? '', [guest]));
    }),
  );
});

it('reads only on request and projects guest status/timestamps without writes or profile fields', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByRole('textbox', { name: 'Luma event ID' });
  expect(calls).toEqual([]);
  await user.type(input, 'evt-mobile');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  expect(await screen.findByText('gst-first')).toBeVisible();
  expect(screen.getByText(guest.checkedInAt)).toBeVisible();
  expect(screen.getByText(/does not prove attendance/)).toBeVisible();
  expect(calls).toEqual([{ event: 'evt-mobile', cursor: null, intent: 'evaluate', size: '50' }]);
  expect(screen.queryByText(guest.email)).toBeNull();
  const cache = JSON.stringify(
    queryClient
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  );
  expect(cache).not.toContain(guest.email);
  expect(cache).not.toContain(guest.userId);
  expect(cache).not.toContain('never-render-details');
  expect(recorded.some((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method))).toBe(false);
});

it('follows an empty page cursor, replaces the page, and resets cursor when restarting or changing event', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const cursor = query.get('cursor');
      calls.push({ event: query.get('resource_id'), cursor, intent: null });
      return HttpResponse.json(
        discovery(
          query.get('resource_id') ?? '',
          cursor ? [guest] : [],
          cursor ? null : 'next-opaque',
        ),
      );
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByRole('textbox', { name: 'Luma event ID' });
  await user.type(input, 'evt-first');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  expect(await screen.findByText('No answered registrations on this page.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('gst-first');
  expect(screen.getByText(/Page 2/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByText(/Page 1/);
  expect(screen.queryByText('gst-first')).toBeNull();
  await user.clear(input);
  await user.type(input, 'evt-second');
  expect(screen.queryByText(/Page 1/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByText(/Page 1/);
  expect(calls.map(({ event, cursor }) => ({ event, cursor }))).toEqual([
    { event: 'evt-first', cursor: null },
    { event: 'evt-first', cursor: 'next-opaque' },
    { event: 'evt-first', cursor: null },
    { event: 'evt-second', cursor: null },
  ]);
});

it('clears stale results and keeps provider error details out of the screen and mutation cache', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByRole('textbox', { name: 'Luma event ID' }), 'evt-test');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByText('gst-first');
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({ error: { message: 'provider-secret-details' } }, { status: 403 }),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read guest status');
  await waitFor(() => expect(screen.queryByText('gst-first')).toBeNull());
  expect(screen.queryByText('provider-secret-details')).toBeNull();
  expect(queryClient.getMutationCache().getAll().at(-1)?.state.error?.message).not.toContain(
    'provider-secret-details',
  );
});

it('refuses an answer for a different event', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json(discovery('evt-other', [guest])),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByRole('textbox', { name: 'Luma event ID' }), 'evt-test');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('gst-first')).toBeNull();
});

it('does not expose roster reads to ordinary members', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Luma', level: 2 });
  expect(screen.queryByRole('region', { name: 'Luma current guest status' })).toBeNull();
  expect(calls).toEqual([]);
});

it('keeps the requested page size across Next and resets the cursor when size changes, without PATCH', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const cursor = query.get('cursor');
      calls.push({
        event: query.get('resource_id'),
        cursor,
        intent: null,
        size: query.get('page_size'),
      });
      return HttpResponse.json(
        discovery(
          query.get('resource_id') ?? '',
          [{ ...guest, guestId: cursor ? 'second' : 'first' }],
          cursor ? null : 'cursor-one',
        ),
      );
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByRole('textbox', { name: 'Luma event ID' }), 'evt-test');
  const size = screen.getByRole('spinbutton', { name: 'Rows per page' });
  await user.clear(size);
  await user.type(size, '1');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByText('first');
  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('second');
  await user.clear(size);
  await user.type(size, '2');
  expect(screen.queryByText('second')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  await screen.findByText('first');
  expect(calls.map(({ cursor, size }) => ({ cursor, size }))).toEqual([
    { cursor: null, size: '1' },
    { cursor: 'cursor-one', size: '1' },
    { cursor: null, size: '2' },
  ]);
  await user.clear(size);
  await user.type(size, '101');
  expect(screen.getByRole('button', { name: 'Read guest status' })).toBeDisabled();
  expect(recorded.some((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method))).toBe(false);
});
