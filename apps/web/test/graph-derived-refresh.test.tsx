import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, expect, it } from 'vitest';
import {
  useBulkUnmerge,
  useDecide,
  useMergeMembers,
  useSplitIdentity,
  useUndoBulkAction,
  useUnmerge,
} from '../src/api/queries.js';
import { useReportRun } from '../src/api/reports.js';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

it('refreshes mounted presence when the member being viewed survives a manual merge', async () => {
  let merged = false;
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json({
        from: '2026-10-01',
        to: '2026-10-03',
        sources: [],
        perDay: [],
        days: [1, ...(merged ? [2] : [])].map((day) => ({
          day: `2026-10-0${day}`,
          // One community per day, so the merged history is a second row: the
          // table is one row per person and community.
          connectionId: `source-${day}`,
          memberId: 'mem-1',
          name: 'Priya Raghunathan',
          bases: ['last_seen'],
          firstAt: null,
          lastAt: null,
          daysVisited: 1,
          contributions: 0,
        })),
      }),
    ),
    http.post('/v1/members/:id/merge', () => {
      merged = true;
      return HttpResponse.json({
        memberId: 'mem-1',
        merged: ['mem-2'],
        auditIds: [],
        profilesRebuilt: 1,
      });
    }),
  );
  const { user, router } = mountAt('/members/mem-1');
  const presence = await screen.findByRole('region', { name: 'Community presence' });
  await waitFor(() => expect(presence).toHaveTextContent('Seen on a source'));
  const before = presence.textContent;
  await user.click(screen.getByRole('button', { name: 'Member actions' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Merge with…' }));
  await user.type(await screen.findByRole('textbox', { name: /Merge .* with…/ }), 'grace');
  await user.click(await screen.findByRole('button', { name: /Grace Hopper/ }));
  await user.type(
    await screen.findByRole('textbox', { name: 'Why are they one person? (optional)' }),
    'Confirmed together',
  );
  await user.click(screen.getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(merged).toBe(true));
  expect(router.state.location.pathname).toBe('/members/mem-1');
  await waitFor(() => expect(presence.textContent).not.toBe(before));
});

it.each(['merge', 'split', 'unmerge', 'decide', 'bulk-unmerge', 'bulk-undo', 'dry-run'] as const)(
  'refreshes retained reports after %s, preserving a dry-run cache',
  async (kind) => {
    let members = 2;
    let reportRequests = 0;
    server.use(
      http.post('/v1/reports/:id/run', () => {
        reportRequests++;
        return HttpResponse.json({ rows: [{ members }], columns: ['members'] });
      }),
      http.post('/v1/members/:id/merge', () => {
        members = 1;
        return HttpResponse.json({ memberId: 'mem-1', merged: ['mem-2'], auditIds: [] });
      }),
    );
    server.use(
      http.post('/v1/members/:id/split', () => {
        members = 3;
        return HttpResponse.json({});
      }),
      http.delete('/v1/links/:id', () => {
        members = 3;
        return HttpResponse.json({});
      }),
      http.post('/v1/review/*', () => {
        members = 1;
        return HttpResponse.json({ decision: 'merge', memberId: 'mem-1' });
      }),
      http.post('/v1/merges\\:bulk-undo', async ({ request }) => {
        const body = (await request.json()) as { dry_run?: boolean };
        if (!body.dry_run) members = 3;
        return HttpResponse.json({ dryRun: body.dry_run === true });
      }),
      http.post('/v1/audit-groups/:id/undo', () => {
        members = 3;
        return HttpResponse.json({});
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    client.setQueryData(['reports'], { reports: [{ id: 'report-1' }] });
    const report = () =>
      useReportRun('report-1', {}, { format: 'json', theme: 'light', palette: 'categorical' });
    const before = renderHook(report, { wrapper });
    await waitFor(() => expect(before.result.current.data?.rows[0]?.members).toBe(2));
    before.unmount();
    const mutation = renderHook(
      () => ({
        merge: useMergeMembers(),
        split: useSplitIdentity(),
        unmerge: useUnmerge(),
        decide: useDecide({ status: 'open' }),
        bulk: useBulkUnmerge(),
        undo: useUndoBulkAction(),
      }),
      { wrapper },
    );
    await act(async () => {
      const hooks = mutation.result.current;
      if (kind === 'merge')
        await hooks.merge.mutateAsync({
          memberId: 'mem-1',
          otherMemberId: 'mem-2',
          reason: 'Same person',
        });
      else if (kind === 'split')
        await hooks.split.mutateAsync({ memberId: 'mem-1', identityId: 'id-1' });
      else if (kind === 'unmerge') await hooks.unmerge.mutateAsync({ linkId: 'link-1' });
      else if (kind === 'decide')
        await hooks.decide.mutateAsync({ id: 'rev-1', decision: 'merge', reason: 'Same person' });
      else if (kind === 'bulk-undo') await hooks.undo.mutateAsync({ groupId: 'group-1' });
      else
        await hooks.bulk.mutateAsync({
          filter: {},
          reason: 'Different people',
          dryRun: kind === 'dry-run',
        });
    });
    mutation.unmount();
    const after = renderHook(report, { wrapper });
    await waitFor(() => expect(after.result.current.data?.rows[0]?.members).toBe(members));
    expect(reportRequests).toBe(kind === 'dry-run' ? 1 : 2);
    expect(client.getQueryState(['reports'])?.isInvalidated).toBe(false);
  },
);
