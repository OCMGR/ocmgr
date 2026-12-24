import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

const id = 'c477c54d-73f4-4601-8f67-28c737f23180';
const definition = {
  start: 'first',
  goal: 'segment',
  goalSegment: id,
  hours: 720,
  match: 'all',
  manual: false,
  audience: [],
  action: 'welcome',
  once: true,
};
const counts = { met: 3, missed: 7, pending: 20, incomplete: 4, excluded: 2, acted: 0, before: 0 };
const options = {
  plans: [{ id, name: 'Become a regular', definition, revision: 1, state: 'active' }],
  summary: [{ ...counts, plan: id, current: true }],
  tags: [],
  segments: [{ id, name: 'Regulars' }],
  rules: [],
  workflows: [],
  activities: [],
  sources: [],
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/outcomes', () => HttpResponse.json(options)),
    http.get('/v1/outcomes/:id', () =>
      HttpResponse.json({
        revision: 1,
        definition,
        counts,
        previous: { ...counts, met: 0, missed: 0 },
        entries: [],
        next: null,
      }),
    ),
    http.get('/v1/signal-webhooks', () =>
      HttpResponse.json({
        topics: ['activity.created', 'attention.opened'],
        hooks: [
          {
            id,
            name: 'Service desk',
            topics: ['attention.opened'],
            enabled: false,
            tested: false,
            filters: {},
          },
        ],
        deliveries: [],
        next: null,
      }),
    ),
  );
});
it('shows the complete-window denominator and keeps open and incomplete cases visible', async () => {
  const { user } = mountAt('/outcomes');
  expect(await screen.findByText('3 of 10')).toBeVisible();
  expect(screen.getByText(/20 pending.*4 incomplete/)).toBeVisible();
  await user.click(screen.getByText('Explore results →'));
  expect(await screen.findByText('incomplete 4')).toBeVisible();
  expect(screen.getByText('pending 20')).toBeVisible();
});
it('sets up a custom segment goal and previews without creating or sending', async () => {
  let body: unknown;
  server.use(
    http.post('/v1/outcomes/preview', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ candidates: 5, eligible: 3, note: 'Estimate only.' });
    }),
  );
  const { user } = mountAt('/outcomes');
  await screen.findByText('3 of 10');
  await user.click(screen.getByRole('button', { name: /Track an outcome/ }));
  await user.click(screen.getByText('Start from scratch'));
  await user.selectOptions(screen.getByLabelText('Success'), 'segment');
  await user.selectOptions(screen.getByLabelText('Target segment'), id);
  await user.click(screen.getByRole('button', { name: 'Preview recent matches' }));
  expect(await screen.findByText('Estimate only.')).toBeVisible();
  expect(body).toMatchObject({ definition: { goal: 'segment', goalSegment: id } });
});
it('separates operational subscriptions and requires a test receipt', async () => {
  const { user } = mountAt('/destinations/webhooks');
  await screen.findByText('Service desk');
  expect(screen.getByRole('button', { name: 'Enable' })).toBeDisabled();
  const tabs = screen.getByRole('button', { name: 'Needs attention' });
  await user.click(tabs);
  expect(screen.getByText('attention.opened')).toBeVisible();
  expect(screen.queryByText('activity.created')).toBeNull();
  expect(
    within(screen.getByRole('navigation', { name: 'Sections' })).getByText('Admin'),
  ).toBeVisible();
});
