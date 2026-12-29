import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { CircleAttendance } from '../src/screens/CircleAttendance.js';
import { CircleCourses } from '../src/screens/CircleCourses.js';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';

// Navigation protection has its own route-backed suite. Here we exercise the
// credential/config transmission boundary and toggle semantics in isolation.
vi.mock('../src/ui/SettingsLeaveGuard.js', () => ({ SettingsLeaveGuard: () => null }));

function mount(config: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <CircleCourses connectionId="circle-test" config={config} />
    </QueryClientProvider>,
  );
  return {
    client,
    user: userEvent.setup(),
    refreshConfig: (updated: Record<string, unknown>) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <CircleCourses connectionId="circle-test" config={updated} />
        </QueryClientProvider>,
      ),
  };
}

it('keeps Headless fields hidden until opted in and clears unsaved credentials on opt-out', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user, client, refreshConfig } = mount({ headlessMemberId: '2', courseIds: ['10'] });
  await user.click(screen.getByText('Course quiz results'));
  await user.type(screen.getByLabelText('Headless Auth token'), 'synthetic-secret-do-not-cache');
  await user.click(screen.getByLabelText('Import quiz results'));
  expect(screen.queryByLabelText('Headless Auth token')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    expected: {
      config: {
        attendanceEvents: null,
        chatAccessCheck: null,
        courseIds: ['10'],
        headlessMemberId: '2',
      },
    },
    config: { headlessMemberId: null, courseIds: [] },
  });
  await screen.findByRole('status');
  refreshConfig({ courseIds: [] });
  expect(screen.getByRole('button', { name: 'Save course settings' })).toBeDisabled();
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ),
  ).not.toContain('synthetic-secret');
  await user.click(screen.getByLabelText('Import quiz results'));
  expect(screen.getByLabelText('Headless Auth token')).toHaveValue('');
});

it('stores optional access through the existing vault path and never renders raw failures', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json(
        { error: { code: 'INTERNAL', message: 'private-provider-body' } },
        { status: 500 },
      );
    }),
  );
  const { user, client } = mount();
  await user.click(screen.getByText('Course quiz results'));
  expect(screen.queryByLabelText('Headless Auth token')).toBeNull();
  await user.click(screen.getByLabelText('Import quiz results'));
  await user.type(screen.getByLabelText('Headless Auth token'), 'synthetic-secret');
  await user.type(screen.getByLabelText('Admin community member ID'), '2');
  await user.type(screen.getByLabelText('Course IDs'), '10, 11');
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await screen.findByRole('alert');
  expect(requests[0]).toEqual({
    expected: { config: { courseIds: null, headlessMemberId: null } },
    config: { headlessMemberId: '2', courseIds: ['10', '11'] },
    credentials: { headlessAuthToken: 'synthetic-secret' },
  });
  expect(screen.queryByText('private-provider-body')).toBeNull();
  expect(client.getMutationCache().getAll()).toHaveLength(0);
});

it('says what is missing when the form cannot be saved, without sending it', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({});
    }),
  );
  const { user } = mount();
  await user.click(screen.getByText('Course quiz results'));
  await user.click(screen.getByLabelText('Import quiz results'));
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Enter the admin member ID and at least one numeric course ID.',
  );
  expect(requests).toEqual([]);
});

it('clears course selection after saving and then opting out in new-source setup', async () => {
  server.use(
    http.get('/v1/connectors/circle', () =>
      HttpResponse.json({
        kind: 'circle',
        source: 'circle',
        idScope: 'instance',
        humanSteps: [],
        verify: { description: 'Checks Circle access.' },
        inputs: [
          { name: 'token', label: 'Admin API v2 token', kind: 'secret', required: true },
          { name: 'monthlyRequestBudget', label: 'Monthly budget', kind: 'json', required: true },
          {
            name: 'headlessAuthToken',
            label: 'Headless Auth token',
            kind: 'secret',
            required: false,
          },
          {
            name: 'headlessMemberId',
            label: 'Headless admin member ID',
            kind: 'string',
            required: false,
          },
          { name: 'courseIds', label: 'Course space IDs', kind: 'json', required: false },
        ],
      }),
    ),
  );
  const { user } = mountAt('/sources/connect/circle');
  await user.type(await screen.findByLabelText('Admin API v2 token'), 'synthetic-admin');
  await user.type(screen.getByLabelText('Monthly budget'), '1000');
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  expect(screen.queryByLabelText(/Headless Auth token/)).toBeNull();
  const optIn = screen.getByLabelText(
    'Optional Headless access (course results or chat access check)',
  );
  await user.click(optIn);
  await user.type(screen.getByLabelText(/Headless Auth token/), 'synthetic-headless');
  await user.type(screen.getByLabelText(/Headless admin member ID/), '2');
  await user.click(screen.getByLabelText(/Course space IDs/));
  await user.paste('["10"]');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  await user.click(optIn);
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() =>
    expect(recorded.filter((request) => request.method === 'PATCH')).toHaveLength(1),
  );
  const patch = recorded.find((request) => request.method === 'PATCH')?.body as {
    config: Record<string, unknown>;
    credentials?: unknown;
  };
  expect(patch.config.courseIds).toEqual([]);
  expect(patch.config).not.toHaveProperty('headlessMemberId');
  expect(patch.credentials).toBeUndefined();
});

