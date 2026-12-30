import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { CircleConfig } from '../../../packages/connectors/circle/src/config.js';
import type { ConnectorSetup } from '../src/api/sources.js';
import { SavedConnectorSettings } from '../src/screens/SavedConnectorSettings.js';
import { mountAt } from './render.js';
import { server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

vi.mock('../src/ui/SettingsLeaveGuard.js', () => ({ SettingsLeaveGuard: () => null }));
const setup: ConnectorSetup = {
  kind: 'circle',
  source: 'circle',
  idScope: 'instance',
  inputs: [
    { name: 'token', label: 'Admin API v2 token', kind: 'secret', required: true },
    { name: 'communityId', label: 'Community ID', kind: 'string', required: false },
    { name: 'headlessMemberId', label: 'Fixed admin member ID', kind: 'string', required: false },
    { name: 'courseIds', label: 'Courses', kind: 'json', required: false },
    { name: 'chatEnabled', label: 'Chat collection', kind: 'boolean', required: false },
    { name: 'presenceEnabled', label: 'Presence', kind: 'boolean', required: false },
    {
      name: 'monthlyRequestBudget',
      label: 'Monthly OCMGR request budget',
      kind: 'json',
      required: true,
    },
    { name: 'pageSize', label: 'Records per API request', kind: 'json', required: false },
    ...['posts', 'comments', 'events', 'enabled'].map((name) => ({
      name,
      label: name,
      kind: 'boolean' as const,
      required: false,
    })),
  ],
  humanSteps: [],
  verify: { description: 'Verify Circle' },
};
const baseline = CircleConfig.parse({
  communityId: '641464',
  headlessMemberId: '100596196',
  courseIds: ['2932941'],
  monthlyRequestBudget: 1000,
  pageSize: 2,
  attendanceEvents: [{ eventId: '38067811', spaceId: '2932694' }],
});
function mount(config: Record<string, unknown> = baseline, description = setup) {
  const restart = vi.fn(async () => ({ status: 'enqueued' as const }));
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const tree = (value: Record<string, unknown>) => (
    <QueryClientProvider client={client}>
      <SavedConnectorSettings
        connectionId="circle-test"
        config={value}
        setup={description}
        onRestart={restart}
        importing={false}
      />
    </QueryClientProvider>
  );
  const view = render(tree(config));
  return {
    restart,
    user: userEvent.setup(),
    refresh: (value: Record<string, unknown>) => view.rerender(tree(value)),
  };
}

it('shows only reviewed collection fields, hides advanced limits, and patches changed keys only', async () => {
  const requests: unknown[] = [];
  let persisted = baseline;
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      const body = (await request.json()) as { config: Record<string, unknown> };
      requests.push(body);
      persisted = CircleConfig.parse({ ...persisted, ...body.config });
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user, refresh, restart } = mount();
  expect(screen.queryByLabelText('Admin API v2 token')).toBeNull();
  expect(screen.queryByLabelText('Community ID')).toBeNull();
  expect(screen.queryByLabelText('Fixed admin member ID')).toBeNull();
  expect(screen.queryByLabelText('Courses')).toBeNull();
  expect(screen.queryByLabelText('Chat collection')).toBeNull();
  expect(screen.queryByLabelText('Presence')).toBeNull();
  expect(screen.getByLabelText('Monthly OCMGR request budget')).not.toBeVisible();
  expect(screen.getByRole('button', { name: 'Save collection settings' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('posts'), 'false');
  await user.click(screen.getByText('Advanced limits'));
  await user.clear(screen.getByLabelText('Records per API request'));
  await user.type(screen.getByLabelText('Records per API request'), '100');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  await screen.findByRole('status');
  expect(requests).toEqual([
    { expected: { config: { posts: true, pageSize: 2 } }, config: { posts: false, pageSize: 100 } },
  ]);
  expect(restart).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Restart import' }));
  await waitFor(() => expect(restart).toHaveBeenCalledOnce());
  expect(persisted).toEqual({ ...baseline, posts: false, pageSize: 100 });
  refresh(persisted);
  expect(screen.getByLabelText('Records per API request')).toHaveValue(100);
  expect(screen.getByRole('button', { name: 'Save collection settings' })).toBeDisabled();
});

it('changes the days until a Tightknit journey is stalled, with nothing about Circle', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user } = mount(
    { communityName: 'Ours', stalledAfterDays: '30' },
    {
      ...setup,
      kind: 'tightknit',
      inputs: [
        { name: 'communityName', label: 'Community name', kind: 'string', required: true },
        {
          name: 'stalledAfterDays',
          label: 'Days without progress',
          kind: 'string',
          required: false,
          options: ['7', '14', '30'],
          description: 'Default: 14.',
        },
      ],
    },
  );
  const days = screen.getByRole('combobox', { name: 'Days without progress' });
  expect(days).toHaveValue('30');
  expect(screen.queryByLabelText('Community name')).toBeNull();
  expect(screen.queryByText(/reconciliation|Circle|Advanced/)).toBeNull();
  await user.selectOptions(days, '7 days');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Settings saved.');
  await user.selectOptions(days, 'Use connector default');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  await waitFor(() =>
    expect(requests).toEqual([
      { expected: { config: { stalledAfterDays: '30' } }, config: { stalledAfterDays: '7' } },
      { expected: { config: { stalledAfterDays: '30' } }, config: { stalledAfterDays: null } },
    ]),
  );
});

