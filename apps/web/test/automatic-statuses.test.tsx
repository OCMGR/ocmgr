import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, SEGMENTS } from './server.js';

beforeEach(() => reset());
it('saves a member filter on a status without changing the segment filter', async () => {
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  await user.click(await screen.findByRole('button', { name: /Workflow statuses/ }));
  await user.click(await screen.findByRole('button', { name: 'Set Contacted automatically' }));
  const panel = screen.getByRole('region', { name: 'Automatic filter for Contacted' });
  await user.click(within(panel).getByRole('button', { name: '+ Condition' }));
  await user.type(await screen.findByLabelText('Search filters'), 'company');
  await user.click(
    within(screen.getByRole('dialog', { name: 'Choose a condition' })).getByRole('button', {
      name: 'Company',
    }),
  );
  await user.clear(within(panel).getByLabelText('Value for Company'));
  await user.type(within(panel).getByLabelText('Value for Company'), 'Acme');
  await user.click(within(panel).getByRole('button', { name: 'Use status filter' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1')).toBe(
      true,
    ),
  );
  const body = bodyOf(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1'),
  );
  expect(body.statuses).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        key: 'contacted',
        filter: { all: [{ field: 'contact.company', op: 'contains', value: 'Acme' }] },
      }),
    ]),
  );
  expect(body).not.toHaveProperty('definition');
});

it('edits an automatic filter on a saved custom field under its name', async () => {
  const field = 'contact.custom.7c6ac7f3-2f77-4ab8-b677-516dfa032857';
  const filter = { all: [{ field, op: 'is', value: 'EMEA' }] };
  const { server, http, HttpResponse } = await import('./failing.js');
  server.use(
    http.get('/v1/segments/seg-1', () =>
      HttpResponse.json({
        ...SEGMENTS[0],
        referenceLabels: { [field]: 'Region' },
        statuses: [{ key: 'contacted', label: 'Contacted', tone: 'accent', filter }],
      }),
    ),
  );
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  await user.click(await screen.findByRole('button', { name: /Workflow statuses/ }));
  await user.click(await screen.findByRole('button', { name: 'Set Contacted automatically' }));
  const panel = screen.getByRole('region', { name: 'Automatic filter for Contacted' });
  const value = await within(panel).findByLabelText('Value for Region');
  await user.clear(value);
  await user.type(value, 'APAC');
  await user.click(within(panel).getByRole('button', { name: 'Use status filter' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  const saved = () => recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1');
  await waitFor(() => expect(saved()).toBeDefined());
  expect(bodyOf(saved()).statuses).toEqual([
    expect.objectContaining({ filter: { all: [{ field, op: 'is', value: 'APAC' }] } }),
  ]);
});

it('shows snoozed rows by request and snoozes the selection without overwriting status', async () => {
  const { user } = mountAt('/segments?open=seg-1&tab=members');
  await user.click(await screen.findByRole('button', { name: 'Include snoozed' }));
  await waitFor(() =>
    expect(
      recorded.some((r) => r.path === '/v1/members' && r.search.get('show_snoozed') === 'true'),
    ).toBe(true),
  );
  const checkbox = await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' });
  await user.click(checkbox);
  const { fireEvent } = await import('@testing-library/react');
  fireEvent.change(screen.getByLabelText('Snooze until'), {
    target: { value: '10000-01-01T12:00' },
  });
  expect(screen.getByRole('button', { name: 'Snooze' })).toBeDisabled();
  const tomorrow = new Date(Date.now() + 86400_000);
  // datetime-local is a local wall time, with minute precision.
  tomorrow.setHours(12, 0, 0, 0);
  const until = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
  fireEvent.change(screen.getByLabelText('Snooze until'), {
    target: { value: until },
  });
  await user.click(screen.getByRole('button', { name: 'Snooze' }));
  await waitFor(() =>
    expect(
      recorded.some(
        (r) => r.path === '/v1/segments/seg-1/members/mem-1/status' && r.method === 'POST',
      ),
    ).toBe(true),
  );
  expect(
    bodyOf(
      recorded.find(
        (r) => r.path === '/v1/segments/seg-1/members/mem-1/status' && r.method === 'POST',
      ),
    ),
  ).toEqual({ snooze_until: tomorrow.toISOString() });
});

it('says so when a snooze is refused', async () => {
  const { server, http, HttpResponse } = await import('./failing.js');
  server.use(
    http.post('/v1/segments/:segment/members/:memberId/status', () =>
      HttpResponse.json(
        { error: { code: 'USAGE', message: 'snooze_until must be in the future' } },
        { status: 400 },
      ),
    ),
  );
  const { user } = mountAt('/segments?open=seg-1&tab=members');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
  const { fireEvent } = await import('@testing-library/react');
  fireEvent.change(screen.getByLabelText('Snooze until'), {
    target: { value: '2020-01-01T12:00' },
  });
  await user.click(screen.getByRole('button', { name: 'Snooze' }));
  expect(await screen.findByText('snooze_until must be in the future')).toBeVisible();
});
