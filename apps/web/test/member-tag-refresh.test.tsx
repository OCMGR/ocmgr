import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import {
  useActivityFeed,
  useBulkTag,
  useBusyThreads,
  useOrganisation,
  useSetWorkspaceSettings,
  useStats,
  useTagMember,
} from '../src/api/queries.js';
import { useReportRun } from '../src/api/reports.js';
import { useSegmentStatus } from '../src/api/segments.js';
import { server } from './server.js';

function queryWrapper(retainFreshQueries = false) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: retainFreshQueries ? 10_000 : Infinity,
        gcTime: retainFreshQueries ? Infinity : 0,
      },
      mutations: { retry: false },
    },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe('member tag mutations refresh mounted derived views', () => {
  it.each([
    ['single', false],
    ['single', true],
    ['bulk', false],
    ['bulk', true],
  ] as const)('%s team change (remove=%s) refreshes community counts', async (mode, remove) => {
    let team = remove;
    const community = () => (team ? 1 : 2);
    server.use(
      http.get('/v1/stats', () => HttpResponse.json({ members: { community: community() } })),
      http.get('/v1/organisations/:id', () =>
        HttpResponse.json({ members: community(), activity90d: community() * 3 }),
      ),
      http.post('/v1/members/:id/tags', () => {
        team = true;
        return HttpResponse.json({});
      }),
      http.post('/v1/members/:id/tags/remove', () => {
        team = false;
        return HttpResponse.json({});
      }),
      http.post('/v1/tags/:id/members', async ({ request }) => {
        const body = (await request.json()) as { remove?: boolean };
        team = body.remove !== true;
        return HttpResponse.json({ changed: 1 });
      }),
    );
    const { result } = renderHook(
      () => ({
        stats: useStats(),
        organisation: useOrganisation('domain:acme.io', { team: false }),
        single: useTagMember(),
        bulk: useBulkTag(),
      }),
      { wrapper: queryWrapper() },
    );
    await waitFor(() => {
      expect(result.current.stats.data?.members.community).toBe(community());
      expect(result.current.organisation.data?.members).toBe(community());
    });
    await act(async () => {
      if (mode === 'single')
        await result.current.single.mutateAsync({ memberId: 'member-1', tag: 'team', remove });
      else await result.current.bulk.mutateAsync({ memberIds: ['member-1'], tag: 'team', remove });
    });
    await waitFor(() => {
      expect(result.current.stats.data?.members.community).toBe(community());
      expect(result.current.organisation.data?.members).toBe(community());
      expect(result.current.organisation.data?.activity90d).toBe(community() * 3);
    });
  });

  it.each([false, true])(
    'bulk actor tag change (remove=%s) refreshes a filtered feed',
    async (remove) => {
      let tagged = remove;
      server.use(
        http.get('/v1/activity', () =>
          HttpResponse.json({ events: tagged ? [{ id: 'event-1' }] : [] }),
        ),
        http.post('/v1/tags/:id/members', async ({ request }) => {
          const body = (await request.json()) as { remove?: boolean };
          tagged = body.remove !== true;
          return HttpResponse.json({ changed: 1 });
        }),
      );
      const { result } = renderHook(
        () => ({ feed: useActivityFeed({ actorTags: ['champion'] }), bulk: useBulkTag() }),
        { wrapper: queryWrapper() },
      );
      await waitFor(() =>
        expect(result.current.feed.data?.pages[0]?.events).toHaveLength(tagged ? 1 : 0),
      );
      await act(() =>
        result.current.bulk.mutateAsync({ memberIds: ['member-1'], tag: 'champion', remove }),
      );
      await waitFor(() =>
        expect(result.current.feed.data?.pages[0]?.events).toHaveLength(tagged ? 1 : 0),
      );
    },
  );
});

it.each(['teamDomains', 'replySlaHours'] as const)(
  'returning to a fresh cached view after changing %s reloads derived data',
  async (setting) => {
    let changed = false;
    server.use(
      http.get('/v1/organisations/:id', () =>
        HttpResponse.json({ members: changed && setting === 'teamDomains' ? 1 : 2 }),
      ),
      http.get('/v1/activity/threads', () =>
        HttpResponse.json({ threads: changed ? [] : [{ id: 'thread-1' }] }),
      ),
      http.get('/v1/segments/:id', () =>
        HttpResponse.json({
          definition: {},
          memberCount: 2,
          evaluatedAt: changed ? null : '2026-10-11T00:00:00.000Z',
        }),
      ),
      http.post('/v1/reports/:id/run', () =>
        HttpResponse.json({ rows: [{ members: changed && setting === 'teamDomains' ? 1 : 2 }] }),
      ),
      http.patch('/v1/settings', () => {
        changed = true;
        return HttpResponse.json({});
      }),
    );
    const wrapper = queryWrapper(true);
    const views = () => ({
      organisation: useOrganisation('domain:acme.io', { team: false }),
      threads: useBusyThreads({ team: false, needsReply: true }),
      segment: useSegmentStatus('segment-1'),
      report: useReportRun(
        'report-1',
        {},
        { format: 'json', theme: 'light', palette: 'categorical' },
      ),
    });
    const initial = renderHook(views, { wrapper });
    await waitFor(() => {
      expect(initial.result.current.organisation.data?.members).toBe(2);
      expect(initial.result.current.threads.data?.pages[0]?.threads).toHaveLength(1);
      expect(initial.result.current.segment.data?.evaluatedAt).toBe('2026-10-11T00:00:00.000Z');
      expect(initial.result.current.report.data?.rows[0]?.members).toBe(2);
    });
    initial.unmount();
    const settings = renderHook(useSetWorkspaceSettings, { wrapper });
    await act(() =>
      settings.result.current.mutateAsync(
        setting === 'teamDomains' ? { teamDomains: ['acme.io'] } : { replySlaHours: 48 },
      ),
    );
    settings.unmount();
    // Navigate back while the original ten-second cache entry is still fresh.
    const returned = renderHook(views, { wrapper });
    await waitFor(() => {
      expect(returned.result.current.organisation.data?.members).toBe(
        setting === 'teamDomains' ? 1 : 2,
      );
      expect(returned.result.current.threads.data?.pages[0]?.threads).toHaveLength(0);
      // Settings mark materialised membership stale; they do not synchronously walk it.
      expect(returned.result.current.segment.data?.evaluatedAt).toBeNull();
      expect(returned.result.current.segment.data?.memberCount).toBe(2);
      expect(returned.result.current.report.data?.rows[0]?.members).toBe(
        setting === 'teamDomains' ? 1 : 2,
      );
    });
  },
);
