import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import type { ReviewItem } from '../src/api/client.js';
import { useActivityFeed, useBusyThreads } from '../src/api/queries/activity.js';
import {
  membersExportHref,
  useActivitySummary,
  useMembersTable,
} from '../src/api/queries/members.js';
import { organisationsExportHref, useOrganisations } from '../src/api/queries/organisations.js';
import {
  invalidateReviewActivity,
  recordReviewActivityMerge,
  useDecide,
} from '../src/api/queries/review.js';
import { useDecideBatch } from '../src/api/queries/review-screen.js';
import { useDeliveriesFor } from '../src/api/queries/routing.js';
import { invalidate } from '../src/api/queries/shared.js';
import { useUpdateTag } from '../src/api/queries/tags.js';
import { useSegmentMembership } from '../src/api/segments.js';
import { clearSessionData } from '../src/api/session-cache.js';
import { server } from './server.js';

function queryWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

it('keeps activity merge aliases inside their client and session, and forgets them on split refresh', () => {
  const client = new QueryClient();
  const other = new QueryClient();
  const key = ['activity', 'old-alias', 90];
  const seed = (target: QueryClient) => target.setQueryData(key, { memberId: 'left', sources: [] });
  seed(client);
  seed(other);
  recordReviewActivityMerge(client, ['left', 'right'], 'right');
  invalidateReviewActivity(client, ['right']);
  invalidateReviewActivity(other, ['right']);
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(other.getQueryState(key)?.isInvalidated).toBe(false);

  invalidate(client, [['activity']]);
  seed(client);
  invalidateReviewActivity(client, ['right']);
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);

  recordReviewActivityMerge(client, ['left', 'right'], 'right');
  clearSessionData(client);
  seed(client);
  invalidateReviewActivity(client, ['right']);
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
});

