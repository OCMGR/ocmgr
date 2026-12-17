import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, expect, it } from 'vitest';
import {
  useDeleteRoutingRule,
  useMemberDeliveries,
  useUpdateRoutingRule,
} from '../src/api/queries/routing.js';
import {
  useActivityFeed,
  useOrganisationAlias,
  useSetCustomField,
  useStats,
} from '../src/api/queries.js';
import { useReportRun } from '../src/api/reports.js';
import { useSegmentFields, useSegments } from '../src/api/segments.js';
import { useDeleteTag } from '../src/api/tags.js';
import { mountAt } from './render.js';
import { reset, STATS, server } from './server.js';

beforeEach(reset);

it.each(['disable', 'delete'])(
  'refreshes retained member delivery receipts when a rule is %s',
  async (action) => {
    let status = 'pending';
    let requests = 0;
    server.use(
      http.get('/v1/routing-deliveries', () => {
        requests++;
        return HttpResponse.json({
          deliveries: [{ id: 'held', status, activityId: 'activity-1' }],
        });
      }),
      http.patch('/v1/routing-rules/:id', () => {
        status = 'skipped';
        return HttpResponse.json({ id: 'rule-1', enabled: false });
      }),
      http.post('/v1/routing-rules/:id/delete', () => {
        status = 'skipped';
        return HttpResponse.json({ id: 'rule-1' });
      }),
    );
    const { wrapper } = queryContext();
    const read = () => useMemberDeliveries('mem-1');
    const before = renderHook(read, { wrapper });
    await waitFor(() => expect(before.result.current.data?.deliveries[0]?.status).toBe('pending'));
    before.unmount();
    const writes = renderHook(
      () => ({ update: useUpdateRoutingRule(), remove: useDeleteRoutingRule() }),
      { wrapper },
    );
    await act(async () => {
      if (action === 'disable')
        await writes.result.current.update.mutateAsync({ id: 'rule-1', enabled: false });
      else await writes.result.current.remove.mutateAsync('rule-1');
    });
    const after = renderHook(read, { wrapper });
    await waitFor(() => expect(after.result.current.data?.deliveries[0]?.status).toBe('skipped'));
    expect(requests).toBe(2);
  },
);

function queryContext(
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 30_000, gcTime: Infinity },
      mutations: { retry: false },
    },
  }),
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

