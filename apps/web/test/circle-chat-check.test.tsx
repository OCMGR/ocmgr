import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { CircleChatCheck } from '../src/screens/CircleChatCheck.js';
import { server } from './server.js';

vi.mock('../src/ui/SettingsLeaveGuard.js', () => ({ SettingsLeaveGuard: () => null }));
const uuid = '78491644-48b5-4c66-9248-fb4287e5dcf9';
function mount(config: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const tree = (value: Record<string, unknown>) => (
    <QueryClientProvider client={client}>
      <CircleChatCheck connectionId="circle-test" config={value} />
    </QueryClientProvider>
  );
  const rendered = render(tree(config));
  return {
    client,
    user: userEvent.setup(),
    refreshConfig: (value: Record<string, unknown>) => rendered.rerender(tree(value)),
  };
}
it('saves only the selected diagnostic with the existing fixed actor and shows unsupported plainly', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
    http.post('/v1/connections/circle-test/verify', () =>
      HttpResponse.json({
        ok: false,
        message: 'synthetic-private-key',
        details: { chatAccess: { status: 'unsupported', hint: 'synthetic-private-key' } },
      }),
    ),
  );
  const { user, client } = mount({ headlessMemberId: '2', courseIds: ['10'] });
  await user.click(screen.getByText('Selected chat space'));
  await user.click(screen.getByLabelText('Select a community chat space'));
  expect(screen.getByLabelText('Fixed admin member ID')).toBeDisabled();
  await user.type(screen.getByLabelText('Chat space ID'), '11');
  await user.type(screen.getByLabelText('Chat room UUID'), uuid);
  await user.type(screen.getByLabelText('Chat thread ID (optional)'), '50');
  await user.type(
    screen.getByLabelText('Headless Auth token for chat check'),
    'synthetic-private-key',
  );
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('unsupported. No chat is imported.');
  expect(document.body).not.toHaveTextContent('synthetic-private-key');
  expect(requests).toEqual([
    {
      expected: { config: { chatAccessCheck: null, chatEnabled: null, headlessMemberId: '2' } },
      config: {
        headlessMemberId: '2',
        chatEnabled: false,
        chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: '50' },
      },
      credentials: { headlessAuthToken: 'synthetic-private-key' },
    },
  ]);
  expect(screen.getByLabelText('Headless Auth token for chat check')).toHaveValue('');
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain('synthetic-private-key');
});
it('removes only the diagnostic and never clears shared course access or echoes a provider error', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ error: { message: 'private-provider-detail' } }, { status: 500 });
    }),
  );
  const { user } = mount({
    headlessMemberId: '2',
    courseIds: ['10'],
    chatAccessCheck: { spaceId: '11', roomUuid: uuid },
  });
  await user.click(screen.getByText('Selected chat space'));
  await user.click(screen.getByLabelText('Select a community chat space'));
  await user.click(screen.getByRole('button', { name: 'Remove chat access check' }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        expected: {
          config: { chatAccessCheck: { spaceId: '11', roomUuid: uuid }, chatEnabled: null },
        },
        config: { chatAccessCheck: null, chatEnabled: false },
      },
    ]),
  );
  await screen.findByRole('alert');
  expect(screen.queryByText('private-provider-detail')).toBeNull();
});