it('follows transitive merges when mutation responses arrive in reverse order', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(['review', 'open', null], {
    pages: [
      {
        items: [
          { id: 'first', a: { memberId: 'left' }, b: { memberId: 'middle' } },
          { id: 'second', a: { memberId: 'middle' }, b: { memberId: 'right' } },
          { id: 'third', a: { memberId: 'right' }, b: { memberId: 'final' } },
        ],
        total: 3,
      },
    ],
    pageParams: [undefined],
  });
  let reads = 0;
  let firstStarted = false;
  let releaseFirst: (() => void) | undefined;
  let releaseRefresh: (() => void) | undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const stalledRefresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  server.use(
    http.get('/v1/activity/summary', async () => {
      const read = ++reads;
      if (read === 2) await stalledRefresh;
      return HttpResponse.json({
        memberId: read === 1 ? 'left' : read === 2 ? 'right' : 'final',
        since: '2026-07-01T00:00:00Z',
        until: '2026-09-29T00:00:00Z',
        sources: [{ source: 'github', total: read, buckets: [read] }],
      });
    }),
    http.post('/v1/review/:id', async ({ params }) => {
      const first = String(params.id).startsWith('first:');
      if (first) {
        firstStarted = true;
        await firstResponse;
      }
      return HttpResponse.json({
        decision: 'merge',
        memberId: first ? 'middle' : String(params.id).startsWith('second:') ? 'right' : 'final',
      });
    }),
  );
  const { result } = renderHook(
    () => ({ summary: useActivitySummary('old-alias', 90), decide: useDecide({ status: 'open' }) }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  try {
    await waitFor(() => expect(result.current.summary.data?.memberId).toBe('left'));
    const first = result.current.decide.mutateAsync({
      id: 'first',
      decision: 'merge',
      reason: 'same',
    });
    await waitFor(() => expect(firstStarted).toBe(true));
    await result.current.decide.mutateAsync({ id: 'second', decision: 'merge', reason: 'same' });
    expect(reads).toBe(1);
    releaseFirst?.();
    await first;
    await waitFor(() => expect(reads).toBe(2));
    await result.current.decide.mutateAsync({ id: 'third', decision: 'merge', reason: 'same' });
    releaseRefresh?.();
    await waitFor(() => expect(result.current.summary.data?.memberId).toBe('final'));
    expect(result.current.summary.data?.sources[0]?.total).toBe(3);
  } finally {
    releaseFirst?.();
    releaseRefresh?.();
  }
});

it('discards a bulk merge response after the workspace session changes', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  let release: (() => void) | undefined;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  let responded: (() => void) | undefined;
  const responseSent = new Promise<void>((resolve) => {
    responded = resolve;
  });
  server.use(
    http.get('/v1/review', () =>
      HttpResponse.json({
        items: [
          { id: 'first', a: { memberId: 'left' }, b: { memberId: 'right' } },
          { id: 'second', a: { memberId: 'left' }, b: { memberId: 'other' } },
        ],
        total: 2,
      }),
    ),
    http.post('/v1/review\\:decide', async () => {
      requests += 1;
      await stalled;
      return HttpResponse.json({
        decided: [{ reviewItemId: 'first', memberId: 'right' }],
        refused: [],
      });
    }),
  );
  const onResponse = ({ request }: { request: Request }) => {
    if (request.method === 'POST') responded?.();
  };
  server.events.on('response:mocked', onResponse);
  const batch = renderHook(() => useDecideBatch(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  let pending: Promise<unknown>;
  try {
    pending = batch.result.current.mutateAsync({
      items: [{ id: 'first', a: { memberId: 'left' }, b: { memberId: 'right' } }] as ReviewItem[],
      reason: 'batch: high confidence lane',
    });
    await waitFor(() => expect(requests).toBe(1));
    clearSessionData(client);
    const key = ['activity', 'old-alias', 90];
    client.setQueryData(key, { memberId: 'left', sources: [] });
    await act(async () => {
      release?.();
      await responseSent;
      await pending;
    });
    expect(requests).toBe(1);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    invalidateReviewActivity(client, ['right']);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  } finally {
    release?.();
    server.events.removeListener('response:mocked', onResponse);
    batch.unmount();
  }
});

it('keeps each member and the workspace activity in separate cache entries', async () => {
  const requested: string[] = [];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const member = new URL(request.url).searchParams.get('member_id') ?? 'workspace';
      requested.push(member);
      return HttpResponse.json({ events: [{ id: member }], limit: 25 });
    }),
  );
  const { result } = renderHook(
    () => ({
      first: useActivityFeed({ memberId: 'first-member' }),
      second: useActivityFeed({ memberId: 'second-member' }),
      all: useActivityFeed({}),
    }),
    { wrapper: queryWrapper() },
  );
  await waitFor(() => {
    expect(result.current.first.data?.pages[0]?.events[0]?.id).toBe('first-member');
    expect(result.current.second.data?.pages[0]?.events[0]?.id).toBe('second-member');
    expect(result.current.all.data?.pages[0]?.events[0]?.id).toBe('workspace');
  });
  expect(requested.sort()).toEqual(['first-member', 'second-member', 'workspace']);
});