it('uses the server schema for invalid bounds and preserves the draft for correction', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      const body = (await request.json()) as { config: Record<string, unknown> };
      requests.push(body);
      const parsed = CircleConfig.safeParse({ ...baseline, ...body.config });
      return parsed.success
        ? HttpResponse.json({ id: 'circle-test' })
        : HttpResponse.json(
            {
              error: { code: 'VALIDATION', message: 'pageSize must be at most 100' },
            },
            { status: 400 },
          );
    }),
  );
  const { user } = mount();
  await user.click(screen.getByText('Advanced limits'));
  await user.clear(screen.getByLabelText('Records per API request'));
  await user.type(screen.getByLabelText('Records per API request'), '101');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('pageSize must be at most 100');
  expect(screen.getByLabelText('Records per API request')).toHaveValue(101);
  expect(screen.queryByRole('status')).toBeNull();
  await user.clear(screen.getByLabelText('Records per API request'));
  await user.type(screen.getByLabelText('Records per API request'), '100');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  await screen.findByRole('status');
  expect(requests).toEqual([
    { expected: { config: { pageSize: 2 } }, config: { pageSize: 101 } },
    { expected: { config: { pageSize: 2 } }, config: { pageSize: 100 } },
  ]);
});

it('does not overwrite unrelated settings refreshed while the form is dirty', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user, refresh } = mount();
  await user.selectOptions(screen.getByLabelText('comments'), 'false');
  refresh({ ...baseline, monthlyRequestBudget: 1200, chatEnabled: true });
  expect(screen.getByLabelText('comments')).toHaveValue('false');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  await screen.findByRole('status');
  expect(requests).toEqual([
    { expected: { config: { comments: true } }, config: { comments: false } },
  ]);
  await waitFor(() =>
    expect(screen.getByLabelText('Monthly OCMGR request budget')).toHaveValue(1200),
  );
});

it('keeps missing optional values as defaults and uses null to reset only an edited field', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user } = mount();
  expect(screen.getByLabelText('enabled')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('comments'), '');
  await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
  await screen.findByRole('status');
  expect(requests).toEqual([
    { expected: { config: { comments: true } }, config: { comments: null } },
  ]);
});

it('fails closed for unreviewed connectors or fields whose descriptor becomes secret', () => {
  const { unmount } = render(
    <SavedConnectorSettings
      connectionId="x"
      config={baseline}
      setup={{ ...setup, kind: 'unknown' }}
      onRestart={async () => ({ status: 'enqueued' })}
      importing={false}
    />,
  );
  expect(screen.queryByRole('region', { name: 'Collection settings' })).toBeNull();
  unmount();
  mount(baseline, {
    ...setup,
    inputs: setup.inputs.map((input) => ({ ...input, kind: 'secret' })),
  });
  expect(screen.queryByRole('region', { name: 'Collection settings' })).toBeNull();
});

it.each([
  ['owner', true],
  ['member', false],
] as const)(
  'exposes the settings on the source page only to %s appropriately',
  async (role, visible) => {
    setAuth({ role });
    let savedConfig = baseline;
    const imports: unknown[] = [];
    let workerReady = false;
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...SOURCE_FIXTURES[0],
              kind: 'circle',
              connector: 'circle',
              name: 'Circle',
              authKind: 'secret',
            },
          ],
        }),
      ),
      http.get('/v1/connectors/circle', () => HttpResponse.json(setup)),
      http.get('/v1/connections/c1', () =>
        HttpResponse.json({ id: 'c1', config: savedConfig, credentials: ['token'] }),
      ),
      http.patch('/v1/connections/c1', async ({ request }) => {
        const body = (await request.json()) as { config: Record<string, unknown> };
        savedConfig = CircleConfig.parse({ ...savedConfig, ...body.config });
        return HttpResponse.json({ id: 'c1' });
      }),
      http.post('/v1/connections/c1/backfill', async ({ request }) => {
        imports.push(await request.json());
        return HttpResponse.json(
          { status: workerReady ? 'enqueued' : 'no_worker' },
          { status: 202 },
        );
      }),
    );
    const { user } = mountAt('/sources/c1?tab=settings');
    await screen.findByRole('heading', { name: 'Connection' });
    if (visible) {
      await screen.findByRole('region', { name: 'Collection settings' });
      await user.selectOptions(screen.getByLabelText('posts'), 'false');
      await user.click(screen.getByRole('button', { name: 'Save collection settings' }));
      await screen.findByText(
        'Settings saved. Restart the import to apply the changed collection settings.',
      );
      expect(imports).toEqual([]);
      await user.click(screen.getByRole('button', { name: 'Restart import' }));
      await waitFor(() => expect(imports).toEqual([{ cursor: null }]));
      expect(
        await screen.findByText('No worker is available. Start a worker, then retry.'),
      ).toBeVisible();
      expect(screen.getByRole('button', { name: 'Restart import' })).toBeEnabled();
      expect(screen.queryByText('Import queued with the saved settings.')).toBeNull();
      workerReady = true;
      await user.click(screen.getByRole('button', { name: 'Restart import' }));
      await waitFor(() => expect(imports).toEqual([{ cursor: null }, { cursor: null }]));
      await screen.findByText('Import queued with the saved settings.');
      expect(
        screen.queryByText(
          'Settings saved. Restart the import to apply the changed collection settings.',
        ),
      ).toBeNull();
    } else expect(screen.queryByRole('region', { name: 'Collection settings' })).toBeNull();
  },
);
