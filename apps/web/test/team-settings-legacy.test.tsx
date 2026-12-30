import { fireEvent, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

it('keeps a legacy oversized window while PATCHing only edited fields', async () => {
  let settings = { teamDomains: ['acme.io'], replySlaHours: 9000, teamTag: 'team' };
  const patches: unknown[] = [];
  server.use(
    http.get('/v1/settings', () => HttpResponse.json(settings)),
    http.patch('/v1/settings', async ({ request }) => {
      const patch = (await request.json()) as { team_domains?: string[]; reply_sla_hours?: number };
      patches.push(patch);
      settings = {
        ...settings,
        ...(patch.team_domains === undefined ? {} : { teamDomains: patch.team_domains }),
        ...(patch.reply_sla_hours === undefined ? {} : { replySlaHours: patch.reply_sla_hours }),
      };
      return HttpResponse.json(settings);
    }),
  );
  const { user } = mountAt('/settings');
  const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
  const hours = screen.getByRole('textbox', { name: /Flag unanswered questions after/ });
  await waitFor(() => expect(hours).toHaveValue('9000'));
  fireEvent.change(domains, { target: { value: 'example.com' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(patches).toEqual([
      { expected: { team_domains: ['acme.io'] }, team_domains: ['example.com'] },
    ]),
  );
  expect(hours).toHaveValue('9000');
  expect(screen.getByText(/Existing window exceeds/)).toHaveTextContent('8,760');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled());
  fireEvent.change(hours, { target: { value: '9001' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('whole number of hours');
  expect(patches).toHaveLength(1);
  fireEvent.change(hours, { target: { value: '8760' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(patches).toEqual([
      { team_domains: ['example.com'], expected: { team_domains: ['acme.io'] } },
      { reply_sla_hours: 8760, expected: { reply_sla_hours: 9000 } },
    ]),
  );
  expect(screen.queryByText(/Existing window exceeds/)).toBeNull();
});
