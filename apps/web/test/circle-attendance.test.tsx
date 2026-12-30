import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { CircleAttendance } from '../src/screens/CircleAttendance.js';
import { server } from './server.js';

vi.mock('../src/ui/SettingsLeaveGuard.js', () => ({ SettingsLeaveGuard: () => null }));
function mount(config: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CircleAttendance connectionId="circle-test" config={config} />
    </QueryClientProvider>,
  );
  return { client, user: userEvent.setup() };
}
it('discovers events only on request, projects selection, and saves pairs without credentials', async () => {
  const requests: unknown[] = [];
  const discovers: unknown[] = [];
  server.use(
    http.get('/v1/connections/circle-test/discover', ({ request }) => {
      discovers.push({
        url: request.url,
        intent: request.headers.get('X-OCMGR-Evaluation-Intent'),
      });
      return HttpResponse.json({
        details: {
          private: 'NOT-CACHED',
          events: [
            {
              eventId: '30',
              spaceId: '20',
              name: 'Test event',
              startsAt: '2026-11-02T12:00:00Z',
              email: 'NOT-CACHED',
            },
          ],
          nextPage: null,
        },
      });
    }),
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const { user, client } = mount();
  await user.click(screen.getByText('Live-event attendance'));
  expect(discovers).toEqual([]);
  expect(screen.queryByRole('textbox')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Load events from Circle' }));
  await user.click(await screen.findByRole('checkbox', { name: /Test event/ }));
  await user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('community member ID');
  expect(requests).toEqual([]);
  await user.type(screen.getByLabelText(/Admin community member ID/), '2');
  await user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        expected: { config: { attendanceEvents: null, headlessMemberId: null } },
        config: { attendanceEvents: [{ eventId: '30', spaceId: '20' }], headlessMemberId: '2' },
      },
    ]),
  );
  expect(discovers).toEqual([
    { url: expect.stringContaining('resource_id=attendance-events'), intent: 'evaluate' },
  ]);
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ),
  ).not.toContain('NOT-CACHED');
});
it('stops at 25 selected events and says why', async () => {
  const event = (n: number) => ({
    eventId: String(n),
    spaceId: '20',
    name: `Event ${n}`,
    startsAt: '2026-11-02T12:00:00Z',
  });
  server.use(
    http.get('/v1/connections/circle-test/discover', () =>
      HttpResponse.json({
        details: { events: [event(1), event(2), event(3)], nextPage: null },
      }),
    ),
  );
  const saved = Array.from({ length: 24 }, (_, n) => ({
    eventId: String(n + 100),
    spaceId: '20',
  }));
  const { user } = mount({ headlessMemberId: '2', attendanceEvents: saved });
  await user.click(screen.getByText('Live-event attendance'));
  await user.click(screen.getByRole('button', { name: 'Load events from Circle' }));
  const first = await screen.findByRole('checkbox', { name: /Event 1/ });
  const second = screen.getByRole('checkbox', { name: /Event 2/ });
  expect(second).toBeEnabled();
  expect(screen.queryByText(/25 events is the limit/)).toBeNull();
  await user.click(first);
  expect(first).toBeChecked();
  expect(first).toBeEnabled();
  expect(second).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent(
    '25 events is the limit. Clear one to choose another.',
  );
  await user.click(first);
  expect(second).toBeEnabled();
});

