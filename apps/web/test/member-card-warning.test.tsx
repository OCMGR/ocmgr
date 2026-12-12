import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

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