it('keeps saved settings after verification transport failure and retries without resending credentials', async () => {
  const requests: unknown[] = [];
  let verifyCalls = 0;
  let failVerification: (() => void) | undefined;
  const verificationGate = new Promise<void>((resolve) => {
    failVerification = resolve;
  });
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
    http.post('/v1/connections/circle-test/verify', async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        await verificationGate;
        return HttpResponse.json(
          { error: { message: 'private-provider-detail' } },
          { status: 500 },
        );
      }
      return HttpResponse.json({ ok: true, message: 'Room binding verified.', details: {} });
    }),
  );
  const { user, client, refreshConfig } = mount({ headlessMemberId: '2' });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  await user.click(screen.getByText('Selected chat space'));
  await user.click(screen.getByLabelText('Select a community chat space'));
  await user.type(screen.getByLabelText('Chat space ID'), '11');
  await user.type(screen.getByLabelText('Chat room UUID'), uuid);
  await user.type(
    screen.getByLabelText('Headless Auth token for chat check'),
    'synthetic-private-key',
  );
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  await waitFor(() => expect(verifyCalls).toBe(1));
  expect(screen.getByLabelText('Headless Auth token for chat check')).toHaveValue('');
  failVerification?.();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Chat settings saved; verification failed.',
  );
  expect(screen.queryByText('private-provider-detail')).toBeNull();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['connection', 'circle-test'] });
  refreshConfig({ headlessMemberId: '2', chatAccessCheck: { spaceId: '11', roomUuid: uuid } });
  expect(screen.getByRole('alert')).toHaveTextContent('Chat settings saved; verification failed.');
  await user.click(screen.getByRole('button', { name: /^Check chat access$/ }));
  expect(await screen.findByRole('status')).toHaveTextContent('Room binding verified.');
  expect(verifyCalls).toBe(2);
  expect(requests).toHaveLength(1);
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain('synthetic-private-key');
});

it('requires an explicit collection choice and disables it when the selection is removed', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
    http.post('/v1/connections/circle-test/verify', () =>
      HttpResponse.json({ ok: true, message: 'Selected space verified.', details: {} }),
    ),
  );
  const { user } = mount({
    headlessMemberId: '2',
    chatAccessCheck: { spaceId: '11', roomUuid: uuid },
  });
  await user.click(screen.getByText('Selected chat space'));
  const collect = screen.getByLabelText('Import message metadata from this space');
  expect(collect).not.toBeChecked();
  await user.click(collect);
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  await screen.findByText('Selected space verified.');
  expect(requests[0]).toEqual({
    expected: {
      config: {
        chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: null },
        chatEnabled: null,
        headlessMemberId: '2',
      },
    },
    config: {
      headlessMemberId: '2',
      chatEnabled: true,
      chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: null },
    },
  });
  await user.click(screen.getByLabelText('Select a community chat space'));
  await user.click(screen.getByRole('button', { name: 'Remove chat access check' }));
  await screen.findByText('Chat selection removed; collection is disabled.');
  expect(requests[1]).toEqual({
    expected: { config: { chatAccessCheck: { spaceId: '11', roomUuid: uuid }, chatEnabled: null } },
    config: { chatAccessCheck: null, chatEnabled: false },
  });
});

it('clears a saved thread by sending null, because a merge would otherwise keep it', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
    http.post('/v1/connections/circle-test/verify', () =>
      HttpResponse.json({ ok: true, message: 'Room binding verified.', details: {} }),
    ),
  );
  const { user } = mount({
    headlessMemberId: '2',
    chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: '50' },
  });
  await user.click(screen.getByText('Selected chat space'));
  await user.clear(screen.getByLabelText('Chat thread ID (optional)'));
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  await screen.findByRole('status');
  expect(requests).toEqual([
    {
      expected: {
        config: {
          chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: '50' },
          chatEnabled: null,
          headlessMemberId: '2',
        },
      },
      config: {
        headlessMemberId: '2',
        chatEnabled: false,
        chatAccessCheck: { spaceId: '11', roomUuid: uuid, threadId: null },
      },
    },
  ]);
});

it('asks for a restart when a collecting selection changes, not for a diagnostic', async () => {
  server.use(
    http.patch('/v1/connections/circle-test', () => HttpResponse.json({ id: 'circle-test' })),
    http.post('/v1/connections/circle-test/verify', () =>
      HttpResponse.json({ ok: true, message: 'Room binding verified.', details: {} }),
    ),
  );
  const onScopeChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CircleChatCheck
        connectionId="circle-test"
        config={{ headlessMemberId: '2', chatAccessCheck: { spaceId: '11', roomUuid: uuid } }}
        onScopeChange={onScopeChange}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByText('Selected chat space'));
  await user.type(screen.getByLabelText('Chat thread ID (optional)'), '50');
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  await screen.findByText('Room binding verified.');
  expect(onScopeChange).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText('Import message metadata from this space'));
  await user.click(screen.getByRole('button', { name: 'Save and check chat access' }));
  await waitFor(() => expect(onScopeChange).toHaveBeenCalledOnce());
});
