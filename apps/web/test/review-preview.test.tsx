import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import type { ReviewItem } from '../src/api/client.js';
import { useMergeMembers } from '../src/api/queries/members.js';
import { useDecide } from '../src/api/queries/review.js';
import { useReviewPreview } from '../src/api/queries/review-screen.js';
import { HttpResponse, http, server } from './failing.js';
import { ITEMS } from './server.js';

function fixture() {
  const template = ITEMS[2];
  if (!template) throw new Error('Missing review fixture');
  const item: ReviewItem = {
    ...template,
    a: { ...template.a, source: 'slack' as const },
    b: { ...template.b, source: 'github' as const },
    signals: [],
    createdAt: '2026-10-01T00:00:00Z',
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  let previews = 0;
  const releases = new Map<string, () => void>();
  server.use(
    http.post('/v1/review/:id', async ({ request, params }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) return HttpResponse.json({ preview: { revision: ++previews } });
      await new Promise<void>((resolve) => releases.set(String(params.id), resolve));
      return HttpResponse.json({ memberId: 'merged', linkId: 'link' });
    }),
  );
  return { client, wrapper, releases, item, previews: () => previews };
}

it('waits for the last concurrent decision before refreshing the mounted preview', async () => {
  const { client, wrapper, releases, item, previews } = fixture();
  const { result } = renderHook(
    () => ({
      preview: useReviewPreview(item, true),
      decide: useDecide({ status: 'open' }),
    }),
    { wrapper },
  );
  await waitFor(() => expect(previews()).toBe(1));
  let first: Promise<unknown> = Promise.resolve();
  let last: Promise<unknown> = Promise.resolve();
  act(() => {
    first = result.current.decide.mutateAsync({ id: 'first', decision: 'merge', reason: 'test' });
    last = result.current.decide.mutateAsync({ id: 'last', decision: 'merge', reason: 'test' });
  });
  await waitFor(() => expect(releases.size).toBe(2));
  await act(async () => {
    releases.get('first:decide')?.();
    await first;
  });
  expect(client.isMutating()).toBe(1);
  expect(previews()).toBe(1);
  await act(async () => {
    releases.get('last:decide')?.();
    await last;
  });
  await waitFor(() => expect(previews()).toBe(2));
});

it('refreshes mounted review previews after a manual member merge', async () => {
  const { wrapper, item, previews } = fixture();
  server.use(http.post('/v1/members/:id/merge', () => HttpResponse.json({ memberId: 'merged' })));
  const { result } = renderHook(
    () => ({ preview: useReviewPreview(item, true), merge: useMergeMembers() }),
    { wrapper },
  );
  await waitFor(() => expect(previews()).toBe(1));
  await act(() =>
    result.current.merge.mutateAsync({ memberId: 'a', otherMemberId: 'b', reason: 'test' }),
  );
  await waitFor(() => expect(previews()).toBe(2));
});
