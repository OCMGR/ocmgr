import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import * as reader from '../src/lib/slack-export.js';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';

afterEach(() => vi.restoreAllMocks());
const preview = {
  people: 1,
  channels: 1,
  teamId: 'TTEST',
  batchCount: 1,
  async *batches() {
    yield {
      batchId: 'a'.repeat(64),
      observedAt: '2026-01-01T00:00:00.000Z',
      kind: 'users' as const,
      records: [{ id: 'UTEST', name: 'person' }],
    };
  },
};
it('offers a ZIP instead of server fields and retries on the same connection', async () => {
  vi.spyOn(reader, 'readSlackArchive').mockResolvedValue(preview);
  let attempts = 0;
  const ids: string[] = [];
  server.use(
    http.post('/v1/connections/:id/slack-export', ({ params }) => {
      ids.push(String(params.id));
      if (++attempts === 1)
        return HttpResponse.json(
          { error: { code: 'UNAVAILABLE', message: 'Temporary failure' } },
          { status: 503 },
        );
      return HttpResponse.json({ inbound_event_id: 'receipt', duplicate: false }, { status: 202 });
    }),
  );
  const { user } = mountAt('/sources/connect/slack-export');
  const input = await screen.findByLabelText('Slack export ZIP');
  expect(screen.queryByLabelText('Export ZIP path')).toBeNull();
  expect(screen.queryByLabelText('Workspace id')).toBeNull();
  await user.upload(input, new File(['zip'], 'history.zip', { type: 'application/zip' }));
  expect(await screen.findByText('1 person · 1 public channel')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Import ZIP' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Retry this ZIP');
  await user.click(screen.getByRole('button', { name: 'Import ZIP' }));
  expect(await screen.findByRole('status')).toHaveTextContent('queued for import');
  expect(ids).toEqual(['created-source', 'created-source']);
  expect(recorded.filter((r) => r.method === 'POST' && r.path === '/v1/connections')).toHaveLength(
    1,
  );
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({ config: { browserUpload: true, teamId: 'TTEST' } });
});
it('opens upload settings from the export detail page and rejects a different workspace', async () => {
  vi.spyOn(reader, 'readSlackArchive').mockResolvedValue({ ...preview, teamId: 'TOTHER' });
  server.use(
    http.get('/v1/connections/c-export', () =>
      HttpResponse.json({ id: 'c-export', config: { connector: 'slack-export', teamId: 'TTEST' } }),
    ),
  );
  const { user } = mountAt('/sources/c-export');
  await user.click(await screen.findByRole('button', { name: 'Upload another ZIP' }));
  const region = await screen.findByRole('region', { name: 'Upload Slack export' });
  expect(within(region).queryByLabelText('Import path')).toBeNull();
  await user.upload(
    within(region).getByLabelText('Slack export ZIP'),
    new File(['zip'], 'history.zip', { type: 'application/zip' }),
  );
  await waitFor(() =>
    expect(within(region).getByRole('alert')).toHaveTextContent('does not match'),
  );
  expect(within(region).getByRole('button', { name: 'Import ZIP' })).toBeDisabled();
});