it.each([false, true])(
  'refreshes organisation-derived reads after alias remove=%s while preserving deferred segment membership',
  async (remove) => {
    let changed = false;
    server.use(
      http.post('/v1/organisations/aliases', () => {
        changed = true;
        return HttpResponse.json({ changed: true });
      }),
      http.post('/v1/organisations/aliases/remove', () => {
        changed = true;
        return HttpResponse.json({ changed: true });
      }),
      http.get('/v1/stats', () =>
        HttpResponse.json({ ...STATS, organisations: changed ? (remove ? 2 : 1) : remove ? 1 : 2 }),
      ),
      http.get('/v1/segments', () =>
        HttpResponse.json({
          segments: [
            {
              id: 'seg-org',
              name: 'Company filter',
              definition: {},
              evaluatedAt: changed ? null : '2026-10-11T00:00:00.000Z',
              memberCount: 3,
            },
          ],
        }),
      ),
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: Array.from({ length: changed ? 2 : 1 }, (_, n) => ({ id: `activity-${n}` })),
        }),
      ),
    );
    const { client, wrapper } = queryContext();
    client.setQueryData(['reports'], { reports: [] });
    const reads = renderHook(
      () => ({
        stats: useStats(),
        segments: useSegments(),
        feed: useActivityFeed({ organisation: 'domain:canonical.test' }),
        alias: useOrganisationAlias(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(reads.result.current.feed.data?.pages[0]?.events).toHaveLength(1));
    await waitFor(() =>
      expect(reads.result.current.segments.data?.segments[0]?.evaluatedAt).toBe(
        '2026-10-11T00:00:00.000Z',
      ),
    );
    await act(async () => {
      await reads.result.current.alias.mutateAsync({
        canonical: 'domain:canonical.test',
        alias: 'domain:alias.test',
        remove,
      });
    });
    await waitFor(() =>
      expect(reads.result.current.stats.data?.organisations).toBe(remove ? 2 : 1),
    );
    await waitFor(() => expect(reads.result.current.feed.data?.pages[0]?.events).toHaveLength(2));
    await waitFor(() =>
      expect(reads.result.current.segments.data?.segments[0]?.evaluatedAt).toBeNull(),
    );
    expect(reads.result.current.segments.data?.segments[0]?.memberCount).toBe(3);
    expect(client.getQueryState(['reports'])?.isInvalidated).toBe(false);
  },
);

it('refreshes community counts and a retained report after archiving the team tag', async () => {
  let people = 1;
  let requests = 0;
  server.use(
    http.get('/v1/stats', () => HttpResponse.json({ ...STATS, members: people })),
    http.post('/v1/reports/:id/run', () => {
      requests++;
      return HttpResponse.json({ rows: [{ people }], columns: ['people'] });
    }),
    http.post('/v1/tags/:id/delete', () => {
      people = 2;
      return HttpResponse.json({ id: 'tag-team', deleted: true });
    }),
  );
  const { wrapper } = queryContext();
  const report = () =>
    useReportRun('community', {}, { format: 'json', theme: 'light', palette: 'categorical' });
  const cached = renderHook(report, { wrapper });
  const reads = renderHook(() => ({ stats: useStats(), remove: useDeleteTag() }), { wrapper });
  await waitFor(() => expect(cached.result.current.data?.rows[0]?.people).toBe(1));
  await waitFor(() => expect(reads.result.current.stats.data?.members).toBe(1));
  cached.unmount();
  await act(async () => {
    await reads.result.current.remove.mutateAsync({ id: 'tag-team' });
  });
  await waitFor(() => expect(reads.result.current.stats.data?.members).toBe(2));
  const remounted = renderHook(report, { wrapper });
  await waitFor(() => expect(remounted.result.current.data?.rows[0]?.people).toBe(2));
  expect(requests).toBe(2);
});

it('refreshes a mounted profile report after the actual correction form writes a fragment', async () => {
  let title = 'Staff Engineer';
  server.use(
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [{ title }], columns: ['title'] }),
    ),
    http.post('/v1/members/:id/fragments', async ({ request }) => {
      const body = (await request.json()) as { value: string };
      title = body.value;
      return HttpResponse.json({ memberId: 'mem-1' }, { status: 201 });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  const { wrapper } = queryContext(queryClient);
  const report = renderHook(
    () => useReportRun('profile', {}, { format: 'json', theme: 'light', palette: 'categorical' }),
    { wrapper },
  );
  await waitFor(() => expect(report.result.current.data?.rows[0]?.title).toBe('Staff Engineer'));
  await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
  await user.click(await screen.findByRole('button', { name: 'Correct title' }));
  await user.clear(screen.getByLabelText('New title'));
  await user.type(screen.getByLabelText('New title'), 'Principal Engineer');
  await user.click(screen.getByRole('button', { name: 'Save correction' }));
  await waitFor(() => expect(title).toBe('Principal Engineer'));
  await waitFor(() =>
    expect(report.result.current.data?.rows[0]?.title).toBe('Principal Engineer'),
  );
});

it.each(['member', 'organisation-shared', 'organisation-only'])(
  'refreshes the filter vocabulary after a %s custom field write',
  async (subject) => {
    let created = false;
    let requests = 0;
    server.use(
      http.get('/v1/segments/fields', () => {
        requests++;
        return HttpResponse.json({
          fields: created
            ? [
                {
                  id: 'contact.custom.plan',
                  label: 'Plan',
                  group: 'contact',
                  type: 'string',
                  operators: ['is'],
                  example: { field: 'contact.custom.plan', op: 'is', value: 'Enterprise' },
                },
              ]
            : [],
        });
      }),
      http.post('/v1/members/:id/custom-fields', () => {
        created = true;
        return HttpResponse.json({});
      }),
      http.post('/v1/organisations/:id/custom-fields', async ({ request }) => {
        created = ((await request.json()) as { subject?: string }).subject === 'both';
        return HttpResponse.json({});
      }),
    );
    const mounted =
      subject === 'member' ? undefined : mountAt('/organisations/domain%3Alattice.dev?tab=about');
    // Populate the cache only after the session has selected its workspace.
    if (mounted) await screen.findByRole('button', { name: 'More details' });
    const { client, wrapper } = queryContext(mounted?.queryClient);
    client.setQueryDefaults(['segment-fields'], { gcTime: Infinity });
    const before = renderHook(useSegmentFields, { wrapper });
    await waitFor(() => expect(before.result.current.data?.fields).toEqual([]));
    before.unmount();
    if (mounted) {
      await mounted.user.click(await screen.findByRole('button', { name: 'More details' }));
      await mounted.user.type(await screen.findByLabelText('Organization field'), 'plan');
      await mounted.user.type(screen.getByLabelText('Organization field value'), 'Enterprise');
      if (subject === 'organisation-shared')
        await mounted.user.click(screen.getByLabelText('Share definition with members'));
      await mounted.user.click(screen.getByRole('button', { name: 'Save field' }));
      await waitFor(() => expect(screen.getByLabelText('Organization field')).toHaveValue(''));
    } else {
      const mutation = renderHook(useSetCustomField, { wrapper });
      await act(async () => {
        await mutation.result.current.mutateAsync({
          memberId: 'mem-1',
          field: 'plan',
          value: 'Enterprise',
        });
      });
    }
    const after = renderHook(useSegmentFields, { wrapper });
    await waitFor(() =>
      expect(after.result.current.data?.fields).toHaveLength(
        subject === 'organisation-only' ? 0 : 1,
      ),
    );
    expect(requests).toBe(subject === 'organisation-only' ? 1 : 2);
  },
);