it('displays observation time as unknown occurrence, pages the roster and resets after changing event', async () => {
  const calls: (string | null)[] = [];
  server.use(
    http.get('/v1/event-attendance', ({ request }) => {
      const query = new URL(request.url).searchParams;
      calls.push(query.get('cursor'));
      return HttpResponse.json({
        records: [
          {
            id: 'row',
            memberId: 'member',
            identityId: 'identity',
            connectionId: 'connection',
            name: 'Test member',
            eventId: '30',
            spaceId: '20',
            observedAt: '2026-11-02T12:00:00Z',
            occurredAt: null,
            basis: 'circle_attended_live_event_workflow',
          },
        ],
        nextCursor: query.get('cursor') ? null : 'next',
        coverage: 'Configured Circle live-event workflows only; occurrence time unavailable.',
      });
    }),
  );
  const { user } = mount({
    attendanceEvents: [
      { eventId: '30', spaceId: '20' },
      { eventId: '31', spaceId: '20' },
    ],
  });
  await user.click(screen.getByText('Live-event attendance'));
  await user.click(screen.getByRole('button', { name: 'Read attendance' }));
  expect(await screen.findByRole('link', { name: 'Test member' })).toHaveAttribute(
    'href',
    '/members/member',
  );
  expect(screen.getByText(/Occurrence time and duration are unavailable/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await waitFor(() => expect(calls).toEqual([null, 'next']));
  await user.selectOptions(screen.getByRole('combobox'), '31');
  expect(screen.queryByRole('link', { name: 'Test member' })).toBeNull();
});
it('keeps provider errors out of the page and mutation cache', async () => {
  server.use(
    http.get('/v1/connections/circle-test/discover', () =>
      HttpResponse.json({ error: { message: 'SECRET-ERROR' } }, { status: 500 }),
    ),
  );
  const { user, client } = mount();
  await user.click(screen.getByText('Live-event attendance'));
  await user.click(screen.getByRole('button', { name: 'Load events from Circle' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Circle events');
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ),
  ).not.toContain('SECRET-ERROR');
});

it('leaves a fixed admin that courses or chat still read as, and clears one only attendance used', async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch('/v1/connections/circle-test', async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ id: 'circle-test' });
    }),
  );
  const saved = { eventId: '30', spaceId: '20' };
  const shared = mount({ attendanceEvents: [saved], headlessMemberId: '2', courseIds: ['10'] });
  await shared.user.click(screen.getByText('Live-event attendance'));
  expect(screen.getByLabelText(/Admin community member ID/)).toBeDisabled();
  await shared.user.click(screen.getByRole('button', { name: 'Remove' }));
  await shared.user.click(screen.getByRole('button', { name: 'Save attendance events' }));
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
        config: { attendanceEvents: [] },
      },
    ]),
  );
  cleanup();
  requests.length = 0;

  const alone = mount({ attendanceEvents: [saved], headlessMemberId: '2' });
  await alone.user.click(screen.getByText('Live-event attendance'));
  expect(screen.getByLabelText(/Admin community member ID/)).toBeEnabled();
  await alone.user.click(screen.getByRole('button', { name: 'Remove' }));
  await alone.user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        expected: {
          config: {
            attendanceEvents: [{ eventId: '30', spaceId: '20' }],
            chatAccessCheck: null,
            courseIds: null,
            headlessMemberId: '2',
          },
        },
        config: { attendanceEvents: [], headlessMemberId: null },
      },
    ]),
  );
});

it('reads a deselected event by ID, with no selection left to pick from', async () => {
  const asked: (string | null)[] = [];
  server.use(
    http.get('/v1/event-attendance', ({ request }) => {
      asked.push(new URL(request.url).searchParams.get('event_id'));
      return HttpResponse.json({
        records: [
          {
            id: 'row',
            memberId: 'member',
            identityId: 'identity',
            name: 'Retained member',
            eventId: '29',
            spaceId: '20',
            observedAt: '2026-11-02T12:00:00Z',
            occurredAt: null,
            basis: 'circle_attended_live_event_workflow',
          },
        ],
        nextCursor: null,
        coverage: 'Configured Circle live-event workflows only; occurrence time unavailable.',
      });
    }),
  );
  const { user } = mount();
  await user.click(screen.getByText('Live-event attendance'));
  expect(screen.queryByRole('button', { name: 'Read attendance' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Read a deselected event' }));
  const read = screen.getByRole('button', { name: 'Read attendance' });
  expect(read).toBeDisabled();
  await user.type(screen.getByLabelText(/Event ID/), 'x');
  expect(read).toBeDisabled();
  await user.clear(screen.getByLabelText(/Event ID/));
  await user.type(screen.getByLabelText(/Event ID/), '29');
  await user.click(read);
  expect(await screen.findByRole('link', { name: 'Retained member' })).toBeVisible();
  expect(asked).toEqual(['29']);
});
it('asks for a restart only when the save moved the fixed admin', async () => {
  server.use(
    http.patch('/v1/connections/circle-test', () => HttpResponse.json({ id: 'circle-test' })),
  );
  const onScopeChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const saved = { eventId: '30', spaceId: '20' };
  render(
    <QueryClientProvider client={client}>
      <CircleAttendance
        connectionId="circle-test"
        config={{ attendanceEvents: [saved, { eventId: '31', spaceId: '20' }] }}
        onScopeChange={onScopeChange}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByText('Live-event attendance'));
  await user.type(screen.getByLabelText(/Admin community member ID/), '2');
  await user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  await waitFor(() => expect(onScopeChange).toHaveBeenCalledOnce());
});
