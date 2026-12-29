import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { Search } from '../src/ui/Search.js';
import { deferredResponse, mountAt } from './render.js';
import { MEMBER, OTHER_MEMBER, reset, server } from './server.js';

beforeEach(reset);
it('shows the cap marker in member search counts', async () => {
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [MEMBER],
        total: 10000,
        totalCapped: true,
        limit: 25,
        sort: 'last_seen',
      }),
    ),
  );
  const { user } = mountAt('/review');
  await screen.findByText('Priya Raghunathan ↔ priyar');
  await user.keyboard('{Meta>}k{/Meta}');
  await screen.findByRole('textbox', { name: 'Search members' });
  expect(await screen.findByText(/Members · 10,000\+/)).toBeInTheDocument();
});

function openSearch() {
  const onPick = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <Search open onPick={onPick} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return { onPick, box: screen.getByRole('textbox') };
}

it('opens the highlighted member even while organizations are loading', async () => {
  const hold = deferredResponse();
  server.use(
    http.get('/v1/members', ({ request }) =>
      HttpResponse.json({
        members: new URL(request.url).searchParams.has('query') ? [MEMBER, OTHER_MEMBER] : [],
        total: 2,
      }),
    ),
    http.get('/v1/organisations', async () => {
      await hold.promise;
      return HttpResponse.json({ organisations: [], total: 0 });
    }),
  );
  const { box, onPick } = openSearch();
  try {
    fireEvent.change(box, { target: { value: 'a' } });
    await screen.findByRole('button', { name: /Hopper/ });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith({ kind: 'member', id: OTHER_MEMBER.memberId });
  } finally {
    hold.resolve();
  }
  expect(onPick).toHaveBeenCalledTimes(1);
});

it('leaves candidate selection to the input method', async () => {
  server.use(http.get('/v1/members', () => HttpResponse.json({ members: [MEMBER], total: 1 })));
  const { box, onPick } = openSearch();
  await screen.findByRole('button', { name: /Priya/ });
  fireEvent.compositionStart(box);
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  expect(onPick).not.toHaveBeenCalled();
  fireEvent.compositionEnd(box);
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledOnce();
});

it('highlights the literal match at its original offset after a dotted capital I', async () => {
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({ members: [{ ...MEMBER, name: 'İpek A+B' }], total: 1 }),
    ),
  );
  const { box } = openSearch();
  fireEvent.change(box, { target: { value: 'a+b' } });
  expect(await screen.findByText('A+B')).toBeVisible();
});

it('keeps a highlighted organization selected as members arrive above it', async () => {
  const hold = deferredResponse();
  server.use(
    http.get('/v1/members', async () => {
      await hold.promise;
      return HttpResponse.json({ members: [MEMBER], total: 1 });
    }),
    http.get('/v1/organisations', () =>
      HttpResponse.json({
        organisations: [
          { id: '1', name: 'Cloud One' },
          { id: '2', key: 'two', name: 'Cloud Two' },
        ],
        total: 2,
      }),
    ),
  );
  const { box, onPick } = openSearch();
  try {
    fireEvent.change(box, { target: { value: 'cloud' } });
    await screen.findByRole('button', { name: /Two/ });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
  } finally {
    hold.resolve();
  }
  await screen.findByRole('button', { name: /Priya/ });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith({ kind: 'organisation', key: 'two' });
});

it('waits for members when an organization only appeared under a resting pointer', async () => {
  const hold = deferredResponse();
  server.use(
    http.get('/v1/members', async () => {
      await hold.promise;
      return HttpResponse.json({ members: [MEMBER], total: 1 });
    }),
    http.get('/v1/organisations', () =>
      HttpResponse.json({ organisations: [{ id: '1', key: 'one', name: 'Cloud One' }], total: 1 }),
    ),
  );
  const { box, onPick } = openSearch();
  try {
    fireEvent.change(box, { target: { value: 'cloud' } });
    const row = await screen.findByRole('button', { name: /One/ });
    // What a browser sends when a row is laid out beneath a still pointer.
    fireEvent.mouseEnter(row);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
  } finally {
    hold.resolve();
  }
  await waitFor(() => expect(onPick).toHaveBeenCalledWith({ kind: 'member', id: MEMBER.memberId }));
  expect(onPick).toHaveBeenCalledOnce();
});