it('preserves the shared fixed actor when courses are disabled with a chat diagnostic configured', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user } = mount({
    headlessMemberId: '2',
    courseIds: ['10'],
    chatAccessCheck: { spaceId: '11', roomUuid: '78491644-48b5-4c66-9248-fb4287e5dcf9' },
  });
  await user.click(screen.getByText('Course quiz results'));
  await user.click(screen.getByLabelText('Import quiz results'));
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        expected: {
          config: {
            attendanceEvents: null,
            chatAccessCheck: { spaceId: '11', roomUuid: '78491644-48b5-4c66-9248-fb4287e5dcf9' },
            courseIds: ['10'],
            headlessMemberId: '2',
          },
        },
        config: { headlessMemberId: '2', courseIds: [] },
      },
    ]),
  );
});

it('keeps the fixed actor when courses are disabled while attendance events are selected', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user } = mount({
    headlessMemberId: '2',
    courseIds: ['10'],
    attendanceEvents: [{ eventId: '30', spaceId: '20' }],
  });
  await user.click(screen.getByText('Course quiz results'));
  await user.click(screen.getByLabelText('Import quiz results'));
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        expected: {
          config: {
            attendanceEvents: [{ eventId: '30', spaceId: '20' }],
            chatAccessCheck: null,
            courseIds: ['10'],
            headlessMemberId: '2',
          },
        },
        config: { headlessMemberId: '2', courseIds: [] },
      },
    ]),
  );
});

it('asks for a restart when the selection changes, not when only the token does', async () => {
  server.use(
    http.patch('/v1/connections/circle-test', () => HttpResponse.json({ id: 'circle-test' })),
  );
  const onScopeChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CircleCourses
        connectionId="circle-test"
        config={{ headlessMemberId: '2', courseIds: ['10', '12'] }}
        onScopeChange={onScopeChange}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByText('Course quiz results'));
  const ids = screen.getByLabelText('Course IDs');
  await user.clear(ids);
  await user.type(ids, '10  12,');
  expect(screen.getByRole('button', { name: 'Save course settings' })).toBeDisabled();
  await user.type(screen.getByLabelText('Headless Auth token'), 'synthetic-secret');
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await screen.findByRole('status');
  expect(onScopeChange).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText('Course IDs'), ', 11');
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await waitFor(() => expect(onScopeChange).toHaveBeenCalledOnce());
});

it.each([
  {
    form: 'courses',
    Form: CircleCourses,
    title: 'Course quiz results',
    config: { courseIds: ['10'] },
  },
  {
    form: 'attendance',
    Form: CircleAttendance,
    title: 'Live-event attendance',
    config: { attendanceEvents: [{ eventId: '30', spaceId: '20' }] },
  },
])(
  'follows a later admin change once the $form form has saved its own',
  async ({ Form, title, config }) => {
    const client = new QueryClient();
    const form = (headlessMemberId: string) => (
      <QueryClientProvider client={client}>
        <Form connectionId="c1" config={{ ...config, headlessMemberId }} />
      </QueryClientProvider>
    );
    const { rerender } = render(form('2'));
    const user = userEvent.setup();
    await user.click(screen.getByText(title));
    const admin = screen.getByLabelText(/Admin community member ID/);
    await user.clear(admin);
    await user.type(admin, '5');
    // An unsaved ID survives a refresh that brings somebody else's.
    rerender(form('3'));
    expect(admin).toHaveValue('5');
    rerender(form('5'));
    rerender(form('7'));
    expect(admin).toHaveValue('7');
  },
);