it('preserves member and initiation filters in the busiest threads view', async () => {
  let params: URLSearchParams | undefined;
  server.use(
    http.get('/v1/activity/threads', ({ request }) => {
      params = new URL(request.url).searchParams;
      return HttpResponse.json({ threads: [], limit: 25 });
    }),
  );
  const { result } = renderHook(
    () => useBusyThreads({ memberId: 'one-member', initiatedByMember: true }),
    { wrapper: queryWrapper() },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(params?.get('member_id')).toBe('one-member');
  expect(params?.get('initiated_by_member')).toBe('true');
});

it('preserves an explicit false needs-reply filter instead of requesting all activity', async () => {
  let params: URLSearchParams | undefined;
  server.use(
    http.get('/v1/activity', ({ request }) => {
      params = new URL(request.url).searchParams;
      return HttpResponse.json({ events: [], limit: 25 });
    }),
  );
  const { result } = renderHook(() => useActivityFeed({ needsReply: false }), {
    wrapper: queryWrapper(),
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(params?.get('needs_reply')).toBe('false');
});

/*
 * The feed's "Routed" chips read deliveries for every loaded event. Three
 * rules over a hundred events exceed the route's 200-row page, so each feed
 * page reads its own deliveries and walks the cursor.
 */
it('reads routed chips per feed page and walks the deliveries cursor', async () => {
  const asked: { ids: string[]; cursor: string | null }[] = [];
  const ids = Array.from(
    { length: 30 },
    (_, i) => `a0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  );
  const delivery = (activityId: string, n: number) => ({
    id: `${activityId}-${n}`,
    ruleId: `rule-${n}`,
    ruleName: `Rule ${n}`,
    activityId,
    status: 'sent',
    attempts: 1,
    channelId: 'C0SUPPORT',
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T00:00:00Z',
  });
  server.use(
    http.get('/v1/routing-deliveries', ({ request }) => {
      const params = new URL(request.url).searchParams;
      const page = (params.get('activity_ids') ?? '').split(',');
      const cursor = params.get('cursor');
      asked.push({ ids: page, cursor });
      // Two pages for the first feed page: its first event's delivery is past 200.
      if (page[0] === ids[0] && cursor === null)
        return HttpResponse.json({
          deliveries: page.slice(1).map((id) => delivery(id, 1)),
          total: 25,
          limit: 200,
          nextCursor: 'next',
        });
      if (page[0] === ids[0])
        return HttpResponse.json({
          deliveries: [delivery(ids[0] as string, 1)],
          total: 25,
          limit: 200,
        });
      return HttpResponse.json({
        deliveries: page.map((id) => delivery(id, 1)),
        total: page.length,
        limit: 200,
      });
    }),
  );
  const { result } = renderHook(() => useDeliveriesFor(ids), { wrapper: queryWrapper() });
  await waitFor(() => expect(result.current.data.deliveries).toHaveLength(30));
  expect(asked.map((a) => [a.ids.length, a.cursor]).sort()).toEqual([
    [25, null],
    [25, 'next'],
    [5, null],
  ]);
  expect(result.current.data.deliveries.some((d) => d.activityId === ids[0])).toBe(true);
});

it('reads complete weekly counts in one request, preserving older sources beyond 5000 events', async () => {
  const requested: string[] = [];
  const sources = [
    { source: 'slack', total: 6001, buckets: [1001, ...Array<number>(10).fill(0), 5000] },
    { source: 'github', total: 7, buckets: [7, ...Array<number>(11).fill(0)] },
  ];
  server.use(
    http.get('/v1/activity/summary', ({ request }) => {
      const query = new URL(request.url).searchParams;
      requested.push(query.get('member_id') ?? '');
      expect(query.get('days')).toBe('84');
      return HttpResponse.json({
        memberId: 'm-1',
        since: '2026-07-01T00:00:00Z',
        until: '2026-09-23T00:00:00Z',
        sources,
      });
    }),
  );
  const { result, rerender } = renderHook(() => useActivitySummary('m-1', 84), {
    wrapper: queryWrapper(),
  });
  await waitFor(() => expect(result.current.data?.sources).toEqual(sources));
  rerender();
  expect(requested).toEqual(['m-1']);
});

it('sends comma-named activity tags as repeated parameters', async () => {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json({ events: [], limit: 25 });
    }),
  );
  const { result } = renderHook(
    () =>
      useActivityFeed({
        tags: ['Speaker, 2024', 'mentor'],
        actorTags: ['Team, Europe', 'champion'],
      }),
    { wrapper: queryWrapper() },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(asked[0]?.getAll('tags')).toEqual(['Speaker, 2024', 'mentor']);
  expect(asked[0]?.getAll('actor_tags')).toEqual(['Team, Europe', 'champion']);
});

it('preserves comma-named tags in member and organization reads and exports', async () => {
  const tags = ['Speaker, 2024', 'mentor'];
  const asked: string[][] = [];
  for (const path of ['/v1/members', '/v1/organisations'])
    server.use(
      http.get(path, ({ request }) => {
        asked.push(new URL(request.url).searchParams.getAll('tag'));
        return HttpResponse.json({ members: [], organisations: [], limit: 25, total: 0 });
      }),
    );
  const { result } = renderHook(
    () => ({ members: useMembersTable({ tags }), organisations: useOrganisations({ tags }) }),
    { wrapper: queryWrapper() },
  );
  await waitFor(() =>
    expect(result.current.members.isSuccess && result.current.organisations.isSuccess).toBe(true),
  );
  expect(asked).toEqual([tags, tags]);
  expect(new URL(membersExportHref({ tags })).searchParams.getAll('tag')).toEqual(tags);
  expect(new URL(organisationsExportHref({ tags })).searchParams.getAll('tag')).toEqual(tags);
});

it.each(['membership', 'rename'] as const)(
  'refreshes activity after %s changes',
  async (operation) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['activity-feed', 'fixture'], { events: [] });
    server.use(
      http.post('/v1/segments/s/members', () => HttpResponse.json({})),
      http.patch('/v1/tags/t', () => HttpResponse.json({})),
    );
    const { result } = renderHook(
      () => ({ membership: useSegmentMembership(), rename: useUpdateTag() }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    if (operation === 'membership')
      await result.current.membership.mutateAsync({ segmentId: 's', memberIds: ['m'] });
    else await result.current.rename.mutateAsync({ tag: 't', name: 'Renamed' });
    expect(client.getQueryState(['activity-feed', 'fixture'])?.isInvalidated).toBe(true);
  },
);

it.each(['merge', 'not_same', 'skip'] as const)(
  'keeps unrelated member activity warm after a review %s',
  async (decision) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const item = { id: 'review-target', a: { memberId: 'left' }, b: { memberId: 'right' } };
    client.setQueryData(['review', 'open', null], {
      pages: [{ items: [item], total: 1 }],
      pageParams: [undefined],
    });
    for (const id of ['left', 'right', 'unrelated'])
      client.setQueryData(['activity', id, 90], { sources: [] });
    client.setQueryData(['activity', 'old-alias', 90], { memberId: 'left', sources: [] });
    server.use(http.post('/v1/review/:id', () => HttpResponse.json({ decision })));
    const { result } = renderHook(() => useDecide({ status: 'open' }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await result.current.mutateAsync({
      id: 'review-target',
      decision,
      reason: 'reviewed',
    });
    expect(client.getQueryState(['activity', 'unrelated', 90])?.isInvalidated).toBe(false);
    expect(client.getQueryState(['activity', 'left', 90])?.isInvalidated).toBe(
      decision === 'merge',
    );
    expect(client.getQueryState(['activity', 'right', 90])?.isInvalidated).toBe(
      decision === 'merge',
    );
    expect(client.getQueryState(['activity', 'old-alias', 90])?.isInvalidated).toBe(
      decision === 'merge',
    );
  },
);

it.each(['single', 'bulk'] as const)(
  'refreshes an alias when a single merge overtakes a %s merge summary refresh',
  async (first) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(['review', 'open', null], {
      pages: [
        {
          items: [
            { id: 'first', a: { memberId: 'left' }, b: { memberId: 'middle' } },
            { id: 'second', a: { memberId: 'middle' }, b: { memberId: 'right' } },
          ],
          total: 2,
        },
      ],
      pageParams: [undefined],
    });
    let reads = 0;
    let decisions = 0;
    let release: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/v1/activity/summary', async () => {
        const read = ++reads;
        if (read === 2) await stalled;
        return HttpResponse.json({
          memberId: read === 1 ? 'left' : read === 2 ? 'middle' : 'right',
          since: '2026-07-01T00:00:00Z',
          until: '2026-09-29T00:00:00Z',
          sources: [{ source: 'github', total: read, buckets: [read] }],
        });
      }),
      http.get('/v1/review', () =>
        HttpResponse.json({
          items: [{ id: 'first', a: { memberId: 'left' }, b: { memberId: 'middle' } }],
          total: 1,
        }),
      ),
      http.post('/v1/review\\:decide', () =>
        HttpResponse.json({
          decided: [{ reviewItemId: 'first', memberId: ++decisions === 1 ? 'middle' : 'right' }],
          refused: [],
        }),
      ),
      http.post('/v1/review/:id', () =>
        HttpResponse.json({
          decision: 'merge',
          memberId: ++decisions === 1 ? 'middle' : 'right',
        }),
      ),
    );
    const { result } = renderHook(
      () => ({
        summary: useActivitySummary('old-alias', 90),
        decide: useDecide({ status: 'open' }),
        batch: useDecideBatch(),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    try {
      await waitFor(() => expect(result.current.summary.data?.memberId).toBe('left'));
      if (first === 'bulk') {
        await result.current.batch.mutateAsync({
          items: [
            { id: 'first', a: { memberId: 'left' }, b: { memberId: 'middle' } },
          ] as ReviewItem[],
          reason: 'batch: high confidence lane',
        });
        await waitFor(() => expect(reads).toBe(2));
      } else {
        await result.current.decide.mutateAsync({ id: 'first', decision: 'merge', reason: 'same' });
        await waitFor(() => expect(reads).toBe(2));
      }
      await result.current.decide.mutateAsync({ id: 'second', decision: 'merge', reason: 'same' });
      release?.();
      await waitFor(() => expect(result.current.summary.data?.memberId).toBe('right'));
      expect(result.current.summary.data?.sources[0]?.total).toBe(3);
    } finally {
      release?.();
    }
  },
);

it('carries B2 filters through feed, busy threads and exports without splitting comma-containing tags', async () => {
  const { activityExportHref } = await import('../src/api/queries/activity.js');
  const filter = {
    excludeActivityTags: ['Handled', 'Sales, EMEA'],
    firstContribution: true,
    isContribution: false,
    until: '2026-10-20T00:00:00Z',
    sort: 'oldest' as const,
  };
  const seen: URL[] = [];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      seen.push(new URL(request.url));
      return HttpResponse.json({ events: [], limit: 25 });
    }),
    http.get('/v1/activity/threads', ({ request }) => {
      seen.push(new URL(request.url));
      return HttpResponse.json({ threads: [], limit: 25 });
    }),
  );
  const wrapper = queryWrapper();
  renderHook(() => useActivityFeed(filter), { wrapper });
  renderHook(() => useBusyThreads(filter), { wrapper });
  await waitFor(() => expect(seen).toHaveLength(2));
  seen.push(new URL(activityExportHref(filter), 'http://localhost'));
  for (const url of seen) {
    expect(url.searchParams.getAll('exclude_activity_tags')).toEqual(filter.excludeActivityTags);
    expect(url.searchParams.get('first_contribution')).toBe('true');
    expect(url.searchParams.get('is_contribution')).toBe('false');
    expect(url.searchParams.get('until')).toBe(filter.until);
    expect(url.searchParams.get('sort')).toBe(url.pathname === '/v1/activity' ? 'oldest' : null);
  }
});

it('leaves a blank filter out of the exports, which refuse one', async () => {
  const { activityExportHref } = await import('../src/api/queries/activity.js');
  const { membersExportHref } = await import('../src/api/queries/members.js');
  for (const href of [
    activityExportHref({ title: '', type: 'issue' }),
    membersExportHref({ segment: '', source: 'github' }),
  ]) {
    const { searchParams } = new URL(href, 'http://localhost');
    expect([...searchParams.values()]).not.toContain('');
    expect(searchParams.get('type') ?? searchParams.get('source')).toMatch(/issue|github/);
  }
});
