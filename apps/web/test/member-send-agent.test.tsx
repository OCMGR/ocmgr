import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

const routine = (id: string, instructions: string, disabledAt: string | null = null) => ({
  id,
  type: 'claude_routine',
  topics: [],
  filters: {},
  disabledAt,
  createdAt: '2026-10-01T00:00:00Z',
  target: `https://api.anthropic.com/v1/claude_code/routines/trig_${id}/fire`,
  config: {
    url: `https://api.anthropic.com/v1/claude_code/routines/trig_${id}/fire`,
    instructions,
  },
  recentFailures: 0,
  lastAttemptStatus: null,
  lastDeliveredAt: null,
  failureReason: null,
  deliveryStats: null,
});

it('offers a send-only routine and sends one member, with the note, and offers the run', async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: false,
        destinations: [
          routine('cr_welcome', 'Draft a welcome for new members'),
          routine('cr_off', 'Disabled one', '2026-10-02T00:00:00Z'),
        ],
      }),
    ),
    http.post('/v1/members/:id/send-agent', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        memberId: 'mem-1',
        destinationId: 'cr_welcome',
        attemptId: 'rd_1',
        sent: true,
        sessionUrl: 'https://claude.ai/code/session_abc',
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  const picker = await screen.findByRole('combobox', { name: 'Agent' });
  await within(picker).findByRole('option', { name: 'Draft a welcome for new members' });
  // A disabled routine would refuse the send, so it is not offered.
  expect(within(picker).queryByRole('option', { name: 'Disabled one' })).toBeNull();
  await user.type(screen.getByRole('textbox', { name: /What should it do/ }), 'say hello');
  await user.click(screen.getByRole('button', { name: 'Start the run' }));
  expect(await screen.findByText(/went to the routine/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Open run' })).toBeVisible();
  expect(bodies).toEqual([{ destination_id: 'cr_welcome', note: 'say hello' }]);
});

it('keeps an agent draft across tabs and requires a new choice if the selected routine disappears', async () => {
  const first = routine('cr_first', 'Onboarding');
  const second = routine('cr_second', 'Follow up');
  let destinations = [first, second];
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/destinations', () => HttpResponse.json({ configured: false, destinations })),
    http.post('/v1/members/:id/send-agent', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ memberId: 'mem-1', sent: true, attemptId: 'test' });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  const agent = screen.getByRole('button', { name: 'Agent' });
  await user.click(agent);
  await user.selectOptions(
    await screen.findByRole('combobox', { name: 'Agent' }),
    await screen.findByRole('option', { name: 'Follow up' }),
  );
  await user.type(screen.getByLabelText(/What should it do/), 'Say hello');
  await user.click(screen.getByRole('button', { name: /^Slack( or Teams)?$/ }));
  await user.click(agent);
  const picker = await screen.findByRole('combobox', { name: 'Agent' });
  await waitFor(() => expect(picker).toHaveValue(second.id));
  expect(screen.getByLabelText(/What should it do/)).toHaveValue('Say hello');
  destinations = [first];
  await act(() => queryClient.refetchQueries({ queryKey: ['destinations'] }));
  const start = screen.getByRole('button', { name: 'Start the run' });
  await waitFor(() => expect(start).toBeDisabled());
  expect(picker).toHaveValue('');
  await user.selectOptions(picker, first.id);
  await user.click(start);
  await waitFor(() => expect(writes).toEqual([{ destination_id: first.id, note: 'Say hello' }]));
});

it('points at setup when there is no routine to send to', async () => {
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  expect(await screen.findByRole('link', { name: 'Add a Claude routine' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Start the run' })).toBeDisabled();
});

const subscription = (id: string, mine: boolean, eventName = 'member.sent') => ({
  id,
  workspaceId: '018f0000-0000-7000-8000-000000000001',
  principal: mine ? 'user:me' : 'user:someone-else',
  mine,
  active: true,
  eventName,
  arguments: {},
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  lastDeliveryAt: null,
  createdAt: '2026-10-20T00:00:00Z',
  recommended: false,
  eventsLast7Days: 0,
  highVolume: false,
});

it('offers only your own member.sent subscriptions, and sends to one', async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          subscription('sub_mine', true),
          subscription('sub_theirs', false),
          subscription('sub_other_event', true, 'member.created'),
        ],
        failedDeliveries: [],
      }),
    ),
    http.post('/v1/members/:id/send-agent', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        memberId: 'mem-1',
        destinationId: 'sub_mine',
        eventId: '018f0000-0000-7000-8000-0000000000aa',
        sent: true,
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  const picker = await screen.findByRole('combobox', { name: 'Agent' });
  await within(picker).findByRole('option', { name: /Agent subscription/ });
  expect(within(picker).getAllByRole('option')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Send it' }));
  expect(await screen.findByText(/on its way to your agent/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Open run' })).toBeNull();
  expect(bodies).toEqual([{ destination_id: 'sub_mine' }]);
});

it('says your agent, not Claude, when a subscription send does not go', async () => {
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions: [subscription('sub_mine', true)], failedDeliveries: [] }),
    ),
    http.post('/v1/members/:id/send-agent', () =>
      HttpResponse.json({
        memberId: 'mem-1',
        destinationId: 'sub_mine',
        sent: false,
        reason: 'Your agent’s subscription is disabled; ask it to subscribe again.',
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  const picker = await screen.findByRole('combobox', { name: 'Agent' });
  await within(picker).findByRole('option', { name: /Agent subscription/ });
  await user.click(screen.getByRole('button', { name: 'Send it' }));
  expect(await screen.findByText('Your agent did not get it.')).toBeVisible();
  expect(screen.queryByText('Claude would not take it.')).toBeNull();
});

it.each(['tag', 'agent'])(
  'keeps the member %s draft on reload and discards it on close',
  async (kind) => {
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: false, destinations: [routine('cr_first', 'Onboarding')] }),
      ),
    );
    const { user, queryClient } = mountAt('/members/mem-1');
    const open = async () => {
      await user.click(
        await screen.findByRole('button', { name: kind === 'tag' ? '+ tag' : 'Send to…' }),
      );
      if (kind === 'agent') await user.click(screen.getByRole('button', { name: 'Agent' }));
    };
    const input = () =>
      screen.findByRole('textbox', { name: kind === 'tag' ? 'Tag name' : /What should it do/ });
    await open();
    await user.type(await input(), 'draft');
    await act(() => queryClient.refetchQueries({ queryKey: ['member'] }));
    expect(await input()).toHaveValue('draft');
    await user.keyboard('{Escape}');
    await open();
    expect(await input()).toHaveValue('');
    await user.type(await input(), 'second');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await open();
    expect(await input()).toHaveValue('');
  },
);
