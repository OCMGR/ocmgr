import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, expect, it } from 'vitest';
import { useMemberSelectionAction } from '../src/api/queries/member-selection.js';
import { useBulkSegment, useSetCustomField, useSetWorkspaceSettings } from '../src/api/queries.js';
import { useReportRun } from '../src/api/reports.js';
import { useRefreshSegment, useSaveSegment, useSegmentMembership } from '../src/api/segments.js';
import { SourceIntake } from '../src/screens/SourceIntake.js';
import { ToneSummary } from '../src/ui/ToneSummary.js';
import { reset, server } from './server.js';

beforeEach(reset);

function queryContext() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 10_000, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

it.each([
  'save',
  'refresh',
  'member-add',
  'member-remove',
  'bulk-add',
  'bulk-remove',
  'partial-bulk',
  'custom-field',
] as const)('refreshes retained segment reports and mounted tone after %s', async (operation) => {
  let members = 1;
  let writes = 0;
  let reportRequests = 0;
  const changed = () => {
    members = 2;
    writes++;
    return HttpResponse.json({ id: 'segment-1', name: 'Selected', added: 1, removed: 1 });
  };
  server.use(
    http.post('/v1/reports/:id/run', () => {
      reportRequests++;
      return HttpResponse.json({ rows: [{ members }], columns: ['members'] });
    }),
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: members, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
    http.patch('/v1/segments/:id', changed),
    http.post('/v1/segments/:id/refresh', changed),
    http.post('/v1/segments/:id/members/remove', () =>
      operation === 'partial-bulk' && writes > 0
        ? HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'second batch failed' } },
            { status: 500 },
          )
        : changed(),
    ),
    http.post('/v1/segments/:id/members', changed),
    http.post('/v1/members/:id/custom-fields', changed),
  );
  const { client, wrapper } = queryContext();
  client.setQueryData(['reports'], { reports: [{ id: 'segment-report' }] });
  const report = () =>
    useReportRun('segment-report', {}, { format: 'json', theme: 'light', palette: 'categorical' });
  const before = renderHook(report, { wrapper });
  render(<ToneSummary segment="segment-1" />, { wrapper });
  await waitFor(() => expect(before.result.current.data?.rows[0]?.members).toBe(1));
  expect(await screen.findByText('1 judged threads')).toBeInTheDocument();
  before.unmount();

  const mutation = renderHook(
    () => ({
      save: useSaveSegment(),
      refresh: useRefreshSegment(),
      membership: useSegmentMembership(),
      bulk: useBulkSegment(),
      custom: useSetCustomField(),
    }),
    { wrapper },
  );
  await act(async () => {
    const hooks = mutation.result.current;
    if (operation === 'save')
      await hooks.save.mutateAsync({ id: 'segment-1', name: 'Selected', definition: {} });
    else if (operation === 'refresh') await hooks.refresh.mutateAsync('segment-1');
    else if (operation === 'custom-field')
      await hooks.custom.mutateAsync({ memberId: 'member-1', field: 'stage', value: 'active' });
    else if (operation.startsWith('member'))
      await hooks.membership.mutateAsync({
        segmentId: 'segment-1',
        memberIds: ['member-1'],
        remove: operation === 'member-remove',
      });
    else {
      const result = hooks.bulk.mutateAsync({
        segment: 'segment-1',
        memberIds: Array.from(
          { length: operation === 'partial-bulk' ? 501 : 1 },
          (_, i) => `m-${i}`,
        ),
        remove: operation === 'bulk-remove' || operation === 'partial-bulk',
      });
      if (operation === 'partial-bulk')
        await expect(result).rejects.toThrow(
          'Processed 500 of 501 people and removed 1 manual assignment. second batch failed',
        );
      else await result;
    }
  });
  const after = renderHook(report, { wrapper });
  await waitFor(() => expect(after.result.current.data?.rows[0]?.members).toBe(2));
  expect(reportRequests).toBe(2);
  expect(await screen.findByText('2 judged threads')).toBeInTheDocument();
  expect(client.getQueryState(['reports'])?.isInvalidated).toBe(false);
});

it.each([false, undefined])(
  'refreshes cached report personal data only when its setting changes (%s)',
  async (personal) => {
    let name: string | null = 'Previously allowed name';
    let requests = 0;
    const receipt = {
      id: 'receipt-1',
      connectionId: 'connection-1',
      receivedAt: '2026-10-11T12:00:00Z',
      providerEventId: 'provider-1',
      status: 'processed',
      verified: true,
      redacted: false,
    };
    server.use(
      http.get('/v1/inbound', () => HttpResponse.json({ events: [receipt] })),
      http.get('/v1/inbound/:id', () =>
        HttpResponse.json({
          ...receipt,
          payloadVisible: name !== null,
          ...(name === null ? {} : { payload: { name } }),
        }),
      ),
      http.post('/v1/reports/:id/run', () => {
        requests++;
        return HttpResponse.json({ rows: [{ display_name: name }], columns: ['display_name'] });
      }),
      http.patch('/v1/settings', async ({ request }) => {
        const body = (await request.json()) as { events_include_personal_data?: boolean };
        if (body.events_include_personal_data === false) name = null;
        return HttpResponse.json({});
      }),
    );
    const { wrapper } = queryContext();
    const report = () =>
      useReportRun('people-report', {}, { format: 'json', theme: 'light', palette: 'categorical' });
    const before = renderHook(report, { wrapper });
    render(<SourceIntake connectionId="connection-1" />, { wrapper });
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect event receipt-1' }));
    expect(await screen.findByText(/Previously allowed name/)).toBeInTheDocument();
    await waitFor(() => expect(before.result.current.data?.rows[0]?.display_name).toBe(name));
    before.unmount();
    const mutation = renderHook(useSetWorkspaceSettings, { wrapper });
    await act(async () => {
      await mutation.result.current.mutateAsync(
        personal === undefined ? { replySlaHours: 12 } : { eventsIncludePersonalData: personal },
      );
    });
    const after = renderHook(report, { wrapper });
    await waitFor(() => expect(after.result.current.data?.rows[0]?.display_name).toBe(name));
    expect(requests).toBe(personal === undefined ? 1 : 2);
    if (personal === false) {
      expect(
        await screen.findByRole('link', { name: 'Include personal data in events' }),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Previously allowed name/)).not.toBeInTheDocument();
    }
  },
);

it('reports the committed tag removals when a later chunk fails', async () => {
  const { wrapper } = queryContext();
  let writes = 0;
  server.use(
    http.post('/v1/tags/champion/members', () =>
      ++writes === 1
        ? HttpResponse.json({ changed: 2 })
        : HttpResponse.json({ error: { code: 'CONFLICT', message: 'changed' } }, { status: 409 }),
    ),
  );
  const { result } = renderHook(useMemberSelectionAction, { wrapper });
  await act(async () => {
    await expect(
      result.current.mutateAsync({
        ids: Array.from({ length: 501 }, (_, i) => String(i)),
        kind: 'tag',
        remove: true,
        target: 'champion',
        progress: () => {},
      }),
    ).rejects.toThrow('Untagged 2 of 501. changed');
  });
});
