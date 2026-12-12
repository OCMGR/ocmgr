import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server } from './server.js';
import { SOURCE_FIXTURES, setupFixture } from './source-fixtures.js';

beforeEach(() => reset());

it('creates a bounded scheduled source with an explicit UTC cutoff and numeric page size', async () => {
  server.use(
    http.get('/v1/connectors/stackoverflow', () =>
      HttpResponse.json({
        ...setupFixture('stackoverflow'),
        inputs: [
          { name: 'tags', label: 'Tags', kind: 'json', required: true },
          { name: 'fromdate', label: 'Import history from (UTC)', kind: 'json', required: false },
          { name: 'pageSize', label: 'Page size', kind: 'json', required: false },
          { name: 'comments', label: 'Read directed comments', kind: 'boolean', required: false },
          { name: 'enabled', label: 'Enable recurring sync', kind: 'boolean', required: false },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/stackoverflow');
  await user.type(await screen.findByLabelText('Tags'), 'python');
  expect(screen.queryByLabelText(/Import history/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  const cutoff = screen.getByLabelText(/Import history from \(UTC\)/);
  expect(cutoff).toHaveAttribute('type', 'datetime-local');
  fireEvent.change(cutoff, { target: { value: '2026-11-03T19:00' } });
  await user.type(screen.getByRole('spinbutton', { name: /Page size/ }), '20');
  await user.selectOptions(
    screen.getByRole('combobox', { name: /Read directed comments/ }),
    'true',
  );
  await user.selectOptions(screen.getByRole('combobox', { name: /Enable recurring sync/ }), 'true');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    recorded.find((r) => r.path === '/v1/connections' && r.method === 'POST')?.body,
  ).toMatchObject({
    config: { tags: ['python'], fromdate: 1793732400, pageSize: 20, comments: true, enabled: true },
    credentials: {},
  });
  expect(recorded.some((r) => r.path.includes('backfill'))).toBe(false);
  // Clearing an explicitly saved cutoff removes it on retry instead of
  // silently retaining a narrowed import scope the form no longer displays.
  fireEvent.change(cutoff, { target: { value: '' } });
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() => expect(recorded.some((r) => r.method === 'PATCH')).toBe(true));
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    replace: true,
    expectedConfig: {},
    config: { tags: ['python'], pageSize: 20, comments: true, enabled: true },
  });
});

it.each([false, true])(
  'shows a successful public API connection with keyed=%s without a false missing capability',
  async (keyed) => {
    const connection = {
      ...SOURCE_FIXTURES[0],
      kind: 'stackoverflow',
      connector: 'stackoverflow',
      name: 'Stack Overflow',
      lastVerify: {
        ok: true,
        message: 'Stack Overflow tags and public API are reachable.',
        checkedAt: new Date().toISOString(),
        details: { keyed, quotaRemaining: 297 },
      },
    };
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })));
    const { user } = mountAt('/sources/c1');
    expect(await screen.findByRole('heading', { name: 'Stack Overflow', level: 1 })).toBeVisible();
    expect(screen.queryByText(/capability missing/)).toBeNull();
    expect(screen.queryByText('Keyed')).toBeNull();
    await user.click(
      within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
        name: 'Settings',
      }),
    );
    expect(
      await screen.findByText(keyed ? 'Configured' : 'Optional — public API quota'),
    ).toBeVisible();
  },
);
