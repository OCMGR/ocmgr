import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt, pickSlackTarget } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

it.each(['reorder', 'remove'])(
  'binds the channel to the original connection on %s',
  async (mode) => {
    let connections = ['West', 'East'].map((name) => ({
      id: name,
      kind: 'slack',
      connector: 'slack',
      status: 'ready',
      name,
    }));
    const sent: unknown[] = [];
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections })),
      http.post('/v1/members/:id/send-card', async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({ memberId: 'mem-1', channelId: 'C0WINS', sent: true });
      }),
    );
    const { user, queryClient } = mountAt('/members/mem-1');
    await user.click(await screen.findByRole('button', { name: 'Send to…' }));
    await pickSlackTarget(user, 'C0WINS');
    connections = mode === 'remove' ? connections.slice(1) : [...connections].reverse();
    await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
    const send = screen.getByRole('button', { name: 'Send the card' });
    if (mode === 'remove') {
      await waitFor(() => expect(screen.getByLabelText('Channel')).toHaveValue(''));
      expect(send).toBeDisabled();
      expect(sent).toHaveLength(0);
      return;
    }
    await waitFor(() =>
      expect(screen.getByLabelText('Slack connection').querySelector('option')).toHaveValue('East'),
    );
    expect(screen.getByLabelText('Slack connection')).toHaveValue('West');
    await user.click(send);
    await waitFor(() => expect(sent).toEqual([{ connection_id: 'West', channel_id: 'C0WINS' }]));
  },
);

it('checks the trimmed Unicode note before sending and keeps it editable', async () => {
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await pickSlackTarget(user, 'C0WINS');
  const note = screen.getByPlaceholderText('worth a reply');
  const send = screen.getByRole('button', { name: 'Send the card' });
  const full = `📌${'a'.repeat(199)}`;
  fireEvent.change(note, { target: { value: `${full}!` } });
  expect(send).toBeDisabled();
  expect(note).toHaveValue(`${full}!`);
  expect(note).toHaveAccessibleDescription(/200 characters/);
  fireEvent.change(note, { target: { value: ` ${full} ` } });
  expect(send).toBeEnabled();
  expect(screen.queryByText(/200 characters/)).toBeNull();
});

it('shows the audit warning when Slack accepted the member card', async () => {
  const reason =
    'Slack accepted the card, but its audit record could not be written. Do not resend.';
  let sends = 0;
  server.use(
    http.post('/v1/members/:id/send-card', () => {
      sends++;
      return HttpResponse.json({
        memberId: 'mem-1',
        channelId: 'C0SUPPORT',
        sent: true,
        slackTs: '1.0',
        reason,
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await screen.findByRole('option', { name: '#support' });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Channel' }), 'C0SUPPORT');
  await user.click(screen.getByRole('button', { name: 'Send the card' }));
  expect(await screen.findByText(reason)).toBeVisible();
  expect(screen.queryByText('Slack would not take it.')).not.toBeInTheDocument();
  expect(sends).toBe(1);
});
