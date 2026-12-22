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
  expect(await screen.findByRole('button', { name: /incomplete 4/i })).toBeVisible();
  expect(screen.getByRole('button', { name: /pending 20/i })).toBeVisible();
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
  await user.click(screen.getByRole('button', { name: 'Create a custom outcome' }));
  expect(screen.getByRole('button', { name: 'Start tracking' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: /Start event/ }));
  await user.click(screen.getByRole('menuitemradio', { name: /First contribution/ }));
  await user.selectOptions(screen.getByLabelText('Success'), 'segment');
  await user.selectOptions(screen.getByLabelText('Target segment'), id);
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

it('separates custom creation, keeps changes staged and explains exclusions', async () => {
  const staff = 'c477c54d-73f4-4601-8f67-28c737f23181';
  server.use(
    http.get('/v1/outcomes', () =>
      HttpResponse.json({ ...options, tags: [{ id: staff, name: 'Staff' }] }),
    ),
    http.post('/v1/outcomes/preview', () =>
      HttpResponse.json({
        candidates: 5,
        eligible: 4,
        note: 'Preview',
        breakdown: [
          { reason: 'condition:0', count: 1 },
          { reason: 'unmatched', count: 2 },
          { reason: 'condition:9', count: 3 },
        ],
        examples: [{ reason: 'condition:0', name: 'Jo Green' }],
      }),
    ),
  );
  const { user } = mountAt('/outcomes');
  await screen.findByText('3 of 10');
  await user.click(screen.getByRole('button', { name: /Track an outcome/ }));
  expect(screen.getAllByText('Use example →')).toHaveLength(4);
  await user.click(screen.getByText('Do newcomers become regulars?'));
  expect(screen.getByLabelText('Target segment')).toHaveValue(id);
  expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByText('Edit audience →'));
  expect(await screen.findByText('Jo Green')).toBeVisible();
  expect(screen.getByText('Matches none of the conditions')).toBeVisible();
  // A reason the builder cannot name is never presented as an inclusion.
  expect(screen.getByText('Excluded')).toBeVisible();
  expect(screen.queryByText('Included')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(screen.getByText(/Without tag Staff/, { selector: 'button' })).toBeVisible();
  await user.click(screen.getByText('Edit audience →'));
  await user.click(screen.getByText('Clear conditions'));
  await user.click(screen.getByText('Apply audience'));
  expect(screen.queryByText(/Without tag Staff/)).toBeNull();
});
it('filters the underlying report by action timing across pages', async () => {
  const seen: string[] = [];
  server.use(
    http.get('/v1/outcomes/:id', ({ request }) => {
      seen.push(new URL(request.url).search);
      return HttpResponse.json({
        revision: 1,
        definition: { ...definition, follow: 'welcome' },
        counts: { ...counts, afterReport: 2, beforeReport: 1, sameTime: 0, withoutReport: 0 },
        previous: counts,
        entries: [],
        next: null,
      });
    }),
  );
  const { user } = mountAt('/outcomes');
  await user.click(await screen.findByText('Explore results →'));
  await user.click(await screen.findByText(/Welcome breakdown/));
  await user.click(screen.getByText('Before · 1'));
  await screen.findByText('No entries in this selection.');
  expect(seen.at(-1)).toContain('timing=before');
  expect(seen.at(-1)).toContain('state=met');
});
